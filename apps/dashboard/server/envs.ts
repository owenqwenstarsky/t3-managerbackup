import { db } from "./db.js";
import { envOperations } from "./runtime/operations.js";
export { envOperations } from "./runtime/operations.js";
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { config } from "./config.js";
import {
  LABEL,
  LABEL_NAME,
  containerName,
  LABEL_OWNER,
  backupContainerName,
  createEnvContainer,
  docker,
  exec,
  findEnvContainer,
  imageExists,
  imageId,
  listEnvContainers,
  logs,
  packFiles,
  putFiles,
  readContainerFile,
  removeEnvContainer,
} from "./docker.js";
import {
  buildPairLinks,
  derivePhase,
  newProxyKey,
  parsePairingOutput,
  parseTailscaleStatus,
  sortEnvs,
  validateEnvName,
  type TailscaleInfo,
} from "./logic.js";
import {
  GIT_CHECK_SCRIPT,
  GIT_FIX_PERMISSIONS,
  gitAuthorFor,
  gitCheckInput,
  gitTarFiles,
  parseGitCheck,
  type GitVars,
} from "./git.js";
import { AGENT_APPLY_SCRIPT, agentTarFiles } from "./agents.js";
import { ENV_SCOPE_FILE, GENERATION_FILES, SKILLS_APPLY_SCRIPT, SKILLS_DIR, SKILLS_PRUNE_SCRIPT } from "./skills.js";
import { serialQueue, skillStore, staleGenerationFiles, type SkillBundle } from "./skillstore.js";
import { SANDBOX_CLEANUP, sandboxTombstoneFiles } from "./sandbox.js";
import { buildHubState, mcpHub, modulesFor, newMcpToken, giteaGatewayUrl } from "./mcphub.js";
import { hubApplyScript, HUB_FIX_PERMISSIONS, hubTarFiles } from "./ptero.js";
import { GITEA_FIX_PERMISSIONS, GITEA_SYNC_FILE, giteaTarFiles, parseGiteaSync, type GiteaSyncOutput } from "./gitea.js";
import { HttpError } from "./httperror.js";
import { proxy } from "./proxy.js";
import { settings, settingsWriteContext, type PteroAccess } from "./settings.js";
import { currentLimits, effectiveLimits, hostConfigFor, liveUpdate, type ResourceLimits, type ResourceOverride } from "./resources.js";
import { audit, directory, owners } from "./users.js";
import type { AgentSyncResult, EnvSummary, GiteaSyncResult, GitSyncResult, McpHubSyncResult, PairLink, PairedSession, SandboxSyncResult } from "./shared/types.js";

/** Who an environment is for: its owner's display name, else the old free-text owner. */
function ownerName(env: string, label?: string): string | undefined {
  return directory.ownerOf(env)?.displayName || label || settings.env(env)?.owner;
}

/**
 * Writes the managed git files into a container (running or stopped). The
 * token file is readable by root and the dev group only.
 */
async function writeGitFiles(containerId: string, vars: GitVars): Promise<void> {
  const gitCredentials = [...settings.raw.gitCredentials];
  for (const server of settings.raw.giteaServers) {
    const url = new URL(server.url);
    if (!gitCredentials.some((c) => c.host === url.host)) gitCredentials.push({host: url.host, token: server.token, allowHttp: url.protocol === "http:", updatedAt: server.updatedAt});
  }
  await putFiles(containerId, "/", gitTarFiles({ ...settings.raw, gitCredentials }, vars, config.mcpHubUrlForEnvs));
}

/**
 * In a running container: fixes ownership by name, then asks git (as dev,
 * prompts disabled, like a clone) for every server's credential.
 */
async function checkGit(containerId: string): Promise<{ host: string; protocol: string; ok: boolean; detail?: string }[]> {
  const fix = await exec(containerId, ["sh", "-c", GIT_FIX_PERMISSIONS], { user: "root", timeoutMs: 15_000 });
  if (fix.exitCode !== 0) throw new Error(`could not set permissions: ${(fix.stderr || fix.stdout).trim().slice(0, 300)}`);
  const creds = settings.raw.gitCredentials;
  if (!creds.length) return [];
  const res = await exec(containerId, ["sh", "-c", GIT_CHECK_SCRIPT], {
    user: "dev",
    env: ["HOME=/home/dev", `T3M_CHECKS=${gitCheckInput(creds)}`, `T3M_GATEWAY=${new URL(config.mcpHubUrlForEnvs).protocol.slice(0,-1)} ${new URL(config.mcpHubUrlForEnvs).host}`],
    timeoutMs: 20_000,
  });
  const checks = parseGitCheck(res.stdout);
  // A server missing from the output means the script itself broke.
  for (const c of creds) {
    if (!checks.some((k) => k.host === c.host)) {
      checks.push({ host: c.host, protocol: c.allowHttp ? "http" : "https", ok: false, detail: (res.stderr || res.stdout).trim().slice(0, 300) || "no result" });
    }
  }
  return checks;
}

/**
 * An environment's tags, which scoped skills are matched against (SKILL.md's
 * t3m-scope): its name, owner, role, and the hub modules it may use.
 */
export function envTags(name: string): string[] {
  const rec = settings.env(name);
  const owner = directory.ownerOf(name)?.username;
  return [
    `env:${name}`,
    `role:${rec?.role === "worker" ? "worker" : "person"}`,
    ...(owner ? [`owner:${owner.toLowerCase()}`] : []),
    ...hubModules(name).map((m) => `feature:${m}`),
  ];
}

/** Writes /etc/t3m-agent/scope (the environment's tags) into a container (running or stopped). */
async function writeScopeFile(containerId: string, name: string): Promise<void> {
  const dir = ENV_SCOPE_FILE.replace(/^\//, "").replace(/\/[^/]+$/, "");
  await putFiles(containerId, "/", [
    { name: `${dir}/`, dir: true, mode: 0o755 },
    { name: ENV_SCOPE_FILE.replace(/^\//, ""), content: `${envTags(name).join("\n")}\n`, mode: 0o644 },
  ]);
}

/** Writes the global agent instructions file, the environment's tags and skills into a container (running or stopped). */
async function writeAgentFiles(containerId: string, skills: PackedSkills, running: boolean, name: string): Promise<void> {
  await putFiles(containerId, "/", agentTarFiles(settings.raw.agentInstructions));
  await writeScopeFile(containerId, name);
  await writeSkillFiles(containerId, skills, running);
}

/**
 * Skill pushes run one at a time and each packs the skills when its turn
 * comes, so the newest skills always land last (otherwise a slower, older
 * push could move "current" back and have the newer generation pruned).
 */
const skillQueue = serialQueue();
function withSkills<T>(fn: (skills: PackedSkills) => Promise<T>): Promise<T> {
  return skillQueue(async () => {
    const bundle = skillStore.bundle();
    return fn({ bundle, tar: await packFiles(bundle.files) });
  });
}

/** The skills, read and packed once per push for every environment. */
interface PackedSkills {
  bundle: SkillBundle;
  tar: Buffer;
}

/** Writes the current generation of global skills into a container (running or stopped). */
async function writeSkillFiles(containerId: string, skills: PackedSkills, running: boolean): Promise<void> {
  const prev = (await readContainerFile(containerId, `${SKILLS_DIR}/current`))?.replace(/[^a-zA-Z0-9]/g, "");
  if (prev === skills.bundle.gen) return;
  await putFiles(containerId, "/", skills.tar);
  // Running environments are pruned right after. Stopped ones can't delete the
  // previous generation until they start, so empty its files instead: they'd
  // otherwise keep a full copy of every skill per change.
  if (running || !prev) return;
  const stale = staleGenerationFiles(prev, (await readContainerFile(containerId, `${SKILLS_DIR}/${prev}/${GENERATION_FILES}`)) ?? "");
  if (stale.length) await putFiles(containerId, "/", stale);
}

/**
 * Overwrites the file older images kept the sandbox key in (running or
 * stopped): sandboxes go through the MCP hub now, and the key stays there.
 */
async function writeSandboxTombstone(containerId: string): Promise<void> {
  await putFiles(containerId, "/", sandboxTombstoneFiles());
}

/** The MCP hub modules an environment may use right now. */
function hubModules(envName: string): string[] {
  return modulesFor(settings.env(envName), settings.raw.ptero, settings.raw.codemaps, settings.raw.sandbox, settings.raw);
}

function hubState() {
  return buildHubState({
    envs: settings.raw.envs,
    ptero: settings.raw.ptero,
    codemaps: settings.raw.codemaps,
    sandbox: settings.raw.sandbox,
    publicUrl: config.mcpHubUrlForEnvs,
    gitCredentials: settings.raw.gitCredentials, giteaServers: settings.raw.giteaServers, gitAccess: settings.raw.gitAccess,
    owners: Object.fromEntries(Object.keys(settings.raw.envs).flatMap((name) => { const id = directory.ownerOf(name)?.id; return id ? [[name, id]] : []; })),
  });
}

/**
 * Writes /etc/t3m-mcp/hub.json for one environment (running or stopped): the
 * hub's URL, the environment's token and its modules. No modules: no token.
 */
async function writeHubFiles(containerId: string, envName: string): Promise<void> {
  const modules = hubModules(envName);
  await putFiles(containerId, "/", hubTarFiles(config.mcpHubUrlForEnvs, settings.env(envName)?.mcpToken, modules));
}

/**
 * Moves a container to its current limits with docker update (running or
 * stopped). Returns the limits it couldn't lift in place; those apply when the
 * container is next recreated (Update).
 */
async function applyLimits(containerId: string, name: string): Promise<string[]> {
  const container = docker.getContainer(containerId);
  const inspect = await container.inspect();
  const { body, needsRecreate } = liveUpdate(currentLimits(inspect.HostConfig), limitsFor(name));
  if (Object.keys(body).length) await container.update(body);
  return needsRecreate;
}

const queueHubPush = serialQueue();
/** Sends snapshots in order so an older push cannot undo a later change. */
function pushHubState(): Promise<void> {
  return queueHubPush(async () => {
    // Ownership must be loaded before the first boot-time policy push.
    await directory.refresh();
    for (const [name, rec] of Object.entries(settings.raw.envs)) {
      if (!rec.mcpToken && hubModules(name).length) await settings.patchEnv(name, { mcpToken: newMcpToken() });
    }
    if (!mcpHub.configured) {
      if (settings.raw.ptero.enabled || settings.raw.codemaps.enabled || settings.raw.sandbox.enabled || settings.raw.gitCredentials.length || settings.raw.giteaServers.length) {
        throw new Error("MCP_HUB_MANAGEMENT_PASSWORD isn't set (deploy/.env)");
      }
      return;
    }
    await mcpHub.pushState(hubState());
  });
}

/** Writes the Gitea CLI server list and login script into a container (running or stopped). */
async function writeGiteaFiles(containerId: string, name: string): Promise<void> {
  await putFiles(containerId, "/", giteaTarFiles(settings.raw, settings.env(name)?.mcpToken, Object.fromEntries(settings.raw.giteaServers.map((s) => [s.url, giteaGatewayUrl(s.url)]))));
}

/**
 * In a running container: fixes ownership by name, then has gt (as dev) log
 * in to every server and log out of the ones that were removed.
 */
async function loginGitea(containerId: string): Promise<GiteaSyncOutput> {
  const fix = await exec(containerId, ["sh", "-c", GITEA_FIX_PERMISSIONS], { user: "root", timeoutMs: 15_000 });
  if (fix.exitCode !== 0) throw new Error(`could not set permissions: ${(fix.stderr || fix.stdout).trim().slice(0, 300)}`);
  const servers = settings.raw.giteaServers;
  const res = await exec(containerId, ["sh", GITEA_SYNC_FILE], {
    user: "dev",
    env: ["HOME=/home/dev"],
    timeoutMs: 30_000 + servers.length * 20_000,
  });
  const out = parseGiteaSync(res.stdout, servers.map((s) => s.token));
  if (!out.skipped) {
    // A server missing from the output means the script itself broke.
    for (const s of servers) {
      if (!out.checks.some((k) => k.url === giteaGatewayUrl(s.url))) {
        out.checks.push({ url: giteaGatewayUrl(s.url), ok: false, detail: (res.stderr || res.stdout).trim().slice(0, 300) || "no result" });
      }
    }
  }
  return out;
}

/**
 * Runs `fn` for every environment container. Errors are collected per
 * environment instead of stopping the others.
 */
async function forEachEnvContainer(
  fn: (c: Awaited<ReturnType<typeof listEnvContainers>>[number], env: string, inspect: Awaited<ReturnType<ReturnType<typeof docker.getContainer>["inspect"]>>) => Promise<void>,
  only?: string,
): Promise<{ env: string; error: string }[]> {
  const failed: { env: string; error: string }[] = [];
  const list = await listEnvContainers();
  await Promise.all(
    list.map(async (c) => {
      const env = c.Labels[LABEL_NAME] ?? c.Names[0]?.replace(/^\//, "") ?? c.Id;
      if (only !== undefined && env !== only) return;
      try {
        await fn(c, env, await docker.getContainer(c.Id).inspect());
      } catch (e) {
        failed.push({ env, error: (e as Error).message });
      }
    }),
  );
  return failed.sort((a, b) => a.env.localeCompare(b.env));
}

const TS = ["tailscale", "--socket=/var/run/tailscale/tailscaled.sock"];
const T3_ENV = ["T3CODE_HOME=/home/dev/.t3", "HOME=/home/dev"];

export { HttpError };

interface TsProbe {
  at: number;
  info: TailscaleInfo | null;
  serveConfigured: boolean;
}
const tsCache = new Map<string, TsProbe>();
const envMutations = new Set<string>();

async function mutateEnv<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (envMutations.has(name)) throw new HttpError(409, `Another change to ${name} is in progress`);
  envMutations.add(name);
  try {
    return await run();
  } finally {
    envMutations.delete(name);
  }
}

/** Reads Tailscale and Serve state inside a running container (cached briefly). */
async function probeTailscale(containerId: string, fresh = false): Promise<TsProbe> {
  const cached = tsCache.get(containerId);
  if (!fresh && cached && Date.now() - cached.at < 4000) return cached;
  let probe: TsProbe = { at: Date.now(), info: null, serveConfigured: false };
  try {
    const status = await exec(containerId, [...TS, "status", "--json"], { timeoutMs: 8000 });
    if (status.stdout.trim().startsWith("{")) {
      const info = parseTailscaleStatus(status.stdout);
      let serveConfigured = false;
      if (info.backendState === "Running") {
        const serve = await exec(containerId, [...TS, "serve", "status", "--json"], { timeoutMs: 8000 });
        serveConfigured = /"(TCP|Web)"/.test(serve.stdout);
      }
      probe = { at: Date.now(), info, serveConfigured };
    }
  } catch {
    // tailscaled not up yet
  }
  tsCache.set(containerId, probe);
  return probe;
}

/** The limits that apply to an environment now (its overrides on top of the defaults). */
function limitsFor(name: string): ResourceLimits {
  return effectiveLimits(settings.raw.resources, settings.env(name)?.resources);
}

let activityHook: ((env: string) => void) | undefined;
/** Called whenever the dashboard reaches into an environment for work (idle stop counts it as activity). */
export function onEnvActivity(fn: (env: string) => void): void {
  activityHook = fn;
}

/** How long a woken environment gets for T3 Code to answer. */
const WAKE_TIMEOUT_MS = 120_000;

async function summarize(c: Awaited<ReturnType<typeof listEnvContainers>>[number], currentImageId?: string): Promise<EnvSummary> {
  const name = c.Labels[LABEL_NAME] ?? c.Names[0]?.replace(/^\//, "") ?? c.Id;
  const inspect = await docker.getContainer(c.Id).inspect();
  const health = inspect.State.Health?.Status;
  const startedAt = Date.parse(inspect.State.StartedAt);
  let ts: TsProbe | null = null;
  if (c.State === "running") ts = await probeTailscale(c.Id);
  // Serve is applied a few seconds after login; only call it failed after a grace period.
  const serveFailed =
    !!ts?.info && ts.info.backendState === "Running" && !ts.serveConfigured && Date.now() - startedAt > 90_000;
  const { phase, detail } = derivePhase({ dockerState: c.State, health, tailscale: ts?.info, serveFailed });
  const record = settings.env(name);
  const dns = ts?.info?.dnsName;
  const owner = directory.ownerOf(name);
  const author = gitAuthorFor(settings.raw.gitAuthor, {
    env: name,
    owner: ownerName(name, c.Labels[LABEL_OWNER]),
    hostname: inspect.Config.Hostname,
  });
  return {
    name,
    containerId: c.Id,
    gitAuthor: author ? `${author.name} <${author.email}>` : undefined,
    phase,
    phaseDetail: detail,
    dockerState: c.State,
    health,
    createdAt: c.Created * 1000,
    owner: ownerName(name, c.Labels[LABEL_OWNER]),
    ownerId: owner?.id,
    hostname: inspect.Config.Hostname,
    tailnet: ts?.info
      ? {
          backendState: ts.info.backendState,
          dnsName: dns,
          url: dns && ts.serveConfigured ? `https://${dns}/` : undefined,
          authUrl: ts.info.authUrl,
          ips: ts.info.ips,
          online: ts.info.online,
        }
      : undefined,
    agentsConfigured: !!record?.proxyKey,
    image: c.Image,
    imageOutdated: !!currentImageId && inspect.Image !== currentImageId,
    features: { ptero: !!record?.features?.ptero, sandbox: !!record?.features?.sandbox },
    pteroAccess: record?.pteroAccess,
    resources: resourceSummary(name, inspect.HostConfig),
    ...(record?.role === "worker" ? { role: "worker" as const } : {}),
  };
}

function resourceSummary(name: string, hc: Parameters<typeof currentLimits>[0]): EnvSummary["resources"] {
  const record = settings.env(name);
  const limits = limitsFor(name);
  const have = currentLimits(hc);
  const differs = (["memoryGb", "cpus", "pids"] as const).some((k) => have[k] !== limits[k]);
  return { limits, override: record?.resources, pending: differs ? have : undefined, keepAwake: !!record?.keepAwake, idleStoppedAt: record?.idleStoppedAt };
}

const wakes = new Map<string, Promise<void>>();

async function wakeOnce(name: string): Promise<void> {
  const id = await mutateEnv(name, async () => {
    const c = await findEnvContainer(name);
    if (!c) throw new HttpError(404, `No environment named ${name}`);
    if (c.State !== "running") {
      console.log(`Waking ${name} (stopped while idle) for work`);
      await docker.getContainer(c.Id).start();
      await audit(db(),null,"env.start",name,{reason:"work"});
    }
    await settings.patchEnv(name, { idleStoppedAt: undefined });
    return c.Id;
  });
  const inspect = await docker.getContainer(id).inspect();
  const port = Number(inspect.Config.Env?.find((e) => e.startsWith("T3_PORT="))?.slice(8)) || 3773;
  const deadline = Date.now() + WAKE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const r = await exec(id, ["curl", "-fsS", "--max-time", "3", `http://127.0.0.1:${port}/.well-known/t3/environment`], { user: "dev", timeoutMs: 10_000 }).catch(() => undefined);
    if (r?.exitCode === 0) return;
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new HttpError(503, `${name} was asleep and is starting; its T3 Code didn't answer within ${WAKE_TIMEOUT_MS / 1000} s. Try again in a minute.`);
}

/** Creates an environment container, writes its secrets and git setup, and starts it. */
async function startEnvContainer(input: {
  name: string;
  image: string;
  hostname: string;
  owner?: string;
  proxyKey?: string;
  tsAuthKey?: string;
  start?: boolean;
}) {
  const container = await createEnvContainer({
    name: input.name,
    image: input.image,
    hostname: input.hostname,
    owner: input.owner,
    env: {
      TS_HOSTNAME: input.hostname,
      ...(input.proxyKey ? { PROXY_URL: config.proxyUrlForEnvs, T3M_DASHBOARD_URL: config.dashboardUrlForEnvs } : {}),
    },
    limits: hostConfigFor(limitsFor(input.name)),
  });
  try {
    const files = [];
    if (input.tsAuthKey) files.push({ name: "ts_authkey", content: input.tsAuthKey });
    if (input.proxyKey) files.push({ name: "proxy_key", content: input.proxyKey });
    if (files.length) await putFiles(container.id, "/etc/t3m", files);
    await writeGitFiles(container.id, { env: input.name, owner: input.owner, hostname: input.hostname });
    // gt logs in at start (see the image's entrypoint).
    await writeGiteaFiles(container.id, input.name);
    await withSkills((skills) => writeAgentFiles(container.id, skills, false, input.name));
    // The MCP hub's modules (Pterodactyl, code maps, cloud sandboxes): only the URL and this
    // environment's token. The entrypoint registers them (configure-mcp.sh) at start.
    await writeHubFiles(container.id, input.name);
    if (input.start !== false) await container.start();
    return container;
  } catch (e) {
    await container.remove({ force: true }).catch((error) => console.warn(`Could not remove incomplete container ${container.id}: ${error.message}`));
    throw e;
  }
}

export const envs = {
  async list(): Promise<EnvSummary[]> {
    const [containers, current] = await Promise.all([listEnvContainers(), imageId(settings.raw.image)]);
    const out = await Promise.all(containers.map((c) => summarize(c, current).catch(() => null)));
    return sortEnvs(out.filter((e): e is EnvSummary => e !== null));
  },

  async get(name: string): Promise<EnvSummary> {
    const c = await findEnvContainer(name);
    if (!c) throw new HttpError(404, `No environment named ${name}`);
    return summarize(c, await imageId(settings.raw.image));
  },

  async create(input: { name: string; ownerId?: string; tsAuthKey?: string; image?: string; features?: { ptero?: boolean; sandbox?: boolean }; worker?: boolean; actor?: string }): Promise<EnvSummary> {
    return envOperations.track(async () => {
    if (input.worker && input.ownerId) throw new HttpError(400, "A worker environment belongs to no one: leave the owner empty");
    const name = input.name.trim().toLowerCase();
    const invalid = validateEnvName(name);
    if (invalid) throw new HttpError(400, invalid);
    return mutateEnv(name, async () => {
      if (await findEnvContainer(name, true)) throw new HttpError(409, `An environment named ${name} already exists`);
      const image = input.image?.trim() || settings.raw.image;
      if (!(await imageExists(image))) {
        throw new HttpError(400, `Image ${image} is not built. Run "docker compose build" on the host first.`);
      }
      const ownerUser = input.ownerId ? directory.user(input.ownerId) : undefined;
      if (input.ownerId && !ownerUser) throw new HttpError(400, "No such user");
      const owner = ownerUser?.displayName;
      const tsAuthKey = input.tsAuthKey?.trim() || settings.raw.tsAuthKey;
      const hostname = `${settings.raw.hostnamePrefix}${name}`;

      // A dedicated proxy key per environment, so usage is attributed to it.
      let proxyKey: string | undefined;
      if (config.proxyManagementKey) {
        proxyKey = newProxyKey(name, randomBytes(18).toString("base64url"));
        await proxy.addKey(proxyKey, name);
      }

      // The record comes first: the container's first start reads its opt-ins.
      // Every environment gets a hub token: code maps are for all of them.
      const picked = { ...(input.features?.ptero ? { ptero: true } : {}), ...(input.features?.sandbox ? { sandbox: true } : {}) };
      const features = Object.keys(picked).length ? picked : undefined;
      await settings.setEnv(name, { proxyKey, createdAt: Date.now(), features, mcpToken: newMcpToken(), ...(input.worker ? { role: "worker" as const } : {}) });
      const usesHub = hubModules(name).length > 0;
      try {
        // Owners come before the proxy key is used, so the first request is metered to them.
        if (ownerUser || directory.ownerOf(name)) await owners.set(name, ownerUser?.id ?? null, input.actor ?? null);
        if (usesHub) await pushHubState().catch((e) => console.warn(`MCP hub not updated for ${name}: ${(e as Error).message}`));
        await startEnvContainer({ name, image, hostname, owner, proxyKey, tsAuthKey });
      } catch (e) {
        if (proxyKey) await proxy.removeKey(proxyKey).catch(() => undefined);
        await settings.deleteEnv(name);
        if (ownerUser) await owners.set(name, null, input.actor ?? null).catch(() => undefined);
        if (usesHub) await pushHubState().catch(() => undefined);
        throw e;
      }
      await audit(db(),input.actor ?? null,"env.create",name,null);
      return this.get(name);
    });
    });
  },

  /**
   * Moves an environment onto the current image: a new container with the
   * same name, volumes, keys and git setup. The old one is kept (renamed,
   * stopped) until the new one has started, and put back if anything fails.
   */
  async update(name: string): Promise<EnvSummary> {
    return envOperations.track(async () => {
    return mutateEnv(name, async () => {
      const c = await findEnvContainer(name, true);
      if (!c) throw new HttpError(404, `No environment named ${name}`);
      const image = settings.raw.image;
      if (!(await imageExists(image))) throw new HttpError(400, `Image ${image} is not built. Run "docker compose build" on the host first.`);
      const old = docker.getContainer(c.Id);
      const inspect = await old.inspect();
      const wasRunning = inspect.State.Running;
      const record = settings.env(name);
      const originalName = inspect.Name.replace(/^\//, "");
      const backup = backupContainerName(c.Id);
      let stopped = false;
      let renamed = false;
      let fresh: Awaited<ReturnType<typeof startEnvContainer>> | undefined;
      let summary: EnvSummary;
      try {
        if (wasRunning) {
          await old.stop({ t: 15 });
          stopped = true;
        }
        if (originalName !== backup) {
          await old.rename({ name: backup });
          renamed = true;
        }
        tsCache.delete(c.Id);
        fresh = await startEnvContainer({
          name,
          image,
          hostname: inspect.Config.Hostname,
          owner: ownerName(name, c.Labels[LABEL_OWNER]),
          proxyKey: record?.proxyKey,
          // Only used if the node isn't logged in yet; its tailnet state is in the kept volume.
          tsAuthKey: settings.raw.tsAuthKey || undefined,
          start: wasRunning,
        });
        const current = (await listEnvContainers()).find((x) => x.Id === fresh?.id);
        if (!current) throw new Error("The replacement container disappeared");
        summary = await summarize(current, await imageId(image));
      } catch (e) {
        try {
          if (fresh) await fresh.remove({ force: true });
          if (renamed) await old.rename({ name: originalName });
          if (stopped) await old.start();
        } catch (rollback) {
          console.error(`Could not restore container ${c.Id} for ${name}:`, rollback);
          throw new HttpError(500, `Could not update ${name} or restore its original container`);
        }
        throw new HttpError(500, `Could not update ${name}: ${(e as Error).message}`);
      }
      await old.remove({ force: true }).catch((e) => console.warn(`Could not remove backup container ${c.Id}: ${e.message}`));
      await audit(db(),settingsWriteContext.getStore()?.actor ?? null,"env.update",name,null);
      return summary;
    });
    });
  },

  /** Pushes the current git credentials and author into every environment. */
  async syncGit(): Promise<GitSyncResult> {
    const hub = await this.syncHub();
    const result: GitSyncResult = { synced: 0, failed: [], checks: [], unchecked: [], ...(hub.hubError ? { error: `Saved, but the Git gateway wasn't updated: ${hub.hubError}` } : {}) };
    result.failed = await forEachEnvContainer(async (c, env, inspect) => {
      await writeGitFiles(c.Id, {
        env,
        owner: ownerName(env, c.Labels[LABEL_OWNER]),
        hostname: inspect.Config.Hostname,
      });
      result.synced++;
      if (inspect.State.Running) {
        for (const check of await checkGit(c.Id)) result.checks.push({ env, ...check });
      } else {
        result.unchecked.push(env);
      }
    });
    result.checks.sort((a, b) => a.env.localeCompare(b.env) || a.host.localeCompare(b.host));
    result.unchecked.sort();
    return result;
  },

  /**
   * Pushes the Gitea CLI servers into every environment and, in running ones,
   * has gt log in to them. Stopped ones log in when they next start.
   */
  async syncGitea(): Promise<GiteaSyncResult> {
    const hub = await this.syncHub();
    const result: GiteaSyncResult = { synced: 0, failed: [], checks: [], skipped: [], warnings: [], unchecked: [], ...(hub.hubError ? { error: `Saved, but the Gitea gateway wasn't updated: ${hub.hubError}` } : {}) };
    result.failed = await forEachEnvContainer(async (c, env, inspect) => {
      await writeGiteaFiles(c.Id, env);
      result.synced++;
      if (!inspect.State.Running) {
        result.unchecked.push(env);
        return;
      }
      const out = await loginGitea(c.Id);
      if (out.skipped) result.skipped.push({ env, reason: out.skipped });
      for (const check of out.checks) result.checks.push({ env, ...check });
      for (const message of out.warnings) result.warnings.push({ env, message });
    });
    result.checks.sort((a, b) => a.env.localeCompare(b.env) || a.url.localeCompare(b.url));
    result.skipped.sort((a, b) => a.env.localeCompare(b.env));
    result.unchecked.sort();
    return result;
  },

  /**
   * Pushes the global agent instructions into every environment, and in running
   * ones rewrites ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md and ~/.gemini/GEMINI.md right away.
   */
  async syncAgents(): Promise<AgentSyncResult> {
    return withSkills(async (skills) => {
      const result: AgentSyncResult = { synced: 0, applied: [], unchecked: [], outdated: [], failed: [] };
      result.failed = await forEachEnvContainer(async (c, env, inspect) => {
        await writeAgentFiles(c.Id, skills, inspect.State.Running, env);
        result.synced++;
        if (!inspect.State.Running) {
          result.unchecked.push(env);
          return;
        }
        // Saving instructions also reinstalls the skills; drop old generations first.
        await exec(c.Id, ["sh", "-c", SKILLS_PRUNE_SCRIPT], { user: "root", timeoutMs: 15_000 });
        const res = await exec(c.Id, ["sh", "-c", AGENT_APPLY_SCRIPT], { user: "dev", env: ["HOME=/home/dev"], timeoutMs: 20_000 });
        if (res.stdout.includes("missing")) result.outdated.push(env);
        else if (res.exitCode === 0 && res.stdout.includes("applied")) result.applied.push(env);
        else throw new Error((res.stderr || res.stdout).trim().slice(0, 300) || `exit code ${res.exitCode}`);
      });
      for (const k of ["applied", "unchecked", "outdated"] as const) result[k].sort();
      return result;
    });
  },

  /**
   * Pushes the global skills into every environment, and in running ones
   * installs them in ~/.claude/skills, ~/.codex/skills and ~/.gemini/skills right away.
   */
  async syncSkills(): Promise<AgentSyncResult> {
    return withSkills(async (skills) => {
      const result: AgentSyncResult = { synced: 0, applied: [], unchecked: [], outdated: [], failed: [] };
      result.failed = await forEachEnvContainer(async (c, env, inspect) => {
        await writeScopeFile(c.Id, env);
        await writeSkillFiles(c.Id, skills, inspect.State.Running);
        result.synced++;
        if (!inspect.State.Running) {
          result.unchecked.push(env);
          return;
        }
        await exec(c.Id, ["sh", "-c", SKILLS_PRUNE_SCRIPT], { user: "root", timeoutMs: 15_000 });
        const res = await exec(c.Id, ["sh", "-c", SKILLS_APPLY_SCRIPT], { user: "dev", env: ["HOME=/home/dev"], timeoutMs: 20_000 });
        if (res.stdout.includes("missing")) result.outdated.push(env);
        else if (res.exitCode === 0 && res.stdout.includes("applied")) result.applied.push(env);
        else throw new Error((res.stderr || res.stdout).trim().slice(0, 300) || `exit code ${res.exitCode}`);
      });
      for (const k of ["applied", "unchecked", "outdated"] as const) result[k].sort();
      return result;
    });
  },

  /**
   * Applies the cloud sandbox settings: the key and limits go to the MCP hub
   * with the rest of its state, and every environment gets its hub.json (with
   * or without the "sandbox" module) and the registration. The file older
   * images kept the key in is overwritten everywhere and removed in running
   * containers first.
   */
  async syncSandbox(): Promise<SandboxSyncResult> {
    const cleanupFailed = await forEachEnvContainer(async (c, _env, inspect) => {
      await writeSandboxTombstone(c.Id);
      if (inspect.State.Running) await exec(c.Id, ["sh", "-c", SANDBOX_CLEANUP], { user: "root", timeoutMs: 15_000 });
    });
    const result = await this.syncHub();
    for (const f of cleanupFailed) if (!result.failed.some((x) => x.env === f.env)) result.failed.push(f);
    return result;
  },

  /**
   * Sends the MCP hub its state (credentials, token hashes, modules per
   * environment), then writes hub.json into every environment (or just
   * `only`) and, in running ones, registers or removes the hub's MCP servers
   * and the agents' notes right away. A hub that can't be reached is
   * reported, and the environments are still updated.
   */
  async syncHub(only?: string): Promise<McpHubSyncResult> {
    const result: McpHubSyncResult = { synced: 0, applied: [], unchecked: [], outdated: [], failed: [] };
    try {
      await pushHubState();
    } catch (e) {
      result.hubError = (e as Error).message;
    }
    result.failed = await forEachEnvContainer(async (c, env, inspect) => {
      await writeHubFiles(c.Id, env);
      // The hub modules are part of the environment's tags (feature:…), and agent-guidance.sh runs below.
      await writeScopeFile(c.Id, env);
      result.synced++;
      if (!inspect.State.Running) {
        result.unchecked.push(env);
        return;
      }
      const fix = await exec(c.Id, ["sh", "-c", HUB_FIX_PERMISSIONS], { user: "root", timeoutMs: 15_000 });
      if (fix.exitCode !== 0) throw new Error(`could not set permissions: ${(fix.stderr || fix.stdout).trim().slice(0, 300)}`);
      const res = await exec(c.Id, ["sh", "-c", hubApplyScript(hubModules(env))], { user: "dev", env: ["HOME=/home/dev"], timeoutMs: 20_000 });
      if (res.stdout.includes("missing")) result.outdated.push(env);
      else if (res.exitCode === 0 && res.stdout.includes("applied")) result.applied.push(env);
      else throw new Error((res.stderr || res.stdout).trim().slice(0, 300) || `exit code ${res.exitCode}`);
    }, only);
    for (const k of ["applied", "unchecked", "outdated"] as const) result[k].sort();
    return result;
  },

  /** Sends the MCP hub its state only (no environment changes). */
  pushHubState,

  /**
   * Cleans up after an image update the dashboard didn't finish (it was
   * stopped mid-way). The old container waits as t3m-backup-<id>: it's put back
   * when no replacement exists, and removed once the replacement is running.
   * A replacement that exists but isn't running is left for an admin to check.
   */
  async recoverBackups(): Promise<void> {
    const list = await docker.listContainers({ all: true, filters: { label: [`${LABEL}=1`] } });
    for (const c of list.filter((x) => x.Names.includes(`/${backupContainerName(x.Id)}`))) {
      const name = c.Labels[LABEL_NAME];
      if (!name) continue;
      await mutateEnv(name, async () => {
        const current = await findEnvContainer(name);
        const backup = docker.getContainer(c.Id);
        if (!current) {
          await backup.rename({ name: containerName(name) });
          console.warn(`Restored ${name}'s container from an unfinished image update; start it from the dashboard.`);
        } else if (current.State === "running") {
          await backup.remove({ force: true });
          console.log(`Removed ${name}'s old container left by an unfinished image update.`);
        } else {
          console.warn(`${name} has an old container (${c.Id.slice(0, 12)}) from an unfinished image update; check the new one, then remove the old one.`);
        }
      }).catch((e) => console.warn(`Could not recover ${name}'s old container: ${(e as Error).message}`));
    }
  },

  async setOwner(name: string, userId: string | null, actor: string | null): Promise<EnvSummary> {
    return mutateEnv(name, async () => {
      if (!(await findEnvContainer(name))) throw new HttpError(404, `No environment named ${name}`);
      if (userId && settings.env(name)?.role === "worker") throw new HttpError(400, `${name} is a worker environment, which belongs to no one`);
      await owners.set(name, userId, actor);
      await pushHubState();
      void this.syncGit().catch(() => undefined);
      // The owner is one of the tags scoped skills match (owner:<username>).
      void this.syncSkills().catch(() => undefined);
      return this.get(name);
    });
  },

  /** Turns per-environment features (Pterodactyl tools, cloud sandboxes) on or off, and applies it now. */
  async setFeatures(name: string, features: { ptero?: boolean; sandbox?: boolean }): Promise<{ env: EnvSummary; sync: McpHubSyncResult }> {
    return mutateEnv(name, async () => {
      const c = await findEnvContainer(name);
      if (!c) throw new HttpError(404, `No environment named ${name}`);
      const rec = settings.env(name);
      const next = { ...rec?.features, ...features };
      await settings.patchEnv(name, { features: next, ...(!rec?.mcpToken ? { mcpToken: newMcpToken() } : {}) });
      const sync = await this.syncHub(name);
      return { env: await this.get(name), sync };
    });
  },

  /**
   * Sets one environment's own Pterodactyl access (undefined: the admin's
   * server list as is) and applies it now. Only the hub's state changes:
   * the tools stay registered, the hub decides what they may reach.
   */
  async setPteroAccess(name: string, access: PteroAccess | undefined): Promise<{ env: EnvSummary; hubError?: string }> {
    return mutateEnv(name, async () => {
      if (!(await findEnvContainer(name))) throw new HttpError(404, `No environment named ${name}`);
      await settings.patchEnv(name, { pteroAccess: access });
      let hubError: string | undefined;
      await pushHubState().catch((e) => {
        hubError = (e as Error).message;
      });
      return { env: await this.get(name), hubError };
    });
  },

  async action(name: string, action: "start" | "stop" | "restart"): Promise<void> {
    return envOperations.track(async () => {
    await mutateEnv(name, async () => {
      const c = await findEnvContainer(name);
      if (!c) throw new HttpError(404, `No environment named ${name}`);
      const container = docker.getContainer(c.Id);
      tsCache.delete(c.Id);
      if (action === "start") await container.start();
      if (action === "stop") await container.stop({ t: 15 });
      if (action === "restart") await container.restart({ t: 15 });
      // Started (or stopped) by someone on purpose: no longer "stopped while idle".
      if (settings.env(name)?.idleStoppedAt) await settings.patchEnv(name, { idleStoppedAt: undefined });
      await audit(db(),settingsWriteContext.getStore()?.actor ?? null,`env.${action}`,name,null);
    });
    });
  },

  /** Stops an environment nobody used for a while (resources.ts), marking it so work can wake it. */
  async stopIdle(name: string, idleSince: number): Promise<void> {
    await mutateEnv(name, async () => {
      const c = await findEnvContainer(name);
      if (!c || c.State !== "running") return;
      tsCache.delete(c.Id);
      await docker.getContainer(c.Id).stop({ t: 30 });
      await settings.patchEnv(name, { idleStoppedAt: Date.now() });
      await audit(db(),null,"env.stop",name,{reason:"idle"});
      console.log(`Stopped ${name}: idle since ${new Date(idleSince).toISOString()}`);
    });
  },

  /**
   * Sets one environment's own limits (undefined: the defaults) and keep-awake,
   * and applies the limits to its running container now. Returns the limits
   * only a recreate can lift (they apply at the next Update).
   */
  async setResources(name: string, input: { override?: ResourceOverride | null; keepAwake?: boolean }): Promise<{ env: EnvSummary; needsUpdate: string[] }> {
    return mutateEnv(name, async () => {
      const c = await findEnvContainer(name);
      if (!c) throw new HttpError(404, `No environment named ${name}`);
      const rec = settings.env(name);
      await settings.patchEnv(name, {
        ...(input.override !== undefined ? { resources: input.override && Object.keys(input.override).length ? input.override : undefined } : {}),
        ...(input.keepAwake !== undefined ? { keepAwake: input.keepAwake || undefined } : {}),
        ...(!rec ? { createdAt: Date.now() } : {}),
      });
      const needsUpdate = await applyLimits(c.Id, name);
      return { env: await this.get(name), needsUpdate };
    });
  },

  /** Applies the current limits to every container (after the defaults change). */
  async applyResources(): Promise<{ applied: string[]; needsUpdate: string[]; failed: { env: string; error: string }[] }> {
    const applied: string[] = [];
    const needsUpdate: string[] = [];
    const failed = await forEachEnvContainer(async (c, env) => {
      const lifted = await mutateEnv(env, () => applyLimits(c.Id, env));
      if (lifted.length) needsUpdate.push(env);
      else applied.push(env);
    });
    return { applied: applied.sort(), needsUpdate: needsUpdate.sort(), failed };
  },

  async remove(name: string, purge: boolean): Promise<void> {
    return envOperations.track(async () => {
    await mutateEnv(name, async () => {
      const record = settings.env(name);
      // Take the Pterodactyl tools away before anything else (they can change game servers).
      if (record?.mcpToken && record.features?.ptero) {
        await settings.patchEnv(name, { features: { ...record.features, ptero: false } });
        await pushHubState();
      }
      if (record?.proxyKey) await proxy.removeKey(record.proxyKey);
      await removeEnvContainer(name, purge);
      if (directory.ownerOf(name)) await owners.set(name, null, null);
      await settings.deleteEnv(name);
      // Other modules (code maps) were still on for it until the record went.
      if (record?.mcpToken) await pushHubState().catch((e) => console.warn(`MCP hub not updated after removing ${name}: ${(e as Error).message}`));
      await audit(db(),settingsWriteContext.getStore()?.actor ?? null,"env.delete",name,{purge});
    });
    });
  },

  async logs(name: string, tail: number): Promise<string> {
    const c = await findEnvContainer(name);
    if (!c) throw new HttpError(404, `No environment named ${name}`);
    return logs(c.Id, tail);
  },

  async running(name: string): Promise<{ id: string; dns: string }> {
    const c = await findEnvContainer(name);
    if (!c) throw new HttpError(404, `No environment named ${name}`);
    if (c.State !== "running") throw new HttpError(409, `${name} is not running`);
    const probe = await probeTailscale(c.Id, true);
    if (!probe.info || probe.info.backendState !== "Running" || !probe.info.dnsName) {
      throw new HttpError(409, `${name} has not joined the tailnet yet`);
    }
    if (!probe.serveConfigured) throw new HttpError(409, `${name} is not published over Tailscale HTTPS yet`);
    return { id: c.Id, dns: probe.info.dnsName };
  },

  /**
   * A running environment for the developer API: its container and the port
   * T3 Code listens on (loopback only). Unlike running(), it doesn't need
   * the tailnet: the API reaches T3 through docker exec.
   */
  async apiTarget(name: string): Promise<{ id: string; port: number }> {
    let c = await findEnvContainer(name);
    if (!c) throw new HttpError(404, `No environment named ${name}`);
    activityHook?.(name);
    // Stopped for being idle: work for it wakes it (someone's deliberate stop doesn't).
    if (c.State !== "running" && settings.env(name)?.idleStoppedAt) {
      await this.wake(name);
      c = await findEnvContainer(name);
    }
    if (!c || c.State !== "running") throw new HttpError(409, `${name} is not running`);
    const inspect = await docker.getContainer(c.Id).inspect();
    const port = Number(inspect.Config.Env?.find((e) => e.startsWith("T3_PORT="))?.slice(8)) || 3773;
    return { id: c.Id, port };
  },

  /** Starts an environment the idle stop stopped and waits until its T3 Code answers. One wake per environment at a time. */
  wake(name: string): Promise<void> {
    const running = wakes.get(name);
    if (running) return running;
    const p = wakeOnce(name).finally(() => wakes.delete(name));
    wakes.set(name, p);
    return p;
  },

  /**
   * The T3 environment id a running environment's server reports, read over loopback through
   * docker exec (so it doesn't depend on the tailnet). The container prints it, so callers must
   * still treat it as a claim: shares.ts pins it and never lets two environments hold one id.
   */
  async environmentId(name: string): Promise<string> {
    const { id, port } = await this.apiTarget(name);
    const res = await exec(id, ["curl", "-fsS", "--max-time", "5", `http://127.0.0.1:${port}/.well-known/t3/environment`], { user: "dev", timeoutMs: 15_000 });
    if (res.exitCode !== 0) throw new HttpError(502, `${name}'s T3 Code didn't answer. Try again in a minute.`);
    let parsed: unknown;
    try { parsed = JSON.parse(res.stdout); } catch { parsed = null; }
    const environmentId = (parsed as { environmentId?: unknown } | null)?.environmentId;
    if (typeof environmentId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(environmentId)) throw new HttpError(502, `${name}'s T3 Code sent no valid environment id`);
    return environmentId;
  },

  /** Runs the t3 CLI as dev in a running environment. */
  t3(containerId: string, args: string[], timeoutMs = 60_000) {
    return exec(containerId, ["t3", ...args], { user: "dev", env: T3_ENV, timeoutMs });
  },

  async pair(name: string, opts: { label?: string; ttl?: string }): Promise<PairLink> {
    const { id, dns } = await this.running(name);
    const baseUrl = `https://${dns}`;
    const label = opts.label?.trim() || "T3 Manager";
    const ttl = /^\d+(m|h|d)$/.test(opts.ttl ?? "") ? opts.ttl! : "15m";
    const res = await exec(
      id,
      ["t3", "auth", "pairing", "create", "--base-url", baseUrl, "--ttl", ttl, "--label", label, "--json"],
      { user: "dev", env: T3_ENV, timeoutMs: 60_000 },
    );
    if (res.exitCode !== 0) throw new HttpError(502, `t3 auth pairing create failed: ${(res.stderr || res.stdout).trim().slice(-400)}`);
    const parsed = parsePairingOutput(res.stdout);
    const links = buildPairLinks(baseUrl, parsed.credential, label);
    const qrSvg = await QRCode.toString(links.pairUrl, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
    return { ...links, token: parsed.credential, expiresAt: parsed.expiresAt, qrSvg };
  },

  async sessions(name: string): Promise<PairedSession[]> {
    const c = await findEnvContainer(name);
    if (!c || c.State !== "running") return [];
    const res = await exec(c.Id, ["t3", "auth", "session", "list", "--json"], { user: "dev", env: T3_ENV, timeoutMs: 30_000 });
    const start = res.stdout.indexOf("[");
    if (res.exitCode !== 0 || start < 0) return [];
    // The environment prints this (people have root there): keep only well-formed entries.
    let list: unknown;
    try {
      list = JSON.parse(res.stdout.slice(start));
    } catch {
      return [];
    }
    if (!Array.isArray(list)) return [];
    return list.filter((s): s is PairedSession => !!s && typeof s === "object" && typeof (s as PairedSession).sessionId === "string");
  },

  async revokeSession(name: string, sessionId: string): Promise<void> {
    const c = await findEnvContainer(name);
    if (!c || c.State !== "running") throw new HttpError(409, `${name} is not running`);
    if (!/^[\w-]+$/.test(sessionId)) throw new HttpError(400, "Invalid session id");
    const res = await exec(c.Id, ["t3", "auth", "session", "revoke", sessionId], { user: "dev", env: T3_ENV });
    if (res.exitCode !== 0) throw new HttpError(502, (res.stderr || res.stdout).trim().slice(-300));
  },
};
