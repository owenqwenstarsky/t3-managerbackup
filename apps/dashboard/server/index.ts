import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { cancelSignIn, signInStatus, startSignIn, submitCallback } from "./accounts.js";
import { apiKeyActive, apiKeys, authenticateApiKey, currentPrincipal, publicUserKey, userKeys, type ApiPrincipal, type UserState } from "./apikeys.js";
import { assertEnvAccess, canSeeEnv, clearSessionCookie, currentUser, csrfCheck, clientIp, LoginThrottle, requireAuth, sessionToken, setSessionCookie, type AuthEnv } from "./auth.js";
import { config } from "./config.js";
import { connectDb, db, dbState, onDbReady } from "./db.js";
import { clearSetupCookie, checkSetupSecret, completeSetup, issueSetupCookie, needsSetup, setupCodeForLog, setupInfo, setupKind, setupVerified } from "./setup.js";
import { directory, publicUser, selfUser, sessions, temporaryPassword, users, verifyPassword, onGrantsRevoked } from "./users.js";
import { apiClientKeys, envKeys, getPolicy, keyFingerprint, resetWindows, setPolicy, usageFor, withoutMoney } from "./limits.js";
import { Meter, recentUnpricedModels } from "./meter.js";
import { Pricer } from "./pricing.js";
import { createDesktopApi, createDesktopAuth, forgetDesktopEnvPrefs, startDesktopSessionSweeper, sweepAfterStart, sweepDesktopSessions, type DesktopApiDeps } from "./desktopauth.js";
import { ProxyKeyRegistry } from "./cpa.js";
import { createDevApi } from "./devapi.js";
import {
  BRANCH_NAME,
  CODEMAP_LIMITS,
  CodemapRunner,
  MAX_CODEMAP_REPOS,
  newWebhookSecret,
  publicCodemaps,
  repoIdFor,
  validateCloneUrl,
  verifyWebhookSignature,
  type CodemapSettings,
  type HubMapList,
  CODEMAP_ROOT,
} from "./codemaps.js";
import type { AdminDeps } from "./devapi-admin.js";
import { createEnvLimitsApi } from "./envlimits.js";
import { createEnvSharesApi, desktopShareRoutes, forgetIdentity, myShares, startIdentitySweep, stopShare } from "./shares.js";
import { ConflictError as BoardConflictError, createBoardsApi, defaultBoardDeps } from "./boards.js";
import { createBoardWatcher } from "./boardwatch.js";
import { REVIEW_ROOT, ReviewRunner, reviewRoutes } from "./boardreview.js";
import { ARCHIVE_SWEEP_MS, archiveSweep, boardExtraRoutes, notifyUnblocked, snapshotSettled, SNAPSHOT_SWEEP_MS, type BoardExtraDeps } from "./boards-extra.js";
import { GC_EVERY_MS, GC_SCRIPT, isPool, resolveEnv, type WorkerInfo } from "./workers.js";
import { SkillsGitSync, validateSkillsGit } from "./skillsgit.js";
import { setCodemapLookup } from "./boardprompts.js";
import { REVIEW_BOT_LIMITS, REVIEW_EFFORTS } from "./reviewbot.js";
import { createSmallModel, SMALL_MODEL_LIMITS } from "./smallmodel.js";
import { modelKeys } from "./modelkeys.js";
import { refineRoutes } from "./boards-refine.js";
import { createEnvBoardsApi } from "./boards-env.js";
import { agentRoutes } from "./boards-agent.js";
import { desktopBoardRoutes, viewRoutes } from "./boards-ui.js";
import { startGiteaSweep, sweepGitea } from "./boards-sync.js";
import { planRoutes } from "./boardplan.js";
import { createAdminLocksApi, createEnvLocksApi, desktopLockRoutes } from "./locks.js";
import { docker, exec as dockerExec, imageExists, imageInfo, LABEL_NAME, LABEL_OWNER, listEnvContainers } from "./docker.js";
import { envs, HttpError, onEnvActivity } from "./envs.js";
import { hostUsage, RESOURCE_LIMITS, ResourceMonitor, validateLimits, validateResources, type ResourceSettings } from "./resources.js";
import { MAX_AGENT_INSTRUCTIONS, validateInstructions } from "./agents.js";
import { normalizeGitHost, validateGitToken, validateGitUsername } from "./git.js";
import { normalizeGiteaUrl, validateGiteaToken, type GiteaServer } from "./gitea.js";
import { DEFAULT_PRICING } from "./pricing.js";
import { HubError, HUB_NOT_SET_UP, mcpHub } from "./mcphub.js";
import { agentActivity, startHubAudit } from "./hubaudit.js";
import { proxy, ProxyError } from "./proxy.js";
import { MAX_PTERO_SERVERS, normalizePanelUrl, PTERO_MODES, pteroHubConfig, pteroKeyWarning, validatePtero, type PteroSettings } from "./ptero.js";
import { normalizeApiUrl, SANDBOX_ACCESS, sandboxActive, SANDBOX_LIMITS, SANDBOX_SIZES, testSandboxKey, validateSandbox, type LiveSandbox, type SandboxSettings } from "./sandbox.js";
import { settings } from "./settings.js";
import { ConflictError, skillStore } from "./skillstore.js";
import { SKILL_LIMITS } from "./skills.js";
import { threads } from "./threads.js";
import { StreamRegistry } from "./threadstream.js";
import { DIMS, events, summary, timeseries, windows, type UsageQuery } from "./usage.js";
import type {
  AgentSyncResult,
  CodemapsReply,
  CodemapView,
  LimitPolicy,
  UsageWindowKind,
  CreatedUser,
  GiteaSyncResult,
  GitSyncResult,
  McpHubSyncResult,
  PanelServer,
  PteroTestResult,
  SandboxSyncResult,
  SessionInfo,
  UsageDim,
  UsageGuide,
  UsersUsage,
  ResourceUsage,
} from "./shared/types.js";

const app = new Hono();

/** Charges usage to users and keeps the proxy's block list current (see meter.ts). */
const meter = new Meter({
  feed: (after, limit) => proxy.feed(after, limit),
  putBlocks: (blocks) => proxy.putBlocks(blocks),
  envKeys,
  ownerOf: (env) => directory.ownerOf(env)?.id,
  apiKeys: apiClientKeys,
  disabledUsers: () => new Set(directory.users().filter((u) => u.disabled).map((u) => u.id)),
  pricing: () => settings.raw.pricing,
});
/** After any change that can block or unblock someone. */
function refreshBlocks(): void {
  if (!config.proxyManagementKey || dbState().state !== "ready") return;
  meter.pushBlocks().catch((e) => console.warn(`Usage limits not pushed to the proxy: ${(e as Error).message}`));
}
directory.onChange(refreshBlocks);
// A new user API key has a proxy key that must be blocked if its user is over a limit.
userKeys.onChange(refreshBlocks);
// So is a person's first dashboard model key (the small model).
modelKeys.onChange(refreshBlocks);

app.onError((err, c) => {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES") {
    if (String((err as Error).message).includes(".sock")) {
      return c.json({ error: `Docker is not reachable at ${config.dockerSocket} (${code})` }, 503);
    }
  }
  if (err instanceof ConflictError) return c.json({ error: err.message, conflicts: err.conflicts }, 409);
  // A stale card edit (the desktop app's boards routes): send the current card so the app can show it.
  if (err instanceof BoardConflictError) return c.json({ error: err.message, item: err.item }, 409);
  const tagged = (err as { status?: unknown }).status;
  // The proxy or hub refusing the dashboard's own credential isn't the caller's sign-in failing.
  const upstream = err instanceof ProxyError || err instanceof HubError ? (err.status === 401 || err.status === 403 ? 502 : err.status) : undefined;
  const status = err instanceof HttpError ? err.status : upstream ?? (tagged === 503 ? 503 : 500);
  if (status >= 500) console.error(err);
  return c.json({ error: err.message }, status as 400);
});

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    const text = await c.req.text();
    raw = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new HttpError(400, "Send a valid JSON body");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => i.message).join("; "));
  return parsed.data;
}

// --- session ---------------------------------------------------------------
async function sessionInfo(c: Context): Promise<SessionInfo> {
  const db = dbState();
  if (db.state === "connecting") return { state: "db-unavailable", error: "Still connecting to the database…" };
  if (db.state === "unavailable") return { state: "db-unavailable", error: db.error };
  await directory.ensureLoaded();
  // An admin may have been created from the command line (cli.ts reset-admin).
  if (needsSetup()) await refreshDirectorySoon();
  if (needsSetup()) return { state: "setup", kind: setupKind(), verified: setupVerified(c) };
  const user = await currentUser(c);
  if (!user) return { state: "signed-out" };
  return { state: "signed-in", user: selfUser(user.row, directory.envsOf(user.id)) };
}
let lastDirectoryRefresh = 0;
async function refreshDirectorySoon(): Promise<void> {
  if (Date.now() - lastDirectoryRefresh < 5000) return;
  lastDirectoryRefresh = Date.now();
  await directory.refresh().catch(() => undefined);
}
app.get("/api/session", async (c) => c.json(await sessionInfo(c)));

const throttle = new LoginThrottle();
const BUSY = "Another sign-in attempt is still running. Try again in a moment.";
const jsonTooLarge = (c: Context) => c.json({ error: "JSON body is too large" }, 413);
const signInBodyLimit = bodyLimit({ maxSize: 16 * 1024, onError: jsonTooLarge });
app.post("/api/login", signInBodyLimit, async (c) => {
  const csrf = csrfCheck(c);
  if (csrf) return csrf;
  if (dbState().state !== "ready") throw new HttpError(503, "The database isn't available yet");
  await directory.ensureLoaded();
  if (needsSetup()) throw new HttpError(409, "Finish setting up T3 Manager first");
  const { username, password } = await body(c, z.object({ username: z.string().max(100), password: z.string().max(500) }));
  const keys = { user: username.trim().toLowerCase(), ip: clientIp(c) };
  const wait = throttle.wait(keys);
  if (wait > 0) {
    c.header("Retry-After", String(Math.ceil(wait / 1000)));
    return c.json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)} s.` }, 429);
  }
  if (!throttle.begin(keys)) return c.json({ error: BUSY }, 429);
  try {
    const user = await users.authenticate(username, password);
    if (!user) {
      throttle.fail(keys);
      await new Promise((r) => setTimeout(r, 600));
      return c.json({ error: "Wrong username or password" }, 401);
    }
    throttle.succeed(keys);
    const { token } = await sessions.create(user.id, c.req.header("user-agent"), user.password_hash);
    setSessionCookie(c, token);
    return c.json(await sessionInfoFor(user.id));
  } finally {
    throttle.end(keys);
  }
});
async function sessionInfoFor(userId: string): Promise<SessionInfo> {
  return { state: "signed-in", user: selfUser(await users.get(userId), directory.envsOf(userId)) };
}
app.post("/api/logout", async (c) => {
  const csrf = csrfCheck(c);
  if (csrf) return csrf;
  const token = sessionToken(c);
  if (token) {
    if (dbState().state !== "ready") throw new HttpError(503, "The database isn't available yet");
    await sessions.remove(token).catch(() => { throw new HttpError(503, "Could not revoke the session. Try signing out again"); });
  }
  clearSessionCookie(c);
  return c.json({ ok: true });
});

// --- first-run setup (no admin yet) -------------------------------------------
const setupApi = new Hono();
setupApi.use("*", async (c, next) => {
  const csrf = csrfCheck(c);
  if (csrf) return csrf;
  if (dbState().state !== "ready") throw new HttpError(503, "The database isn't available yet");
  await directory.ensureLoaded();
  if (!needsSetup()) return c.json({ error: "T3 Manager is already set up" }, 409);
  await next();
});
setupApi.post("/verify", signInBodyLimit, async (c) => {
  const { secret } = await body(c, z.object({ secret: z.string().max(500) }));
  const keys = { user: "(setup)", ip: clientIp(c) };
  const wait = throttle.wait(keys);
  if (wait > 0) return c.json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)} s.` }, 429);
  if (!throttle.begin(keys)) return c.json({ error: BUSY }, 429);
  try {
    if (!checkSetupSecret(secret)) {
      throttle.fail(keys);
      await new Promise((r) => setTimeout(r, 600));
      return c.json({ error: setupKind() === "upgrade" ? "That isn't the current admin password or the setup code" : "That isn't the setup code" }, 401);
    }
  } finally {
    throttle.end(keys);
  }
  throttle.succeed(keys);
  issueSetupCookie(c);
  return c.json({ ok: true });
});
setupApi.use("*", async (c, next) => {
  if (!setupVerified(c)) return c.json({ error: "Enter the setup code or the current admin password first", code: "setup_unverified" }, 401);
  await next();
});
async function existingEnvs() {
  const containers = await listEnvContainers().catch(() => []);
  return setupInfo(
    containers.map((ct) => ({
      name: ct.Labels[LABEL_NAME] ?? ct.Names[0]?.replace(/^\//, "") ?? ct.Id,
      owner: ct.Labels[LABEL_OWNER] || undefined,
      createdAt: ct.Created * 1000,
    })),
  );
}
setupApi.get("/info", async (c) => c.json(await existingEnvs()));
/** Recent spend per environment, to help pick limits. */
setupApi.get("/usage-guide", async (c) => c.json(await usageGuide()));
async function usageGuide(): Promise<UsageGuide> {
  if (!config.proxyManagementKey) return { envs: [], error: "The model proxy isn't configured" };
  const now = Date.now();
  const byFp = new Map(envKeys().map(({ env, key }) => [keyFingerprint(key), env]));
  const pricer = new Pricer(settings.raw.pricing);
  type Raw = { series: { group: Record<string, string>; total: { input: number; output: number; cache_read: number; cache_creation: number } }[] };
  const spend = async (from: number) => {
    const raw = await proxy.usage<Raw>("timeseries", { from: String(from), to: String(now), group: "key,model", limit: "1000", step: "day" });
    const out = new Map<string, number>();
    for (const s of raw.series) {
      const env = byFp.get(s.group.key ?? "");
      if (!env) continue;
      const cost = pricer.cost(s.group.model ?? "", s.total) ?? 0;
      out.set(env, (out.get(env) ?? 0) + Math.round(cost * 1e6));
    }
    return out;
  };
  try {
    const [week, fiveHours] = await Promise.all([spend(now - 7 * 86400_000), spend(now - 5 * 3600_000)]);
    const envs = [...byFp.values()].map((env) => ({ env, last7dMicros: week.get(env) ?? 0, last5hMicros: fiveHours.get(env) ?? 0 }));
    return { envs: envs.sort((a, b) => b.last7dMicros - a.last7dMicros) };
  } catch (e) {
    return { envs: [], error: (e as Error).message };
  }
}
const usdLimit = z.number().min(0).max(1e6).nullable();
const toMicros = (usd: number | null) => (usd === null ? null : Math.round(usd * 1e6));
const setupAccount = z.object({ username: z.string().max(100), displayName: z.string().max(200), password: z.string().max(500) });
const setupSchema = z.object({
  admin: setupAccount,
  assignments: z
    .array(
      z.object({
        env: z.string().max(100),
        to: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("admin") }),
          z.object({ kind: z.literal("new"), username: z.string().max(100), displayName: z.string().max(200) }),
        ]),
      }),
    )
    .max(1000),
  limits: z.object({ enabled: z.boolean(), fiveHourUsd: usdLimit, weeklyUsd: usdLimit }).optional(),
});
setupApi.post("/complete", bodyLimit({ maxSize: 3 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
  const input = await body(c, setupSchema);
  const known = new Set((await existingEnvs()).envs.map((e) => e.name));
  const unknown = input.assignments.filter((a) => !known.has(a.env)).map((a) => a.env);
  if (unknown.length) throw new HttpError(400, `Unknown environments: ${unknown.join(", ")}`);
  const limits = input.limits;
  const result = await completeSetup(input, async (q, admin) => {
    if (limits) await setPolicy(q, { enabled: limits.enabled, fiveHourMicros: toMicros(limits.fiveHourUsd), weeklyMicros: toMicros(limits.weeklyUsd) }, admin.id);
  });
  clearSetupCookie(c);
  const { token } = await sessions.create(result.admin.id, c.req.header("user-agent"), result.admin.password_hash);
  setSessionCookie(c, token);
  console.log(`Setup finished: admin ${result.admin.username}, ${result.created.length} new user(s).`);
  if (config.adminPassword) console.warn("ADMIN_PASSWORD is no longer used; you can remove it from .env.");
  void envs.syncGit().catch(() => undefined);
  return c.json({ session: await sessionInfoFor(result.admin.id), created: result.created satisfies CreatedUser[] });
});
app.route("/api/setup", setupApi);

// --- shared admin operations (dashboard routes and management keys) ------------
const userState = (id: string): UserState => {
  const u = directory.user(id);
  return !u ? "missing" : u.disabled ? "disabled" : "active";
};
/**
 * Developer API keys' proxy client keys, registered with the proxy on first
 * model call. The block list is pushed first, so a new key of a user who's
 * over a limit is blocked before its first request goes through.
 */
const proxyKeyRegistry = new ProxyKeyRegistry(async (key, label) => {
  await meter.pushBlocks({ force: true });
  await proxy.addKey(key, label, "");
});
/**
 * The small model (smallmodel.ts): each call runs on the caller's own model key,
 * registered with the proxy on first use, so it's charged to them and blocked
 * while they're over a limit.
 */
const smallModel = createSmallModel({
  model: () => settings.raw.smallModel.model,
  proxyUrl: () => (config.proxyManagementKey ? config.proxyUrl : ""),
  keyFor: async (userId) => {
    const key = await modelKeys.forUser(userId);
    await proxyKeyRegistry.ensure(key, `dashboard:${directory.user(userId)?.username ?? userId}`);
    return key;
  },
  rejected: (key) => proxyKeyRegistry.forget(key),
});
/** Takes a revoked key's proxy client key out of the proxy (best effort: nobody else knows it). */
function dropProxyKey(key: string | undefined): void {
  if (!key) return;
  proxyKeyRegistry.forget(key);
  if (!config.proxyManagementKey) return;
  proxy.removeKey(key).catch((e) => console.warn(`Could not remove an API key's proxy key: ${(e as Error).message}`));
}
const adminOps = {
  async createEnv(input: { name: string; ownerId?: string; tsAuthKey?: string; features?: { ptero?: boolean; sandbox?: boolean }; worker?: boolean }, actor: string | null) {
    const created = await envs.create({ ...input, actor: actor ?? undefined });
    // Covers an environment removed without the dashboard, whose flags were never cleared.
    await forgetDesktopEnvPrefs(input.name);
    await forgetIdentity(input.name);
    return created;
  },
  async removeEnv(name: string, purge: boolean) {
    await envs.remove(name, purge);
    await forgetDesktopEnvPrefs(name);
    await forgetIdentity(name);
  },
  async envAction(name: string, action: "start" | "stop" | "restart") {
    await envs.action(name, action);
    if (action !== "stop") sweepAfterStart(desktopDeps);
  },
  /** Deletes a user, then their API keys' proxy keys (the rows cascade). */
  async removeUser(id: string, actor: string | null) {
    const keys = userKeys.of(id).map((k) => k.proxyKey);
    const modelKey = modelKeys.of(id);
    await users.remove(id, actor);
    await userKeys.reload().catch(() => undefined);
    await modelKeys.reload().catch(() => undefined);
    keys.forEach(dropProxyKey);
    dropProxyKey(modelKey);
  },
  async resetUser(id: string, windows: UsageWindowKind[], actor: string | null) {
    await resetWindows(id, windows, actor);
    await meter.pushBlocks().catch((e) => console.warn(`Usage limits not pushed to the proxy: ${(e as Error).message}`));
    const [one] = await usageFor([id]);
    return one;
  },
  async setLimitPolicy(input: Omit<LimitPolicy, "updatedAt">, actor: string | null) {
    const policy = await setPolicy(db(), input, actor);
    refreshBlocks();
    return policy;
  },
  async accountByName(name: string) {
    const account = (await proxy.accounts()).find((a) => a.name === name);
    if (!account) throw new HttpError(404, `No account named ${name}`);
    return account;
  },
  async resetAccountCooldown(name: string) {
    const account = await this.accountByName(name);
    if (!account.authIndex) throw new HttpError(409, "The proxy didn't report an index for this account, so its cooldown can't be reset");
    await proxy.resetCooldown(account.authIndex);
  },
};

/** The dashboard's admin functions, for management keys (devapi-admin.ts). */
const adminDeps: AdminDeps = {
  envs: {
    create: (input, actor) => adminOps.createEnv(input, actor),
    remove: (env, purge) => adminOps.removeEnv(env, purge),
    setOwner: (env, userId, actor) => envs.setOwner(env, userId, actor),
    setFeatures: (env, features) => envs.setFeatures(env, features),
  },
  users: {
    list: () => users.list(),
    get: async (id) => {
      const row = await users.get(id);
      return publicUser(row, directory.envsOf(row.id));
    },
    create: async (input, actor) => {
      const temporary = temporaryPassword();
      const row = await users.create({ ...input, password: temporary, mustChangePassword: true }, actor);
      return { user: publicUser(row), temporaryPassword: temporary };
    },
    update: async (id, patch, actor) => {
      const row = await users.update(id, patch, actor);
      if (patch.displayName !== undefined) void envs.syncGit().catch(() => undefined);
      return publicUser(row, directory.envsOf(row.id));
    },
    resetPassword: async (id, actor) => {
      const row = await users.get(id);
      const temporary = temporaryPassword();
      await users.setPassword(row.id, temporary, { temporary: true, actor });
      return { user: publicUser(await users.get(row.id), directory.envsOf(row.id)), temporaryPassword: temporary };
    },
    remove: (id, actor) => adminOps.removeUser(id, actor),
  },
  limits: {
    policy: () => getPolicy(),
    setPolicy: (p, actor) => adminOps.setLimitPolicy(p, actor),
    usage: (ids) => usageFor(ids),
    reset: (id, windows, actor) => adminOps.resetUser(id, windows, actor),
  },
  proxy: {
    accounts: () => proxy.accounts(),
    limits: (opts) => proxy.limits(opts),
    setDisabled: (name, disabled) => proxy.setAccountDisabled(name, disabled),
    refresh: (name) => proxy.refreshAccount(name),
    verify: (name) => proxy.verifyAccount(name),
    remove: (name) => proxy.deleteAccount(name),
    resetCooldown: (name) => adminOps.resetAccountCooldown(name),
    resetAllCooldowns: () => proxy.resetAllCooldowns(),
    resetCredit: async (name) => proxy.consumeResetCredit((await adminOps.accountByName(name)).id),
    routing: () => proxy.routing(),
    setRouting: (strategy) => proxy.setRoutingStrategy(strategy),
    usage: async (view, query) => {
      if (view === "summary") return summary(usageQueryFrom(query));
      if (view === "timeseries") return timeseries(usageQueryFrom(query));
      if (view === "events") return events(query);
      const dim = (query.dim ?? "account") as UsageDim;
      if (!DIMS.includes(dim)) throw new HttpError(400, "Unknown dimension");
      return windows(dim);
    },
  },
};

/** A developer API key's proxy client key, registered with the proxy. Labelled in usage statistics. */
async function upstreamKey(p: ApiPrincipal): Promise<string> {
  if (p.kind === "management") {
    const key = apiKeys.proxyKey(p.id);
    if (!key) throw new HttpError(401, "The API key was revoked");
    await proxyKeyRegistry.ensure(key, `Management key · ${p.name}`);
    return key;
  }
  const rec = userKeys.get(p.id);
  if (!rec) throw new HttpError(401, "The API key was revoked");
  const who = directory.user(rec.userId)?.username ?? "user";
  await proxyKeyRegistry.ensure(rec.proxyKey, `API key · ${who}/${rec.name}`);
  return rec.proxyKey;
}

// --- developer API (API keys, not the session cookie) -------------------------
// Mounted before the dashboard's /api so its requests never reach requireAuth.
app.route(
  "/api/v1",
  createDevApi({
    authenticate: (key) => authenticateApiKey(key, userState),
    keyActive: (id) => apiKeyActive(id, userState),
    current: (id) => currentPrincipal(id, userState),
    ownerOf: (env) => directory.ownerOf(env)?.id,
    userInfo: (id) => {
      const u = directory.user(id);
      return u ? { id: u.id, username: u.username, displayName: u.displayName } : undefined;
    },
    listEnvs: () => envs.list(),
    envs: {
      get: (env) => envs.get(env),
      logs: (env, tail) => envs.logs(env, tail),
      action: (env, action) => adminOps.envAction(env, action),
      update: (env) => envs.update(env),
    },
    threads,
    // Resolved at request time: the board store and code map runner are set up further down.
    boards: {
      list: () => boards.store.list(),
      get: (key) => boards.store.get(key),
      idOf: async (ref) => {
        const m = /^([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,9})$/.exec(ref.trim());
        const [row] = m
          ? await db().query<{ id: string }>("SELECT i.id FROM board_items i JOIN boards b ON b.id = i.board_id WHERE b.key = $1 AND i.number = $2", [m[1]!.toUpperCase(), Number(m[2])])
          : [];
        if (!row) throw new HttpError(404, `No card ${ref}`);
        return row.id;
      },
      item: (id) => boards.store.getItem(id),
      create: (key, input, actor) => boards.store.createItem(key, input, actor),
      update: (id, patch, actor) => boards.store.updateItem(id, patch, actor),
      comment: (id, body, actor) => boards.store.comment(id, body, actor),
    },
    codemaps: {
      list: async () => publicCodemaps(settings.raw.codemaps).repos.map((r) => ({ id: r.id, title: r.title, cloneUrl: r.cloneUrl, branch: r.branch, headSha: r.headSha, mappedSha: r.mappedSha, status: r.status })),
      get: async (id, part) => {
        const repo = publicCodemaps(settings.raw.codemaps).repos.find((r) => r.id === id);
        if (!repo) throw new HttpError(404, `No tracked repository ${id}`);
        const view = await mcpHub.route<CodemapView>("codemap", "get", { repo: id });
        const parts = Object.keys(view.parts ?? {}).sort();
        if (part && !parts.includes(part)) throw new HttpError(404, parts.length ? `No part ${part}. Parts: ${parts.join(", ")}` : "This map has no parts");
        return {
          repo: { id: repo.id, title: repo.title, cloneUrl: repo.cloneUrl, branch: repo.branch, headSha: repo.headSha, mappedSha: repo.mappedSha, status: repo.status },
          commit: view.meta?.commit ?? null,
          revision: view.meta?.revision ?? null,
          parts,
          text: part ? (view.parts?.[part] ?? null) : view.map,
        };
      },
    },
    streams: new StreamRegistry(),
    cpa: { enabled: () => !!config.proxyManagementKey, proxyUrl: config.proxyUrl, upstreamKey, rejected: (key) => proxyKeyRegistry.forget(key) },
    usage: async (userId) => {
      const [mine] = await usageFor([userId]);
      if (!mine) throw new HttpError(404, "No such user");
      return directory.user(userId)?.role === "admin" ? mine : withoutMoney(mine);
    },
    admin: adminDeps,
  }),
);

// Desktop codes and bearer tokens never pass through cookie authentication.
const desktopDeps: DesktopApiDeps = {
  listEnvs: () => envs.list(),
  pair: (name, opts) => envs.pair(name, opts),
  start: (name) => envs.action(name, "start"),
  sessions: (name) => envs.sessions(name),
  revokeSession: (name, sessionId) => envs.revokeSession(name, sessionId),
};
const desktopAuth = createDesktopAuth(desktopDeps);
// The grants' cleanup rows are already committed; this only works through them sooner.
onGrantsRevoked(() => sweepDesktopSessions(desktopDeps));
app.route("/api/desktop", desktopAuth.tokenApi);
// Card dependencies, archive and transcripts (boards-extra.ts), for the cookie and desktop APIs.
const boardExtraDeps: BoardExtraDeps = { db, threads, log: (msg) => console.log(msg) };
app.route(
  "/api/desktop/v1",
  createDesktopApi(desktopDeps, [
    // Resolved per request: the review runner and the board extras are set up further down.
    desktopBoardRoutes(undefined, undefined, [reviewRoutes(() => reviewRunner), boardExtraRoutes(boardExtraDeps), refineRoutes(() => smallModel)]),
    desktopShareRoutes(),
    desktopLockRoutes(),
  ]),
);

// --- pool limits for T3 Code in environments (their proxy key, not the cookie) ---
// T3 Code reads these as a CLIProxyAPI "usage limit source"; see envlimits.ts.
app.route(
  "/api/env/cliproxy",
  createEnvLimitsApi({
    envKeys: () => Object.entries(settings.raw.envs).flatMap(([env, r]) => (r.proxyKey ? [{ env, key: r.proxyKey }] : [])),
    limits: () => proxy.limits(),
    accounts: () => proxy.accounts(),
    consumeResetCredit: (id) => proxy.consumeResetCredit(id),
    resetCooldown: (index) => proxy.resetCooldown(index),
    planFor: async (env) => {
      const owner = dbState().state === "ready" ? directory.ownerOf(env) : undefined;
      if (!owner) return null;
      const [u] = await usageFor([owner.id]);
      return u && !u.unlimited ? u : null;
    },
  }),
);

// --- code maps: the runner and Gitea's push webhook ----------------------------
/** Runs a script as dev in an environment (the code map and review bot runners use it). */
async function envShell(env: string, script: string, vars: Record<string, string>, timeoutMs: number) {
  const { id } = await envs.apiTarget(env);
  return dockerExec(id, ["sh", "-c", script], {
    user: "dev",
    env: ["HOME=/home/dev", "GIT_TERMINAL_PROMPT=0", ...Object.entries(vars).map(([k, v]) => `${k}=${v}`)],
    timeoutMs,
  });
}
// --- Worker environments (the review bot's and code maps' own) ---------------
async function workerList(): Promise<WorkerInfo[]> {
  const list = await listEnvContainers();
  return Object.entries(settings.raw.envs)
    .filter(([, rec]) => rec.role === "worker")
    .map(([name]) => ({ name, running: list.some((c) => c.Labels[LABEL_NAME] === name && c.State === "running") }));
}
/** Reviews in flight per environment. */
async function reviewLoad(): Promise<Map<string, number>> {
  const rows = await db().query<{ env: string; n: number }>("SELECT env, count(*)::int AS n FROM board_reviews WHERE state IN ('auditing', 'idle', 'ending') GROUP BY env");
  return new Map(rows.map((r) => [r.env, Number(r.n)]));
}
/** Mapping runs in flight per environment. */
async function mappingLoad(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const r of settings.raw.codemaps.repos) if (r.run) out.set(r.run.env, (out.get(r.run.env) ?? 0) + 1);
  return out;
}
/** The environments the bots may use right now (the pool: every running worker). */
async function botEnvs(choice: string): Promise<string[]> {
  if (!choice) return [];
  if (!isPool(choice)) return [choice];
  return (await workerList()).filter((w) => w.running).map((w) => w.name);
}
/**
 * Hourly cleanup in the environments the bots use: worktrees and branches of
 * reviews that are over, stale review clones, clones of untracked repos.
 */
async function workerCleanup(): Promise<void> {
  const reviewEnvs = settings.raw.reviewBot.env ? await botEnvs(settings.raw.reviewBot.env) : [];
  const mapperEnvs = await botEnvs(settings.raw.codemaps.mapperEnv);
  const tracked = settings.raw.codemaps.repos.map((r) => r.id).join("\n");
  for (const env of new Set([...reviewEnvs, ...mapperEnvs])) {
    try {
      const rows = dbState().state === "ready"
        ? await db().query<{ branch: string }>("SELECT branch FROM board_reviews WHERE env = $1 AND branch IS NOT NULL AND state IN ('auditing', 'idle', 'ending')", [env])
        : null;
      // Without the database we can't tell which reviews are running: leave review worktrees alone.
      if (!rows) continue;
      const r = await envShell(
        env,
        GC_SCRIPT,
        {
          T3M_REVIEW_ROOT: REVIEW_ROOT,
          T3M_ACTIVE: rows.map((x) => x.branch).join("\n"),
          T3M_CODEMAP_ROOT: mapperEnvs.includes(env) ? CODEMAP_ROOT : "",
          T3M_TRACKED: tracked,
        },
        10 * 60_000,
      );
      const removed = r.stdout.trim().split("\n").filter(Boolean);
      if (removed.length) console.log(`Cleanup in ${env}: ${removed.length} removed (${removed.slice(0, 5).join("; ")}${removed.length > 5 ? "; …" : ""})`);
    } catch (e) {
      console.warn(`Cleanup in ${env} skipped: ${(e as Error).message}`);
    }
  }
}
// Board prompts point agents at a card repository's code map while code maps are on.
setCodemapLookup((repo) => {
  const s = settings.raw.codemaps;
  if (!s.enabled) return undefined;
  const want = repo.trim().toLowerCase().replace(/\.git$/, "").replace(/^\/+|\/+$/g, "");
  if (!want) return undefined;
  const hits = s.repos.filter((r) => r.remote === want || r.remote.endsWith(`/${want}`));
  return hits.length === 1 ? hits[0]!.id : undefined;
});

const codemapRunner = new CodemapRunner({
  load: () => settings.raw.codemaps,
  save: (next) => settings.update({ codemaps: next }),
  shell: envShell,
  resolveEnv: (choice, key) => resolveEnv(choice, key, "code maps", { workers: workerList, load: mappingLoad }),
  hub: (route, args) => mcpHub.route("codemap", route, args),
  pushHub: () => envs.pushHubState(),
  threads,
});

/**
 * Gitea calls this on a push. It only asks for an immediate poll of that
 * repo: the payload (and its commit) is ignored, so a forged body can't
 * choose what gets mapped. Signed with the webhook secret (Code maps page).
 */
/** A push to the skills repository (Gitea webhook, signed with Skills → Sync from Git's secret): sync now. */
app.post("/api/hooks/skills", bodyLimit({ maxSize: 25 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
  const s = settings.raw.skillsGit;
  const raw = Buffer.from(await c.req.arrayBuffer());
  const sig = c.req.header("x-gitea-signature") ?? c.req.header("x-hub-signature-256");
  if (!verifyWebhookSignature(s.webhookSecret, raw, sig)) return c.json({ error: "bad signature" }, 401);
  if (!s.enabled) return c.json({ ok: true, ignored: "skill sync is off" }, 202);
  void skillsGit.sync().catch(() => undefined);
  return c.json({ ok: true }, 202);
});

/**
 * Gitea push and pull request webhooks (signed with the review bot's webhook
 * secret): the board sweep and the review bot look right away instead of at
 * their next poll. The payload only triggers; what changed is read from Gitea.
 */
app.post("/api/hooks/gitea", bodyLimit({ maxSize: 25 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
  const raw = Buffer.from(await c.req.arrayBuffer());
  const sig = c.req.header("x-gitea-signature") ?? c.req.header("x-hub-signature-256");
  if (!verifyWebhookSignature(settings.raw.reviewBot.webhookSecret, raw, sig)) return c.json({ error: "bad signature" }, 401);
  void sweepGitea(defaultBoardDeps).catch(() => undefined);
  reviewRunner.kick();
  return c.json({ ok: true }, 202);
});

app.post("/api/hooks/codemap/:repoId", bodyLimit({ maxSize: 25 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
  const s = settings.raw.codemaps;
  const raw = Buffer.from(await c.req.arrayBuffer());
  const sig = c.req.header("x-gitea-signature") ?? c.req.header("x-hub-signature-256");
  if (!verifyWebhookSignature(s.webhookSecret, raw, sig)) return c.json({ error: "bad signature" }, 401);
  const id = c.req.param("repoId");
  if (!s.repos.some((r) => r.id === id)) return c.json({ error: "unknown repo" }, 404);
  if (!s.enabled) return c.json({ ok: true, ignored: "code maps are off" }, 202);
  codemapRunner.kick({ repo: id });
  return c.json({ ok: true }, 202);
});

app.route("/api/env/shares", createEnvSharesApi());
// T3 Code reports the threads linked to board cards here, its agents use the board tools, and its
// board view reads. The environment's key never acts as its owner: people change cards from T3 Code
// through /api/desktop/v1/boards with their own sign-in.
app.route("/api/env/boards", createEnvBoardsApi({}, [agentRoutes, viewRoutes]));
app.route("/api/env/locks", createEnvLocksApi());

const api = new Hono<AuthEnv>();
api.use("*", requireAuth);

/**
 * What users (not admins) may call. Everything else is admin-only, so a new
 * route is safe by default. Environment routes also check ownership.
 */
const USER_ROUTES: [string, RegExp][] = [
  ["POST", /^\/api\/desktop\/authorize$/],
  ["GET", /^\/api\/desktop\/grants$/],
  ["DELETE", /^\/api\/desktop\/grants\/[^/]+$/],
  ["GET", /^\/api\/me$/],
  ["POST", /^\/api\/me\/password$/],
  ["GET", /^\/api\/me\/usage$/],
  ["GET", /^\/api\/me\/api-keys$/],
  ["POST", /^\/api\/me\/api-keys$/],
  ["PATCH", /^\/api\/me\/api-keys\/[^/]+$/],
  ["DELETE", /^\/api\/me\/api-keys\/[^/]+$/],
  ["GET", /^\/api\/me\/shares$/],
  ["POST", /^\/api\/me\/shares\/[^/]+\/stop$/],
  ["GET", /^\/api\/status$/],
  ["GET", /^\/api\/envs$/],
  ["GET", /^\/api\/envs\/[^/]+$/],
  ["GET", /^\/api\/envs\/[^/]+\/(logs|sessions)$/],
  ["GET", /^\/api\/resources\/usage$/],
  ["POST", /^\/api\/envs\/[^/]+\/(start|stop|restart|update|pair)$/],
  ["DELETE", /^\/api\/envs\/[^/]+\/sessions\/[^/]+$/],
  // Boards: everyone views and edits cards; board settings stay admin-only.
  ["GET", /^\/api\/boards$/],
  // Board keys are case-insensitive (the store uppercases them).
  ["GET", /^\/api\/boards\/[A-Za-z][A-Za-z0-9]{1,9}(\/stream)?$/],
  ["POST", /^\/api\/boards\/[A-Za-z][A-Za-z0-9]{1,9}\/items$/],
  ["GET", /^\/api\/boards\/items\/[^/]+$/],
  ["PATCH", /^\/api\/boards\/items\/[^/]+$/],
  ["DELETE", /^\/api\/boards\/items\/[^/]+$/],
  ["POST", /^\/api\/boards\/items\/[^/]+\/(comments|links)$/],
  ["DELETE", /^\/api\/boards\/items\/[^/]+\/links\/[^/]+$/],
  // Planning and running a card: environment access is checked per request.
  ["GET", /^\/api\/boards\/items\/[^/]+\/(targets|projects)$/],
  // Providers and models of an environment the user may use (assertEnvAccess), for model pickers.
  ["GET", /^\/api\/boards\/[A-Za-z][A-Za-z0-9]{1,9}\/models$/],
  ["POST", /^\/api\/boards\/items\/[^/]+\/(plan|plan\/feedback|implement|run)$/],
  // The review bot on a card: Run review / Stop (its settings, /api/review-bot, stay admin-only).
  ["POST", /^\/api\/boards\/items\/[^/]+\/review(\/stop)?$/],
  ["POST", /^\/api\/boards\/items\/[^/]+\/(deps|archive|unarchive|clone)$/],
  ["DELETE", /^\/api\/boards\/items\/[^/]+\/deps\/[^/]+$/],
  ["GET", /^\/api\/boards\/[A-Za-z][A-Za-z0-9]{1,9}\/archived$/],
  ["GET", /^\/api\/boards\/items\/[^/]+\/links\/[^/]+\/transcript$/],
  // Refine a description with the small model (charged to the caller; nothing is saved).
  ["POST", /^\/api\/boards\/items\/[^/]+\/refine$/],
  ["GET", /^\/api\/me\/inbox$/],
];
api.use("*", async (c, next) => {
  const user = c.get("user");
  if (user.role !== "admin" && !USER_ROUTES.some(([m, re]) => m === c.req.method && re.test(c.req.path))) {
    return c.json({ error: "Only admins can do that" }, 403);
  }
  await next();
});
/** The environment named in the path, after checking the user may see it. */
function envParam(c: Context<AuthEnv>): string {
  const name = c.req.param("name") ?? "";
  assertEnvAccess(c.get("user"), name);
  return name;
}

api.route("/desktop", desktopAuth.cookieApi);

// --- me ----------------------------------------------------------------------
api.get("/me", (c) => {
  const u = c.get("user");
  return c.json(selfUser(u.row, directory.envsOf(u.id)));
});
api.post("/me/password", async (c) => {
  const u = c.get("user");
  const input = await body(c, z.object({ current: z.string().max(500).optional(), password: z.string().max(500) }));
  // A temporary password was just typed to sign in; otherwise confirm the current one.
  if (!u.mustChangePassword && !(await verifyPassword(input.current ?? "", u.row.password_hash))) {
    await new Promise((r) => setTimeout(r, 600));
    throw new HttpError(400, "The current password is wrong");
  }
  // Also covers the forced change, where the form doesn't send the temporary password.
  if (await verifyPassword(input.password, u.row.password_hash)) throw new HttpError(400, "Choose a password that differs from the current one");
  await users.setPassword(u.id, input.password, { temporary: false, actor: u.id, keepSession: u.sessionId, expectedHash: u.row.password_hash });
  return c.json(await sessionInfoFor(u.id));
});

/** Your own limits: percentages and reset times (admins also see dollars). */
api.get("/me/usage", async (c) => {
  const u = c.get("user");
  const [mine] = await usageFor([u.id]);
  return c.json(u.role === "admin" ? mine : withoutMoney(mine));
});

api.get("/me/shares", async (c) => c.json(await myShares(c.get("user").id)));

// --- boards ----------------------------------------------------------------------
// Card watches: wake a card's thread when someone else changes the card (every board store shares these deps).
const boardWatcher = createBoardWatcher({
  db: () => defaultBoardDeps.db(),
  send: async (env, threadId, input) => {
    await threads.send(env, threadId, { message: input.message, mode: "auto", ...(input.notification ? { notification: input.notification } : {}) });
  },
  userName: (id) => (id ? (directory.user(id)?.displayName ?? "Someone") : "Someone"),
  reviewBotName: () => settings.raw.reviewBot.name,
});
defaultBoardDeps.onItemChange = (item, actor, activity) => {
  void boardWatcher.changed(item, actor, activity);
  // A card that others wait for is done: tell them (their watching threads wake on the comment).
  if (activity.some((a) => a.kind === "status_change")) {
    void (async () => {
      const [st] = await db().query<{ category: string }>("SELECT category FROM board_statuses WHERE id = $1", [item.statusId]);
      if (st?.category === "done") await notifyUnblocked(boards.store, db(), item);
    })().catch(() => undefined);
  }
  // A card moved to review or got a PR: the review bot looks at once rather than on its next tick.
  reviewRunner.kick();
};
defaultBoardDeps.onThreadLinked = (env, threadId, info) => void boardWatcher.linked(env, threadId, info);
const boards = createBoardsApi(defaultBoardDeps, {}, [planRoutes(), reviewRoutes(() => reviewRunner), boardExtraRoutes(boardExtraDeps), refineRoutes(() => smallModel)]);

/**
 * What's waiting for the signed-in person: their cards (assigned, or created
 * and unassigned) that aren't done, plans ready to approve on them, reviews
 * that stopped for a person, and comments that mention them (two weeks).
 */
api.get("/me/inbox", async (c) => {
  const me = c.get("user");
  const u = directory.user(me.id);
  const mine = await db().query<{ id: string; ref: string; title: string; status: string; category: string; plan_state: string; updated_at: number; verdict: string | null; review_state: string | null; blocked: number }>(
    `SELECT i.id, b.key || '-' || i.number AS ref, i.title, st.name AS status, st.category, i.plan_state, i.updated_at,
            r.verdict, r.state AS review_state,
            (SELECT count(*)::int FROM board_item_deps d JOIN board_items bi ON bi.id = d.blocked_by JOIN board_statuses bs ON bs.id = bi.status_id
              WHERE d.item_id = i.id AND bs.category <> 'done') AS blocked
     FROM board_items i JOIN boards b ON b.id = i.board_id JOIN board_statuses st ON st.id = i.status_id
     LEFT JOIN LATERAL (SELECT verdict, state FROM board_reviews WHERE item_id = i.id ORDER BY updated_at DESC LIMIT 1) r ON true
     WHERE i.archived_at IS NULL AND st.category <> 'done'
       AND (i.assignee_user_id = $1 OR (i.assignee_user_id IS NULL AND i.created_by = $1))
     ORDER BY i.updated_at DESC LIMIT 200`,
    [me.id],
  );
  const handle = u?.username?.toLowerCase();
  const mentions = handle
    ? await db().query<{ id: string; ref: string; title: string; body: string; at: number }>(
        `SELECT i.id, b.key || '-' || i.number AS ref, i.title, a.data->>'body' AS body, a.at
         FROM board_activity a JOIN board_items i ON i.id = a.item_id JOIN boards b ON b.id = i.board_id
         WHERE a.kind = 'comment' AND a.at > $1 AND lower(a.data->>'body') LIKE '%@' || $2 || '%' AND (a.actor_user_id IS NULL OR a.actor_user_id <> $3)
         ORDER BY a.at DESC LIMIT 50`,
        [Date.now() - 14 * 86_400_000, handle, me.id],
      )
    : [];
  const item = (r: (typeof mine)[number], why: string) => ({ id: r.id, ref: r.ref, title: r.title, status: r.status, why, updatedAt: new Date(Number(r.updated_at)).toISOString() });
  return c.json({
    planReady: mine.filter((r) => r.plan_state === "ready").map((r) => item(r, "Plan ready to approve")),
    needsHuman: mine.filter((r) => r.verdict === "needs-human" || (r.review_state === "stopped" && r.verdict === "changes-requested")).map((r) => item(r, "The review bot asked for a person")),
    mine: mine.map((r) => item(r, r.blocked ? `Blocked by ${r.blocked} card${r.blocked === 1 ? "" : "s"}` : r.category === "review" ? "In review" : r.category === "in_progress" ? "In progress" : "To do")),
    mentions: mentions.map((m) => ({ id: m.id, ref: m.ref, title: m.title, excerpt: (m.body ?? "").slice(0, 300), at: new Date(Number(m.at)).toISOString() })),
  });
});
api.route("/boards", boards.api);

// The review bot: audits the PRs of cards in review from the admin-chosen environment (boardreview.ts).
const reviewRunner = new ReviewRunner({
  db: () => defaultBoardDeps.db(),
  store: boards.store,
  load: () => settings.raw.reviewBot,
  giteaServers: () => settings.raw.giteaServers,
  shell: envShell,
  resolveEnv: (choice, key) => resolveEnv(choice, key, "the review bot", { workers: workerList, load: reviewLoad }),
  threads,
});
// --- the small model (smallmodel.ts) ---------------------------------------------
api.get("/small-model", (c) => c.json({ smallModel: settings.raw.smallModel }));
api.put("/small-model", async (c) => {
  const input = await body(c, z.object({ model: z.string().trim().max(SMALL_MODEL_LIMITS.model).regex(/^[^\s]*$/, "Model ids have no spaces") }));
  settings.update({ smallModel: { ...settings.raw.smallModel, model: input.model } });
  return c.json({ smallModel: settings.raw.smallModel });
});
/** The pool's models, for the Small model picker: the proxy's /v1/models, asked with the admin's own model key. */
api.get("/small-model/models", async (c) => {
  if (!config.proxyManagementKey) throw new HttpError(503, "The model proxy isn't set up on this dashboard");
  const user = c.get("user");
  const key = await modelKeys.forUser(user.id);
  await proxyKeyRegistry.ensure(key, `dashboard:${user.username}`);
  let res: Response;
  try {
    res = await fetch(new URL("/v1/models", config.proxyUrl), { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new HttpError(502, `The model proxy couldn't be reached: ${(e as Error).message}`);
  }
  if (res.status === 401) proxyKeyRegistry.forget(key);
  if (!res.ok) throw new HttpError(502, `The model proxy couldn't list models (${res.status})`);
  const data = (await res.json().catch(() => ({}))) as { data?: { id?: unknown; owned_by?: unknown }[] };
  const models = (data.data ?? [])
    .filter((m): m is { id: string; owned_by?: unknown } => typeof m?.id === "string" && m.id !== "")
    .map((m) => ({ id: m.id, ownedBy: typeof m.owned_by === "string" ? m.owned_by : "" }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return c.json({ models });
});
api.get("/review-bot", (c) => c.json({ reviewBot: settings.raw.reviewBot }));
api.put("/review-bot", async (c) => {
  const L = REVIEW_BOT_LIMITS;
  const range = ([lo, hi]: readonly [number, number]) => z.number().int().min(lo).max(hi);
  const input = await body(
    c,
    z.object({
      enabled: z.boolean().optional(),
      env: z.string().trim().max(63).optional(),
      name: z.string().trim().min(1, "Give the bot a name").max(L.name).optional(),
      model: z
        .object({
          provider: z.string().trim().min(1, "Pick a provider").max(100),
          model: z.string().trim().min(1, "Name the model").max(200),
          effort: z.enum(REVIEW_EFFORTS),
          fastMode: z.boolean(),
        })
        .optional(),
      instructions: z.string().max(L.instructions).optional(),
      boards: z.array(z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, "Board keys look like T3M")).max(L.boards).optional(),
      maxRounds: range(L.maxRounds).optional(),
      debounceSeconds: range(L.debounceSeconds).optional(),
      turnTimeoutMinutes: range(L.turnTimeoutMinutes).optional(),
      stopAfterRejections: range(L.stopAfterRejections).optional(),
      waitForCi: z.boolean().optional(),
      postPrReview: z.boolean().optional(),
      profiles: z
        .record(
          z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, "Board keys look like T3M"),
          z.object({
            instructions: z.string().max(L.instructions).optional(),
            model: z
              .object({
                provider: z.string().trim().min(1).max(100),
                model: z.string().trim().min(1).max(200),
                effort: z.enum(REVIEW_EFFORTS),
                fastMode: z.boolean(),
              })
              .optional(),
          }),
        )
        .optional(),
    }),
  );
  const cur = settings.raw.reviewBot;
  const env = input.env ?? cur.env;
  if (env && env !== cur.env && !isPool(env) && !(await envs.list()).some((e) => e.name === env)) throw new HttpError(400, `No environment named ${env}`);
  const enabled = input.enabled ?? cur.enabled;
  if (enabled && !env) throw new HttpError(400, "Pick the environment review threads run in first");
  settings.update({
    reviewBot: {
      ...cur,
      ...input,
      enabled,
      env,
      boards: input.boards ? [...new Set(input.boards)] : cur.boards,
    },
  });
  if (enabled) reviewRunner.kick();
  return c.json({ reviewBot: settings.raw.reviewBot });
});
api.post("/me/shares/:id/stop", async (c) => {
  await stopShare(c.req.param("id"), c.get("user"));
  return c.json({ ok: true });
});

// --- usage limits (admin) ---------------------------------------------------------
api.get("/limits", async (c) => c.json(await getPolicy()));
api.put("/limits", async (c) => {
  const input = await body(c, z.object({ enabled: z.boolean(), fiveHourMicros: z.number().int().min(0).max(1e12).nullable(), weeklyMicros: z.number().int().min(0).max(1e12).nullable() }));
  return c.json(await adminOps.setLimitPolicy(input, c.get("user").id));
});
api.get("/users/usage", async (c) => {
  const [list, policy, unpricedModels] = await Promise.all([usageFor("all"), getPolicy(), recentUnpricedModels(settings.raw.pricing)]);
  return c.json({ users: list, policy, unpricedModels, meter: meter.state() } satisfies UsersUsage);
});
api.get("/users/:id/usage", async (c) => {
  const [one] = await usageFor([(await users.get(c.req.param("id"))).id]);
  return c.json(one);
});
/** Closes a user's windows; their next request opens fresh ones. */
api.post("/users/:id/reset", async (c) => {
  const { windows } = await body(c, z.object({ windows: z.array(z.enum(["5h", "week"])).min(1).max(2) }));
  return c.json(await adminOps.resetUser(c.req.param("id"), windows, c.get("user").id));
});

// --- users (admin) -------------------------------------------------------------
api.get("/users", async (c) => c.json(await users.list()));
const roleSchema = z.enum(["admin", "user"]);
api.post("/users", async (c) => {
  const input = await body(c, z.object({ username: z.string().max(100), displayName: z.string().max(200), role: roleSchema }));
  const temporary = temporaryPassword();
  const row = await users.create({ ...input, password: temporary, mustChangePassword: true }, c.get("user").id);
  return c.json({ user: publicUser(row), temporaryPassword: temporary } satisfies CreatedUser, 201);
});
const micros = z.number().int().min(0).max(1e12).nullable();
api.patch("/users/:id", async (c) => {
  const input = await body(
    c,
    z.object({
      displayName: z.string().max(200).optional(),
      role: roleSchema.optional(),
      disabled: z.boolean().optional(),
      limits: z.object({ unlimited: z.boolean(), fiveHourMicros: micros, weeklyMicros: micros }).optional(),
    }),
  );
  const me = c.get("user");
  if (c.req.param("id") === me.id && (input.disabled || input.role === "user")) throw new HttpError(400, "You can't disable or demote yourself");
  const row = await users.update(c.req.param("id"), input, me.id);
  if (input.displayName !== undefined) void envs.syncGit().catch(() => undefined);
  return c.json(publicUser(row, directory.envsOf(row.id)));
});
/** Sets a new temporary password (shown once) and signs the user out everywhere. */
api.post("/users/:id/password", async (c) => {
  const row = await users.get(c.req.param("id"));
  const temporary = temporaryPassword();
  await users.setPassword(row.id, temporary, { temporary: true, actor: c.get("user").id });
  return c.json({ user: publicUser(await users.get(row.id), directory.envsOf(row.id)), temporaryPassword: temporary } satisfies CreatedUser);
});
api.delete("/users/:id", async (c) => {
  if (c.req.param("id") === c.get("user").id) throw new HttpError(400, "You can't delete yourself");
  await adminOps.removeUser(c.req.param("id"), c.get("user").id);
  return c.json({ ok: true });
});

// --- system ----------------------------------------------------------------
api.get("/status", async (c) => {
  if (c.get("user").role !== "admin") return c.json({ docker: await docker.ping().then(() => true).catch(() => false) });
  const [dockerOk, proxyHealth, image] = await Promise.all([
    docker.ping().then(() => true).catch(() => false),
    proxy.health().catch(() => ({ ok: false })),
    imageExists(settings.raw.image).catch(() => false),
  ]);
  return c.json({
    docker: dockerOk,
    proxy: proxyHealth.ok,
    proxyConfigured: config.proxyManagementKey !== "",
    image: { name: settings.raw.image, built: image },
    tsAuthKeySet: settings.raw.tsAuthKey !== "",
  });
});

api.get("/image", async (c) => c.json(await imageInfo(settings.raw.image)));

// --- environments ----------------------------------------------------------
api.get("/envs", async (c) => {
  const user = c.get("user");
  return c.json((await envs.list()).filter((e) => canSeeEnv(user, e.name)));
});
api.post("/envs", async (c) => {
  const input = await body(
    c,
    z.object({
      name: z.string(),
      ownerId: z.string().uuid().optional(),
      tsAuthKey: z.string().optional(),
      features: z.object({ ptero: z.boolean().optional(), sandbox: z.boolean().optional() }).optional(),
      /** A worker for the review bot and code maps: no owner. */
      worker: z.boolean().optional(),
    }),
  );
  return c.json(await adminOps.createEnv(input, c.get("user").id), 201);
});
/** Gives an environment to a user (null: unassigned, admins only). */
api.put("/envs/:name/owner", async (c) => {
  const name = c.req.param("name");
  const { userId } = await body(c, z.object({ userId: z.string().uuid().nullable() }));
  return c.json(await envs.setOwner(name, userId, c.get("user").id));
});
/** Per-environment opt-ins: { ptero: true } for the Pterodactyl tools, { sandbox: true } for cloud sandboxes (when access is "selected"). */
api.put("/envs/:name/features", async (c) => {
  const input = await body(c, z.object({ ptero: z.boolean().optional(), sandbox: z.boolean().optional() }));
  return c.json(await envs.setFeatures(c.req.param("name"), input));
});
/** One environment's own Pterodactyl access; null goes back to the admin's server list as is. */
api.put("/envs/:name/ptero-access", async (c) => {
  const input = await body(
    c,
    z.object({
      access: z
        .object({
          base: z.enum(["inherit", "read-only", "hidden"]),
          servers: z.record(z.string().regex(/^[0-9a-f]{8}$/, "Server ids are 8 hex characters"), z.enum(["hidden", "read-only", "full"])),
        })
        .nullable(),
    }),
  );
  if (input.access && Object.keys(input.access.servers).length > MAX_PTERO_SERVERS) throw new HttpError(400, `At most ${MAX_PTERO_SERVERS} servers`);
  return c.json(await envs.setPteroAccess(c.req.param("name"), input.access ?? undefined));
});
// --- Environment resources (limits, live usage, idle stop) -----------------
const resourceMonitor = new ResourceMonitor({
  running: async () => {
    const list = (await listEnvContainers()).filter((c) => c.State === "running" && c.Labels[LABEL_NAME]);
    return Promise.all(
      list.map(async (c) => {
        const inspect = await docker.getContainer(c.Id).inspect().catch(() => undefined);
        return { env: c.Labels[LABEL_NAME]!, id: c.Id, startedAt: inspect ? Date.parse(inspect.State.StartedAt) || 0 : 0 };
      }),
    );
  },
  stats: (id) => docker.getContainer(id).stats({ stream: false }) as Promise<never>,
  lastModelUse: async () => {
    if (dbState().state !== "ready") return new Map();
    const rows = await db().query<{ env_name: string; ts: number }>(
      "SELECT env_name, max(ts) AS ts FROM usage_charges WHERE ts > $1 GROUP BY env_name",
      [Date.now() - 30 * 24 * 3600_000],
    );
    return new Map(rows.map((r) => [r.env_name, Number(r.ts)]));
  },
  settings: () => settings.raw.resources,
  // Environments the dashboard's own automation runs in stay up; so do workers (the pool only picks running ones).
  exempt: (env) =>
    !!settings.env(env)?.keepAwake ||
    settings.env(env)?.role === "worker" ||
    settings.raw.codemaps.mapperEnv === env ||
    (settings.raw.reviewBot.enabled && settings.raw.reviewBot.env === env),
  stop: (env, since) => envs.stopIdle(env, since),
  volumeSizes: async () => {
    const df = (await docker.df()) as { Volumes?: { Name: string; UsageData?: { Size?: number } }[] };
    const out = new Map<string, number>();
    for (const v of df.Volumes ?? []) {
      const m = /^t3env-(.+)-home$/.exec(v.Name);
      if (m?.[1] && typeof v.UsageData?.Size === "number" && v.UsageData.Size >= 0) out.set(m[1], v.UsageData.Size);
    }
    return out;
  },
  log: (msg) => console.log(msg),
});
onEnvActivity((env) => resourceMonitor.touch(env));

async function resourceUsage(visible: (env: string) => boolean): Promise<ResourceUsage> {
  const list = await listEnvContainers();
  const names = list.map((c) => c.Labels[LABEL_NAME]).filter((n): n is string => !!n && visible(n));
  return {
    host: hostUsage(),
    idleStopHours: settings.raw.resources.idleStopHours,
    envs: names.sort().map((name) => {
      const c = list.find((x) => x.Labels[LABEL_NAME] === name);
      const sample = resourceMonitor.sample(name);
      const running = c?.State === "running";
      return {
        name,
        running,
        ...(running && sample ? { cpuPercent: sample.cpuPercent, memoryBytes: sample.memoryBytes, memoryLimitBytes: sample.memoryLimitBytes, pids: sample.pids, sampledAt: sample.at } : {}),
        homeVolumeBytes: resourceMonitor.volumeSize(name),
        lastActiveAt: resourceMonitor.lastActive(name),
        idleStoppedAt: settings.env(name)?.idleStoppedAt,
      };
    }),
  };
}

const limitsSchema = z.object({
  memoryGb: z.number().min(RESOURCE_LIMITS.memoryGb.min).max(RESOURCE_LIMITS.memoryGb.max),
  cpus: z.number().min(RESOURCE_LIMITS.cpus.min).max(RESOURCE_LIMITS.cpus.max),
  pids: z.number().int().min(RESOURCE_LIMITS.pids.min).max(RESOURCE_LIMITS.pids.max),
});
api.get("/resources", async (c) => c.json({ settings: settings.raw.resources, usage: await resourceUsage(() => true) }));
/** Live usage of the environments the caller can see (host figures are for admins only). */
api.get("/resources/usage", async (c) => {
  const user = c.get("user");
  const usage = await resourceUsage((env) => canSeeEnv(user, env));
  if (user.role !== "admin") usage.host = { cpus: 0, load: [0, 0, 0], memTotalBytes: 0, memAvailableBytes: 0 };
  return c.json(usage);
});
api.put("/resources", async (c) => {
  const input = await body(c, z.object({ defaults: limitsSchema.partial().optional(), idleStopHours: z.number().min(0).max(RESOURCE_LIMITS.idleStopHours.max).optional() }));
  const cur = settings.raw.resources;
  const next: ResourceSettings = { defaults: { ...cur.defaults, ...input.defaults }, idleStopHours: input.idleStopHours ?? cur.idleStopHours };
  checkOrThrow(validateResources(next));
  settings.update({ resources: next });
  let apply: Awaited<ReturnType<typeof envs.applyResources>> | { error: string };
  try {
    apply = await envs.applyResources();
  } catch (e) {
    apply = { error: `Saved, but containers weren't updated: ${(e as Error).message}` };
  }
  return c.json({ settings: settings.public(), apply });
});
/** One environment's own limits (null: the defaults) and whether the idle stop may stop it. */
api.put("/envs/:name/resources", async (c) => {
  const input = await body(c, z.object({ override: limitsSchema.partial().nullable().optional(), keepAwake: z.boolean().optional() }));
  if (input.override) checkOrThrow(validateLimits(input.override, "This environment's limits"));
  return c.json(await envs.setResources(envParam(c), input));
});

api.get("/envs/:name", async (c) => c.json(await envs.get(envParam(c))));
api.post("/envs/:name/:action{start|stop|restart}", async (c) => {
  await adminOps.envAction(envParam(c), c.req.param("action") as "start" | "stop" | "restart");
  return c.json({ ok: true });
});
api.post("/envs/:name/update", async (c) => c.json(await envs.update(envParam(c))));
api.delete("/envs/:name", async (c) => {
  await adminOps.removeEnv(c.req.param("name"), c.req.query("purge") === "1");
  return c.json({ ok: true });
});
api.get("/envs/:name/logs", async (c) => {
  // Docker reads a negative or fractional tail as "everything".
  const tail = Math.max(1, Math.min(Math.floor(Number(c.req.query("tail") ?? 300)) || 300, 5000));
  return c.text(await envs.logs(envParam(c), tail));
});
api.post("/envs/:name/pair", async (c) => {
  const opts = await body(c, z.object({ label: z.string().max(60).optional(), ttl: z.string().optional() }));
  return c.json(await envs.pair(envParam(c), opts));
});
api.get("/envs/:name/sessions", async (c) => c.json(await envs.sessions(envParam(c))));
api.delete("/envs/:name/sessions/:id", async (c) => {
  await envs.revokeSession(envParam(c), c.req.param("id"));
  return c.json({ ok: true });
});

// --- accounts (model proxy) ------------------------------------------------
api.get("/accounts", async (c) => c.json(await proxy.accounts()));
api.get("/accounts/limits", async (c) => c.json(await proxy.limits({ id: c.req.query("id") || undefined })));
api.post("/accounts/limits/refresh", async (c) => {
  const { id } = await body(c, z.object({ id: z.string().optional() }));
  return c.json(await proxy.limits({ refresh: true, id }));
});
api.post("/accounts/:name/disabled", async (c) => {
  const { disabled } = await body(c, z.object({ disabled: z.boolean() }));
  await proxy.setAccountDisabled(c.req.param("name"), disabled);
  return c.json({ ok: true });
});
api.post("/accounts/:name/refresh", async (c) => {
  await proxy.refreshAccount(c.req.param("name"));
  return c.json({ ok: true });
});
api.post("/accounts/:name/verify", async (c) => c.json((await proxy.verifyAccount(c.req.param("name"))) ?? {}));
api.delete("/accounts/:name", async (c) => {
  await proxy.deleteAccount(c.req.param("name"));
  return c.json({ ok: true });
});
api.post("/accounts/cooldowns/reset", async (c) => c.json(await proxy.resetAllCooldowns()));
api.post("/accounts/:name/cooldown/reset", async (c) => {
  await adminOps.resetAccountCooldown(c.req.param("name"));
  return c.json({ ok: true });
});
api.post("/accounts/:name/reset-credit", async (c) => {
  const account = await adminOps.accountByName(c.req.param("name"));
  return c.json(await proxy.consumeResetCredit(account.id));
});
api.get("/routing", async (c) => c.json(await proxy.routing()));
api.put("/routing", async (c) => {
  const { strategy } = await body(c, z.object({ strategy: z.enum(["round-robin", "fill-first", "weighted-round-robin"]) }));
  await proxy.setRoutingStrategy(strategy);
  return c.json({ ok: true });
});
api.post("/signin", async (c) => {
  const { provider, mode } = await body(
    c,
    z.object({ provider: z.enum(["claude", "codex", "antigravity"]), mode: z.enum(["redirect", "device"]).optional() }),
  );
  return c.json(await startSignIn(provider, mode));
});
api.get("/signin/:mode{redirect|device}/:state", async (c) =>
  c.json(await signInStatus(c.req.param("mode") as "redirect" | "device", c.req.param("state"))),
);
api.post("/signin/redirect/:state/callback", async (c) => {
  const { pasted } = await body(c, z.object({ pasted: z.string().max(8000) }));
  await submitCallback(c.req.param("state"), pasted);
  return c.json({ ok: true });
});
api.delete("/signin/:mode{redirect|device}/:state", async (c) => {
  await cancelSignIn(c.req.param("mode") as "redirect" | "device", c.req.param("state"));
  return c.json({ ok: true });
});

// --- usage -----------------------------------------------------------------
function usageQuery(c: Context): UsageQuery {
  return usageQueryFrom(c.req.query());
}
function usageQueryFrom(q: Record<string, string>): UsageQuery {
  const filters: UsageQuery["filters"] = {};
  for (const d of DIMS) if (q[d]) filters[d] = q[d];
  const group = q.group as UsageDim | "none" | undefined;
  if (group && group !== "none" && !DIMS.includes(group)) throw new HttpError(400, "Unknown group");
  return { from: q.from, to: q.to, step: q.step || undefined, tz: q.tz, group, limit: Number(q.limit) || undefined, filters };
}
api.get("/usage/summary", async (c) => c.json(await summary(usageQuery(c))));
api.get("/usage/timeseries", async (c) => c.json(await timeseries(usageQuery(c))));
api.get("/usage/windows", async (c) => {
  const dim = (c.req.query("dim") ?? "account") as UsageDim;
  if (!DIMS.includes(dim)) throw new HttpError(400, "Unknown dimension");
  return c.json(await windows(dim));
});
api.get("/usage/events", async (c) => c.json(await events(c.req.query())));
api.get("/usage/live", async (c) => c.json(await proxy.usage("live", {})));
api.get("/usage/export.csv", async (c) => {
  const res = await proxy.usageCsv(c.req.query());
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="t3-usage.csv"' },
  });
});

// --- settings --------------------------------------------------------------
api.route("/settings", createAdminLocksApi());
api.get("/settings", (c) => c.json({ ...settings.public(), defaultPricing: DEFAULT_PRICING }));
const priceRule = z.object({
  match: z.string().min(1).max(120),
  input: z.number().min(0),
  output: z.number().min(0),
  cacheRead: z.number().min(0),
  cacheWrite: z.number().min(0),
  note: z.string().max(200).optional(),
});
api.put("/settings", async (c) => {
  const patch = await body(
    c,
    z.object({
      tsAuthKey: z.string().optional(),
      hostnamePrefix: z.string().regex(/^[a-z0-9-]{0,20}$/).optional(),
      image: z.string().min(1).max(200).optional(),
      pricing: z.array(priceRule).max(300).optional(),
    }),
  );
  settings.update(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
  return c.json(settings.public());
});

// --- git (credentials + commit author pushed into every environment) --------
async function syncGit(): Promise<GitSyncResult> {
  try {
    return await envs.syncGit();
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
    return { synced: 0, failed: [], checks: [], unchecked: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
  }
}
const gitReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncGit() });
function checkOrThrow(err: string | null): void {
  if (err) throw new HttpError(400, err);
}

api.post("/git/credentials", async (c) => {
  const input = await body(
    c,
    z.object({ host: z.string(), token: z.string(), username: z.string().optional(), allowHttp: z.boolean().optional() }),
  );
  const parsed = normalizeGitHost(input.host);
  if ("error" in parsed) throw new HttpError(400, parsed.error);
  const token = input.token.trim();
  const username = input.username?.trim() ?? "";
  checkOrThrow(validateGitToken(token));
  checkOrThrow(validateGitUsername(username));
  if (settings.raw.gitCredentials.some((g) => g.host === parsed.host)) {
    throw new HttpError(409, `${parsed.host} already has a token. Change it instead.`);
  }
  settings.update({
    gitCredentials: [
      ...settings.raw.gitCredentials,
      {
        host: parsed.host,
        token,
        username: username || undefined,
        // An http:// address means the server only speaks plain HTTP.
        allowHttp: input.allowHttp ?? parsed.scheme === "http",
        updatedAt: Date.now(),
      },
    ],
  });
  return gitReply(c);
});
api.put("/git/credentials/:host", async (c) => {
  const host = c.req.param("host").toLowerCase();
  // username: omitted keeps the current one, "" goes back to the default for the host.
  // token: omitted keeps the current one (to change only the username or HTTP setting).
  const input = await body(
    c,
    z.object({ token: z.string().optional(), username: z.string().optional(), allowHttp: z.boolean().optional() }),
  );
  const existing = settings.raw.gitCredentials.find((g) => g.host === host);
  if (!existing) throw new HttpError(404, `No token is set for ${host}`);
  const token = input.token?.trim() || existing.token;
  checkOrThrow(validateGitToken(token));
  const username = input.username === undefined ? existing.username : input.username.trim() || undefined;
  checkOrThrow(validateGitUsername(username ?? ""));
  settings.update({
    gitCredentials: settings.raw.gitCredentials.map((g) =>
      g.host === host ? { host, token, username, allowHttp: input.allowHttp ?? g.allowHttp, updatedAt: Date.now() } : g,
    ),
  });
  return gitReply(c);
});
api.delete("/git/credentials/:host", async (c) => {
  const host = c.req.param("host").toLowerCase();
  if (!settings.raw.gitCredentials.some((g) => g.host === host)) throw new HttpError(404, `No token is set for ${host}`);
  settings.update({ gitCredentials: settings.raw.gitCredentials.filter((g) => g.host !== host) });
  return gitReply(c);
});
const authorTemplate = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "No line breaks");
api.put("/git/author", async (c) => {
  const input = await body(
    c,
    z.object({ enabled: z.boolean(), name: authorTemplate, email: authorTemplate.refine((v) => !/[<>\s]/.test(v), "No spaces or angle brackets") }),
  );
  settings.update({ gitAuthor: input });
  return gitReply(c);
});
api.post("/git/sync", gitReply);

// --- Gitea CLI (gt logged in to these servers in every environment) ---------
async function syncGitea(): Promise<GiteaSyncResult> {
  try {
    return await envs.syncGitea();
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
    return { synced: 0, failed: [], checks: [], skipped: [], warnings: [], unchecked: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
  }
}
const giteaReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncGitea() });
/** At most one default; with servers saved, there is always one. */
function withOneDefault(servers: GiteaServer[], preferred?: string): GiteaServer[] {
  const def = preferred ?? servers.find((s) => s.isDefault)?.url ?? servers[0]?.url;
  return servers.map((s) => ({ ...s, isDefault: s.url === def }));
}
function findGitea(url: string): GiteaServer {
  const parsed = normalizeGiteaUrl(url);
  const key = "url" in parsed ? parsed.url : url;
  const existing = settings.raw.giteaServers.find((g) => g.url === key);
  if (!existing) throw new HttpError(404, `No Gitea server ${url} is set up`);
  return existing;
}

api.post("/gitea/servers", async (c) => {
  const input = await body(c, z.object({ url: z.string(), token: z.string(), isDefault: z.boolean().optional() }));
  const parsed = normalizeGiteaUrl(input.url);
  if ("error" in parsed) throw new HttpError(400, parsed.error);
  const token = input.token.trim();
  checkOrThrow(validateGiteaToken(token));
  if (settings.raw.giteaServers.some((g) => g.url === parsed.url)) {
    throw new HttpError(409, `${parsed.url} is already set up. Change its token instead.`);
  }
  const servers = [...settings.raw.giteaServers, { url: parsed.url, token, updatedAt: Date.now() }];
  settings.update({ giteaServers: withOneDefault(servers, input.isDefault ? parsed.url : undefined) });
  return giteaReply(c);
});
// The URL travels in the body: it contains slashes.
api.put("/gitea/servers", async (c) => {
  // token: omitted keeps the current one (to only change the default).
  const input = await body(c, z.object({ url: z.string(), token: z.string().optional(), isDefault: z.boolean().optional() }));
  const existing = findGitea(input.url);
  const token = input.token?.trim() || existing.token;
  checkOrThrow(validateGiteaToken(token));
  const servers = settings.raw.giteaServers.map((g) => (g.url === existing.url ? { ...g, token, updatedAt: Date.now() } : g));
  const others = servers.filter((g) => g.url !== existing.url);
  // Turning the default off hands it to another server, if there is one.
  const preferred = input.isDefault === true ? existing.url : input.isDefault === false && existing.isDefault ? others[0]?.url : undefined;
  settings.update({ giteaServers: withOneDefault(servers, preferred) });
  return giteaReply(c);
});
api.delete("/gitea/servers", async (c) => {
  const existing = findGitea(c.req.query("url") ?? "");
  settings.update({ giteaServers: withOneDefault(settings.raw.giteaServers.filter((g) => g.url !== existing.url)) });
  return giteaReply(c);
});
api.post("/gitea/sync", giteaReply);

// --- global agent instructions (CLAUDE.md / AGENTS.md in every environment) --
async function syncAgents(): Promise<AgentSyncResult> {
  try {
    return await envs.syncAgents();
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
    return { synced: 0, applied: [], unchecked: [], outdated: [], failed: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
  }
}
const agentsReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncAgents() });
api.put("/agents/instructions", async (c) => {
  const input = await body(c, z.object({ instructions: z.string().max(MAX_AGENT_INSTRUCTIONS) }));
  checkOrThrow(validateInstructions(input.instructions));
  settings.update({ agentInstructions: input.instructions.replace(/\r\n?/g, "\n") });
  return agentsReply(c);
});
api.post("/agents/sync", agentsReply);

// --- global skills (~/.claude/skills and ~/.codex/skills in every environment) -
async function syncSkills(): Promise<AgentSyncResult> {
  try {
    return await envs.syncSkills();
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
    return { synced: 0, applied: [], unchecked: [], outdated: [], failed: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
  }
}
// Skills from a Git repository (Skills → Sync from Git).
skillStore.gitManaged = () => (settings.raw.skillsGit.url ? settings.raw.skillsGit.managed : []);
const skillsGit = new SkillsGitSync({
  load: () => settings.raw.skillsGit,
  save: (patch) => settings.update({ skillsGit: { ...settings.raw.skillsGit, ...patch } }),
  shell: envShell,
  resolveEnv: (choice) => resolveEnv(choice, "skills", "skills from Git", { workers: workerList, load: async () => new Map() }),
  store: skillStore,
  push: () => syncSkills(),
  log: (msg) => console.log(msg),
});
const skillsState = () => {
  const skills = skillStore.list();
  const g = settings.raw.skillsGit;
  return {
    skills,
    usage: skillStore.usage(skills),
    git: { enabled: g.enabled, url: g.url, branch: g.branch, path: g.path, env: g.env, managed: g.managed, lastSha: g.lastSha, lastSyncAt: g.lastSyncAt, lastError: g.lastError, webhookSecret: g.webhookSecret },
  };
};
/** After a change: the new state, and where it went. */
const skillsReply = async (c: Context, extra: Record<string, unknown> = {}) => c.json({ ...skillsState(), ...extra, sync: await syncSkills() });
const skillPathQuery = (c: Context) => c.req.query("path") ?? "";
/** Text as UTF-8, binary as base64. */
const fileContent = z.object({ content: z.string(), encoding: z.enum(["utf8", "base64"]).default("utf8") });
const decode = (f: { content: string; encoding: "utf8" | "base64" }) => Buffer.from(f.content, f.encoding);
const attachment = (name: string) => `attachment; filename="${name.replace(/[^\w.-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;

api.get("/skills", (c) => c.json(skillsState()));
api.post("/skills", async (c) => {
  const input = await body(c, z.object({ name: z.string().max(100), description: z.string().max(SKILL_LIMITS.maxDescriptionLength * 2).default("") }));
  skillStore.create(input.name.trim(), input.description);
  return skillsReply(c);
});
api.post("/skills/sync", (c) => skillsReply(c));
api.put("/skills/git", async (c) => {
  const input = await body(
    c,
    z.object({ enabled: z.boolean().optional(), url: z.string().trim().max(500).optional(), branch: z.string().trim().max(200).optional(), path: z.string().trim().max(200).optional(), env: z.string().trim().max(63).optional() }),
  );
  const cur = settings.raw.skillsGit;
  const next = { ...cur, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
  next.path = next.path.replace(/^\/+|\/+$/g, "");
  checkOrThrow(validateSkillsGit(next));
  if (next.env && next.env !== cur.env && !isPool(next.env) && !(await envs.list()).some((e) => e.name === next.env)) throw new HttpError(400, `No environment named ${next.env}`);
  // A different repository or folder: what the old one synced is no longer Git's to delete.
  const moved = next.url !== cur.url || next.path !== cur.path;
  settings.update({ skillsGit: { ...next, ...(moved ? { managed: [], lastSha: undefined, lastError: undefined } : {}) } });
  if (next.enabled) void skillsGit.sync(true).catch(() => undefined);
  return c.json(skillsState());
});
/** Syncs now, even when the branch hasn't moved. */
api.post("/skills/git/sync", async (c) => {
  const s = settings.raw.skillsGit;
  if (!s.url || !s.env) throw new HttpError(409, "Set up the repository and environment first");
  let result: Awaited<ReturnType<typeof skillsGit.sync>> | undefined;
  try {
    result = await skillsGit.sync(true);
  } catch (e) {
    throw new HttpError(502, `Sync failed: ${(e as Error).message}`);
  }
  return c.json({ ...skillsState(), result });
});
api.post("/skills/git/webhook-secret", (c) => {
  settings.update({ skillsGit: { ...settings.raw.skillsGit, webhookSecret: newWebhookSecret() } });
  return c.json(skillsState());
});
api.post(
  "/skills/import",
  // Base64 grows the upload by a third.
  bodyLimit({ maxSize: Math.ceil(SKILL_LIMITS.maxTotalBytes * 1.4) + 64 * 1024, onError: (c) => c.json({ error: "That upload is too large" }, 413) }),
  async (c) => {
    const input = await body(
      c,
      z.object({
        files: z.array(z.object({ path: z.string().max(1000), data: z.string() })).min(1).max(SKILL_LIMITS.maxFilesPerSkill * 10),
        into: z.object({ skill: z.string(), dir: z.string().optional() }).optional(),
        replace: z.boolean().default(false),
        fallbackName: z.string().max(200).optional(),
      }),
    );
    const result = skillStore.import(
      input.files.map((f) => ({ path: f.path, data: Buffer.from(f.data, "base64") })),
      { into: input.into, replace: input.replace, fallbackName: input.fallbackName },
    );
    return skillsReply(c, { imported: result });
  },
);
api.get("/skills/:name/file", (c) => c.json(skillStore.read(c.req.param("name"), skillPathQuery(c))));
api.get("/skills/:name/raw", (c) => {
  const { path: p, data } = skillStore.raw(c.req.param("name"), skillPathQuery(c));
  return c.body(new Uint8Array(data), 200, { "Content-Type": "application/octet-stream", "Content-Disposition": attachment(p.split("/").pop() ?? p) });
});
api.get("/skills/:name/zip", (c) => {
  const name = c.req.param("name");
  return c.body(new Uint8Array(skillStore.zip(name)), 200, { "Content-Type": "application/zip", "Content-Disposition": attachment(`${name}.zip`) });
});
api.put(
  "/skills/:name/file",
  bodyLimit({ maxSize: Math.ceil(SKILL_LIMITS.maxFileBytes * 1.4) + 64 * 1024, onError: (c) => c.json({ error: "That file is too large" }, 413) }),
  async (c) => {
    const input = await body(c, fileContent.extend({ path: z.string().max(1000), create: z.boolean().default(false) }));
    const p = skillStore.writeFile(c.req.param("name"), input.path, decode(input), { create: input.create });
    return skillsReply(c, { path: p });
  },
);
api.delete("/skills/:name/file", async (c) => {
  skillStore.deleteFile(c.req.param("name"), skillPathQuery(c));
  return skillsReply(c);
});
api.post("/skills/:name/move", async (c) => {
  const input = await body(c, z.object({ from: z.string().max(1000), to: z.string().max(1000) }));
  const p = skillStore.move(c.req.param("name"), input.from, input.to);
  return skillsReply(c, { path: p });
});
api.post("/skills/:name/rename", async (c) => {
  const input = await body(c, z.object({ to: z.string().max(100) }));
  skillStore.rename(c.req.param("name"), input.to.trim());
  return skillsReply(c);
});
api.delete("/skills/:name", async (c) => {
  skillStore.deleteSkill(c.req.param("name"));
  return skillsReply(c);
});

// --- Cloud sandboxes (MCP server registered in every environment) ----------
async function syncSandbox(): Promise<SandboxSyncResult> {
  try {
    return await envs.syncSandbox();
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
    return { synced: 0, applied: [], unchecked: [], outdated: [], failed: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
  }
}
const sandboxReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncSandbox() });
const limit = (k: keyof typeof SANDBOX_LIMITS) => z.number().int().min(SANDBOX_LIMITS[k].min).max(SANDBOX_LIMITS[k].max);
api.put("/sandbox", async (c) => {
  const input = await body(
    c,
    z.object({
      enabled: z.boolean().optional(),
      access: z.enum(SANDBOX_ACCESS).optional(),
      /** Empty or missing: keep the saved key. */
      apiKey: z.string().max(500).optional(),
      apiUrl: z.string().max(300).optional(),
      maxSandboxes: limit("maxSandboxes").optional(),
      autoStopMinutes: limit("autoStopMinutes").optional(),
      maxCommandTimeoutSec: limit("maxCommandTimeoutSec").optional(),
      defaultSize: z.enum(SANDBOX_SIZES).optional(),
      maxSize: z.enum(SANDBOX_SIZES).optional(),
      defaultSnapshot: z.string().max(200).optional(),
      providerEnvironment: z.string().max(200).optional(),
    }),
  );
  const cur = settings.raw.sandbox;
  const next: SandboxSettings = {
    enabled: input.enabled ?? cur.enabled,
    access: input.access ?? cur.access,
    apiKey: input.apiKey?.trim() || cur.apiKey,
    apiUrl: input.apiUrl === undefined ? cur.apiUrl : normalizeApiUrl(input.apiUrl),
    maxSandboxes: input.maxSandboxes ?? cur.maxSandboxes,
    autoStopMinutes: input.autoStopMinutes ?? cur.autoStopMinutes,
    maxCommandTimeoutSec: input.maxCommandTimeoutSec ?? cur.maxCommandTimeoutSec,
    defaultSize: input.defaultSize ?? cur.defaultSize,
    maxSize: input.maxSize ?? cur.maxSize,
    defaultSnapshot: input.defaultSnapshot === undefined ? cur.defaultSnapshot : input.defaultSnapshot.trim(),
    providerEnvironment: input.providerEnvironment === undefined ? cur.providerEnvironment : input.providerEnvironment.trim(),
    updatedAt: Date.now(),
  };
  checkOrThrow(validateSandbox(next));
  // The key lives in the MCP hub, which serves the sandboxes.
  if (next.enabled && !mcpHub.configured) throw new HttpError(400, HUB_NOT_SET_UP);
  settings.update({ sandbox: next });
  return sandboxReply(c);
});
/** Removes the key, which also turns cloud sandboxes off. */
api.delete("/sandbox/key", async (c) => {
  settings.update({ sandbox: { ...settings.raw.sandbox, apiKey: "", enabled: false, updatedAt: Date.now() } });
  return sandboxReply(c);
});
api.post("/sandbox/sync", sandboxReply);
/**
 * Checks a key against the provider: a key typed in (not saved yet) at the
 * URL typed in, or the saved key at the saved URL. The saved key is never
 * sent to a URL that hasn't been saved with it.
 */
api.post("/sandbox/test", async (c) => {
  const input = await body(c, z.object({ apiKey: z.string().max(500).optional(), apiUrl: z.string().max(300).optional() }));
  const cur = settings.raw.sandbox;
  const typed = input.apiKey?.trim();
  const target = typed
    ? { apiKey: typed, apiUrl: input.apiUrl === undefined ? cur.apiUrl : normalizeApiUrl(input.apiUrl) }
    : { apiKey: cur.apiKey, apiUrl: cur.apiUrl };
  checkOrThrow(validateSandbox({ ...cur, ...target, enabled: false }));
  return c.json(await testSandboxKey(target));
});

/** Every sandbox T3 Manager created, in every environment (from the MCP hub). */
api.get("/sandbox/live", async (c) => {
  if (!sandboxActive(settings.raw.sandbox)) return c.json({ sandboxes: [] as LiveSandbox[] });
  return c.json(await mcpHub.route<{ sandboxes: LiveSandbox[] }>("sandbox", "sandboxes"));
});
/** The kill switch: stops and deletes one sandbox, whoever created it. */
api.post("/sandbox/live/:id/terminate", async (c) => {
  const id = c.req.param("id");
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new HttpError(400, "invalid sandbox id");
  return c.json(await mcpHub.route<{ terminated: string }>("sandbox", "terminate", { id }));
});

// --- Agent activity (the MCP hub's audit log, copied into audit_log) -------
api.get("/agent-activity", async (c) => {
  const q = c.req.query();
  const before = q.before ? Number(q.before) : undefined;
  const limit = q.limit ? Number(q.limit) : undefined;
  const rows = await agentActivity(db(), {
    env: q.env && /^[a-z0-9][a-z0-9-]{0,62}$/.test(q.env) ? q.env : undefined,
    module: q.module && /^[a-z][a-z0-9-]{0,31}$/.test(q.module) ? q.module : undefined,
    outcome: q.outcome === "ok" || q.outcome === "error" ? q.outcome : undefined,
    before: before && Number.isFinite(before) ? before : undefined,
    limit: limit && Number.isFinite(limit) ? limit : undefined,
  });
  const names = new Map(directory.users().map((u) => [u.id, u.username]));
  return c.json({ rows: rows.map((r) => ({ ...r, actorName: r.actor ? names.get(r.actor) : undefined })) });
});

// --- Pterodactyl (MCP hub module, opted in per environment) ---------------
async function syncHub(): Promise<McpHubSyncResult> {
  try {
    return await envs.syncHub();
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
    return { synced: 0, applied: [], unchecked: [], outdated: [], failed: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
  }
}
const pteroReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncHub() });
const pteroServer = z.object({
  id: z.string().regex(/^[0-9a-f]{8}$/, "Server ids are 8 hex characters"),
  uuid: z.string().max(64).optional(),
  name: z.string().min(1).max(200),
  mode: z.enum(PTERO_MODES),
  readyPattern: z.string().max(200).optional(),
});
api.put("/ptero", async (c) => {
  const input = await body(
    c,
    z.object({
      enabled: z.boolean().optional(),
      /** Empty or missing: keep the saved key. */
      apiKey: z.string().max(500).optional(),
      panelUrl: z.string().max(300).optional(),
      servers: z.array(pteroServer).max(MAX_PTERO_SERVERS).optional(),
    }),
  );
  const cur = settings.raw.ptero;
  const panelUrl = input.panelUrl === undefined ? cur.panelUrl : normalizePanelUrl(input.panelUrl);
  const typedKey = input.apiKey?.trim();
  // A key only works with the panel it came from: changing the URL needs the key again.
  if (!typedKey && cur.apiKey && panelUrl !== cur.panelUrl) throw new HttpError(400, "Enter the API key again when changing the panel URL");
  const next: PteroSettings = {
    enabled: input.enabled ?? cur.enabled,
    apiKey: typedKey || cur.apiKey,
    panelUrl,
    servers: (input.servers ?? cur.servers).map((s) => ({ ...s, name: s.name.trim(), readyPattern: s.readyPattern?.trim() || undefined })),
    updatedAt: Date.now(),
  };
  checkOrThrow(validatePtero(next));
  if (next.enabled && !mcpHub.configured) throw new HttpError(400, HUB_NOT_SET_UP);
  settings.update({ ptero: next });
  return pteroReply(c);
});
/** Removes the key, which also turns the Pterodactyl tools off. */
api.delete("/ptero/key", async (c) => {
  settings.update({ ptero: { ...settings.raw.ptero, apiKey: "", enabled: false, updatedAt: Date.now() } });
  return pteroReply(c);
});
api.post("/ptero/sync", pteroReply);
/** Settings to check: a typed key with the typed URL, or the saved key with the saved URL (never the saved key elsewhere). */
function pteroTarget(input: { apiKey?: string; panelUrl?: string }): PteroSettings {
  const cur = settings.raw.ptero;
  const typed = input.apiKey?.trim();
  const target: PteroSettings = typed
    ? { ...cur, apiKey: typed, panelUrl: input.panelUrl === undefined ? cur.panelUrl : normalizePanelUrl(input.panelUrl) }
    : { ...cur };
  if (!target.apiKey) throw new HttpError(400, "No API key saved");
  if (!target.panelUrl) throw new HttpError(400, "No panel URL saved");
  checkOrThrow(validatePtero({ ...target, enabled: false }));
  return target;
}
/** Checks the key, the allowlist's permissions and Wings reachability, from the hub's network. */
api.post("/ptero/test", async (c) => {
  const target = pteroTarget(await body(c, z.object({ apiKey: z.string().max(500).optional(), panelUrl: z.string().max(300).optional() })));
  if (!mcpHub.configured) return c.json({ ok: false, message: HUB_NOT_SET_UP, warnings: [] } satisfies PteroTestResult);
  try {
    const r = await mcpHub.test<PteroTestResult>("ptero", pteroHubConfig({ ...target, enabled: true }));
    const warn = pteroKeyWarning(target.apiKey);
    return c.json(warn ? { ...r, warnings: [warn, ...r.warnings] } : r);
  } catch (e) {
    return c.json({ ok: false, message: (e as Error).message, warnings: [] } satisfies PteroTestResult);
  }
});
/** Servers the saved (or typed) key can see, to build the allowlist. ?all=1: every server on the panel (admin keys). */
api.post("/ptero/servers", async (c) => {
  const input = await body(c, z.object({ apiKey: z.string().max(500).optional(), panelUrl: z.string().max(300).optional(), all: z.boolean().optional() }));
  const target = pteroTarget(input);
  const r = await mcpHub.route<{ servers: PanelServer[] }>("ptero", "servers", { all: input.all === true }, pteroHubConfig({ ...target, enabled: true }));
  return c.json(r);
});

// --- code maps (admin) -------------------------------------------------------------
async function codemapsReply(c: Context, sync?: McpHubSyncResult) {
  const pub = publicCodemaps(settings.raw.codemaps);
  let hubError: string | undefined;
  if (mcpHub.configured && pub.repos.length) {
    try {
      const list = await mcpHub.route<HubMapList>("codemap", "list");
      const byId = new Map(list.repos.map((r) => [r.id, r.meta]));
      for (const r of pub.repos) r.meta = byId.get(r.id) ?? null;
    } catch (e) {
      hubError = (e as Error).message;
    }
  }
  return c.json({ codemaps: pub, mcpHubConfigured: mcpHub.configured, hubError, sync } satisfies CodemapsReply);
}
function codemapRepo(id: string) {
  const r = settings.raw.codemaps.repos.find((x) => x.id === id);
  if (!r) throw new HttpError(404, "No such repository");
  return r;
}
function saveCodemaps(patch: Partial<CodemapSettings>): void {
  settings.update({ codemaps: { ...settings.raw.codemaps, ...patch, updatedAt: Date.now() } });
}
const intIn = ([lo, hi]: readonly [number, number]) => z.number().int().min(lo).max(hi);
api.get("/codemaps", (c) => codemapsReply(c));
api.put("/codemaps", async (c) => {
  const input = await body(
    c,
    z.object({
      enabled: z.boolean().optional(),
      mapperEnv: z.string().max(63).optional(),
      model: z.object({ provider: z.string().trim().min(1).max(100), model: z.string().trim().min(1).max(200), fastMode: z.boolean() }).optional(),
      pollMinutes: intIn(CODEMAP_LIMITS.pollMinutes).optional(),
      debounceSeconds: intIn(CODEMAP_LIMITS.debounceSeconds).optional(),
      runTimeoutMinutes: intIn(CODEMAP_LIMITS.runTimeoutMinutes).optional(),
    }),
  );
  const cur = settings.raw.codemaps;
  const mapperEnv = input.mapperEnv === undefined ? cur.mapperEnv : input.mapperEnv.trim();
  if (mapperEnv && mapperEnv !== cur.mapperEnv && !isPool(mapperEnv) && !(await envs.list()).some((e) => e.name === mapperEnv)) {
    throw new HttpError(400, `No environment named ${mapperEnv}`);
  }
  const enabled = input.enabled ?? cur.enabled;
  if (enabled && !mcpHub.configured) throw new HttpError(400, HUB_NOT_SET_UP);
  if (enabled && !mapperEnv) throw new HttpError(400, "Pick the environment mapping runs happen in first");
  saveCodemaps({
    enabled,
    mapperEnv,
    model: input.model ?? cur.model,
    pollMinutes: input.pollMinutes ?? cur.pollMinutes,
    debounceSeconds: input.debounceSeconds ?? cur.debounceSeconds,
    runTimeoutMinutes: input.runTimeoutMinutes ?? cur.runTimeoutMinutes,
    webhookSecret: cur.webhookSecret || newWebhookSecret(),
  });
  // Turning code maps on or off adds or removes the tools in every environment.
  const sync = enabled !== cur.enabled ? await syncHub() : undefined;
  if (enabled) codemapRunner.kick({ poll: true });
  return codemapsReply(c, sync);
});
api.post("/codemaps/webhook-secret", (c) => {
  saveCodemaps({ webhookSecret: newWebhookSecret() });
  return codemapsReply(c);
});
api.post("/codemaps/repos", async (c) => {
  const input = await body(c, z.object({ cloneUrl: z.string().max(500), title: z.string().max(200).optional(), defaultBranch: z.string().max(200).optional() }));
  const cur = settings.raw.codemaps;
  if (cur.repos.length >= MAX_CODEMAP_REPOS) throw new HttpError(400, `At most ${MAX_CODEMAP_REPOS} repositories can be tracked`);
  const checked = validateCloneUrl(input.cloneUrl);
  if ("error" in checked) throw new HttpError(400, checked.error);
  if (cur.repos.some((r) => r.remote === checked.remote)) throw new HttpError(409, "That repository is already tracked");
  const branch = input.defaultBranch?.trim() ?? "";
  if (branch && !BRANCH_NAME.test(branch)) throw new HttpError(400, "That isn't a valid branch name");
  const id = repoIdFor(checked.remote, new Set(cur.repos.map((r) => r.id)));
  // The hub refuses titles over 200 characters (and with them the whole state push).
  const title = (input.title?.trim() || checked.remote.split("/").slice(-1)[0] || id).slice(0, 200);
  saveCodemaps({
    repos: [
      ...cur.repos,
      // forceNext: the first map starts right after the first poll, without the debounce.
      { id, title, cloneUrl: checked.url, remote: checked.remote, ...(branch ? { defaultBranch: branch } : {}), failures: 0, runs: [], forceNext: true, addedAt: Date.now() },
    ],
    webhookSecret: cur.webhookSecret || newWebhookSecret(),
  });
  await envs.pushHubState().catch((e) => console.warn(`MCP hub not updated: ${(e as Error).message}`));
  codemapRunner.kick({ repo: id });
  return codemapsReply(c);
});
api.patch("/codemaps/repos/:id", async (c) => {
  const r = codemapRepo(c.req.param("id"));
  const input = await body(c, z.object({ title: z.string().trim().min(1).max(200).optional(), defaultBranch: z.string().max(200).optional() }));
  const branch = input.defaultBranch?.trim();
  if (branch && !BRANCH_NAME.test(branch)) throw new HttpError(400, "That isn't a valid branch name");
  saveCodemaps({
    repos: settings.raw.codemaps.repos.map((x) =>
      x.id !== r.id ? x : { ...x, ...(input.title ? { title: input.title } : {}), ...(branch !== undefined ? { defaultBranch: branch || undefined, branch: branch || undefined } : {}) },
    ),
  });
  await envs.pushHubState().catch(() => undefined);
  if (branch !== undefined) codemapRunner.kick({ repo: r.id });
  return codemapsReply(c);
});
api.delete("/codemaps/repos/:id", async (c) => {
  const r = codemapRepo(c.req.param("id"));
  await codemapRunner.cancel(r.id);
  // Delete the map while the hub still has a config naming the repo.
  if (mcpHub.configured) {
    await mcpHub.route("codemap", "delete", { repo: r.id }).catch((e) => console.warn(`Code map for ${r.id} not deleted from the hub: ${(e as Error).message}`));
  }
  saveCodemaps({ repos: settings.raw.codemaps.repos.filter((x) => x.id !== r.id) });
  await envs.pushHubState().catch(() => undefined);
  return codemapsReply(c);
});
api.post("/codemaps/repos/:id/map", async (c) => {
  const r = codemapRepo(c.req.param("id"));
  const input = await body(c, z.object({ rebuild: z.boolean().optional() }));
  if (!settings.raw.codemaps.enabled) throw new HttpError(409, "Turn code maps on first");
  if (r.run) throw new HttpError(409, "A mapping run is already going for this repository");
  codemapRunner.mapNow(r.id, input.rebuild === true);
  return codemapsReply(c);
});
api.post("/codemaps/repos/:id/cancel", async (c) => {
  await codemapRunner.cancel(codemapRepo(c.req.param("id")).id);
  return codemapsReply(c);
});
api.get("/codemaps/repos/:id/map", async (c) => {
  const r = codemapRepo(c.req.param("id"));
  const rev = c.req.query("revision");
  const revision = rev ? Number(rev) : undefined;
  if (revision !== undefined && !(Number.isInteger(revision) && revision > 0)) throw new HttpError(400, "Invalid revision");
  return c.json(await mcpHub.route<CodemapView>("codemap", "get", { repo: r.id, ...(revision ? { revision } : {}) }));
});
api.post("/codemaps/repos/:id/rollback", async (c) => {
  const r = codemapRepo(c.req.param("id"));
  const { revision } = await body(c, z.object({ revision: z.number().int().min(1) }));
  if (r.run) throw new HttpError(409, "Cancel the running map first");
  const res = await mcpHub.route<{ meta: { commit: string } }>("codemap", "rollback", { repo: r.id, revision });
  saveCodemaps({ repos: settings.raw.codemaps.repos.map((x) => (x.id === r.id ? { ...x, mappedSha: res.meta.commit } : x)) });
  await envs.pushHubState().catch(() => undefined);
  return codemapsReply(c);
});

// --- developer API keys -----------------------------------------------------------
const keyInput = z.object({
  name: z.string().max(200),
  envs: z.union([z.literal("*"), z.array(z.string()).max(200)]),
  scopes: z.array(z.string().max(40)).max(40),
});
const keyPatch = keyInput.partial();

// Management keys (admin).
api.get("/api-keys", (c) => c.json(apiKeys.list()));
api.post("/api-keys", async (c) => {
  const created = apiKeys.create(await body(c, keyInput), c.get("user").id);
  if (typeof created === "string") throw new HttpError(400, created);
  return c.json(created, 201);
});
// Everyone's user keys (admin): static paths before /api-keys/:id.
api.get("/api-keys/users", (c) =>
  c.json(
    userKeys.all().map((k) => {
      const u = directory.user(k.userId);
      return publicUserKey(k, u ? { id: u.id, username: u.username, displayName: u.displayName } : undefined);
    }),
  ),
);
api.delete("/api-keys/users/:id", async (c) => {
  const gone = await userKeys.revoke(c.req.param("id"), null);
  dropProxyKey(gone.proxyKey);
  return c.json({ ok: true });
});
api.patch("/api-keys/:id", async (c) => {
  const updated = apiKeys.update(c.req.param("id"), await body(c, keyPatch));
  if (typeof updated === "string") throw new HttpError(updated === "No such key" ? 404 : 400, updated);
  return c.json(updated);
});
api.delete("/api-keys/:id", (c) => {
  const gone = apiKeys.revoke(c.req.param("id"));
  if (!gone) throw new HttpError(404, "No such key");
  dropProxyKey(gone.proxyKey);
  return c.json({ ok: true });
});

// Your own keys (every user).
api.get("/me/api-keys", (c) => c.json(userKeys.of(c.get("user").id).map((k) => publicUserKey(k))));
api.post("/me/api-keys", async (c) => {
  const u = c.get("user");
  return c.json(await userKeys.create(u.id, await body(c, keyInput), directory.envsOf(u.id)), 201);
});
api.patch("/me/api-keys/:id", async (c) => {
  const u = c.get("user");
  return c.json(await userKeys.update(c.req.param("id"), u.id, await body(c, keyPatch), directory.envsOf(u.id)));
});
api.delete("/me/api-keys/:id", async (c) => {
  const gone = await userKeys.revoke(c.req.param("id"), c.get("user").id);
  dropProxyKey(gone.proxyKey);
  return c.json({ ok: true });
});

app.route("/api", api);

// --- web UI ----------------------------------------------------------------
if (existsSync(config.webDir)) {
  const indexHtml = readFileSync(path.join(config.webDir, "index.html"), "utf8");
  app.use("/assets/*", serveStatic({ root: path.relative(process.cwd(), config.webDir) }));
  app.use("/favicon.svg", serveStatic({ root: path.relative(process.cwd(), config.webDir) }));
  app.get("*", (c) => c.html(indexHtml));
}

export { app };

// Tests import the app without listening or connecting (they bring their own database).
if (!process.env.VITEST) start();

function start(): void {
  void connectDb(config.databaseUrl);
  onDbReady(() => {
    if (config.proxyManagementKey) meter.start();
    // User API keys: load now, then reload every minute (another dashboard may share the database),
    // with users and owners, which API keys are checked against.
    const loadKeys = () =>
      Promise.all([
        userKeys.reload().catch((e) => console.warn(`Could not load user API keys: ${(e as Error).message}`)),
        modelKeys.reload().catch((e) => console.warn(`Could not load users' model keys: ${(e as Error).message}`)),
      ]);
    void loadKeys();
    setInterval(() => {
      void loadKeys();
      void userKeys.prune().catch(() => undefined);
      void directory.refresh().catch(() => undefined);
    }, 60_000).unref();
    startDesktopSessionSweeper(desktopDeps);
    resourceMonitor.start();
    startIdentitySweep();
    // What agents did through the MCP hub (Pterodactyl, sandboxes): copied into audit_log.
    startHubAudit({
      db,
      fetch: (after, limit) => mcpHub.audit(after, limit),
      ownerOf: (env) => directory.ownerOf(env)?.id,
      configured: () => mcpHub.configured,
    });
    startGiteaSweep();
    reviewRunner.start();
    // Archive done cards of boards that ask for it, and keep transcripts of settled card threads.
    setInterval(() => void archiveSweep(boardExtraDeps, boards.store).catch(() => undefined), ARCHIVE_SWEEP_MS).unref();
    setInterval(() => void snapshotSettled(boardExtraDeps).catch(() => undefined), SNAPSHOT_SWEEP_MS).unref();
    skillsGit.start();
    setInterval(() => void workerCleanup(), GC_EVERY_MS).unref();
    directory
      .refresh()
      .then(() => {
        if (needsSetup()) {
          const how = setupKind() === "upgrade" ? "the current ADMIN_PASSWORD or this setup code" : "this setup code";
          console.log(`T3 Manager needs setting up. Open the dashboard and enter ${how}:\n\n    ${setupCodeForLog()}\n`);
        } else if (config.adminPassword) {
          console.warn("ADMIN_PASSWORD is set but no longer used (T3 Manager has user accounts now). You can remove it from .env.");
        }
      })
      .catch((e) => console.error(`Could not load users: ${(e as Error).message}`));
  });

  serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    console.log(`T3 Manager dashboard on http://${info.address}:${info.port}`);
    if (!config.proxyManagementKey) console.warn("PROXY_MANAGEMENT_PASSWORD is not set: model proxy features are disabled.");
    if (!config.mcpHubManagementKey) console.warn("MCP_HUB_MANAGEMENT_PASSWORD is not set: the Pterodactyl tools (MCP hub) are disabled.");
    void envs.recoverBackups().catch((e) => console.warn(`Could not check for unfinished image updates: ${(e as Error).message}`));
    // Bring every environment's git setup in line with the saved settings.
    envs
      .syncGit()
      .then((r) => {
        if (r.failed.length) console.warn(`git settings not applied to: ${r.failed.map((f) => `${f.env} (${f.error})`).join(", ")}`);
        for (const c of r.checks.filter((k) => !k.ok)) console.warn(`git in ${c.env} gets no token for ${c.protocol}://${c.host}: ${c.detail ?? ""}`);
      })
      .catch(() => undefined);
    envs
      .syncGitea()
      .then((r) => {
        if (r.failed.length) console.warn(`Gitea CLI settings not applied to: ${r.failed.map((f) => `${f.env} (${f.error})`).join(", ")}`);
        for (const c of r.checks.filter((k) => !k.ok)) console.warn(`gt in ${c.env} couldn't log in to ${c.url}: ${c.detail ?? ""}`);
      })
      .catch(() => undefined);
    // Same for the global agent instructions.
    envs
      .syncAgents()
      .then((r) => {
        if (r.failed.length) console.warn(`agent instructions not applied to: ${r.failed.map((f) => `${f.env} (${f.error})`).join(", ")}`);
        if (r.outdated.length) console.warn(`agent instructions need a newer image in: ${r.outdated.join(", ")}`);
      })
      .catch(() => undefined);
    // And the MCP hub: its state, and each environment's hub.json and registration.
    envs
      .syncHub()
      .then((r) => {
        if (r.hubError && (settings.raw.ptero.enabled || settings.raw.codemaps.enabled || settings.raw.sandbox.enabled)) {
          // The hub may still be starting: try again for a minute.
          void (async () => {
            for (let i = 0; i < 6; i++) {
              await new Promise((ok) => setTimeout(ok, 10_000));
              try {
                await envs.pushHubState();
                return;
              } catch {
                // keep trying
              }
            }
            console.warn(`MCP hub not updated: ${r.hubError}`);
          })();
        }
        if (r.failed.length) console.warn(`MCP hub settings not applied to: ${r.failed.map((f) => `${f.env} (${f.error})`).join(", ")}`);
      })
      .catch(() => undefined);
    // Code maps: poll the tracked repos and keep their maps current.
    codemapRunner.start();
    // And the sandbox MCP server registration (also removes the old Daytona one).
    envs
      .syncSandbox()
      .then((r) => {
        if (r.failed.length) console.warn(`cloud sandbox settings not applied to: ${r.failed.map((f) => `${f.env} (${f.error})`).join(", ")}`);
        if (settings.raw.sandbox.enabled && r.outdated.length) console.warn(`cloud sandboxes need a newer image in: ${r.outdated.join(", ")}`);
      })
      .catch(() => undefined);
  });
}
