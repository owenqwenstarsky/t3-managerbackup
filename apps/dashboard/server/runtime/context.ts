import { RuntimeSupervisor } from "./supervisor.js";
import { type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { userKeys } from "../apikeys.js";
import { assertEnvAccess, LoginThrottle, type AuthEnv } from "../auth.js";
import { config } from "../config.js";
import { db, dbState } from "../db.js";
import { audit, directory, selfUser, users, onGrantsRevoked } from "../users.js";
import { apiClientKeys, envKeys, resetWindows, setPolicy, usageFor } from "../limits.js";
import { Meter } from "../meter.js";
import { createDesktopAuth, forgetDesktopEnvPrefs, sweepAfterStart, sweepDesktopSessions, type DesktopApiDeps } from "../desktopauth.js";
import { ProxyKeyRegistry } from "../cpa.js";
import { CodemapRunner, CODEMAP_ROOT } from "../codemaps.js";
import { forgetIdentity } from "../shares.js";
import { createBoardsApi, defaultBoardDeps } from "../boards.js";
import { createBoardWatcher } from "../boardwatch.js";
import { REVIEW_ROOT, ReviewRunner, reviewRoutes } from "../boardreview.js";
import { boardExtraRoutes, notifyUnblocked, type BoardExtraDeps } from "../boards-extra.js";
import { GC_SCRIPT, isPool, resolveEnv, type WorkerInfo } from "../workers.js";
import { SkillsGitSync } from "../skillsgit.js";
import { setCodemapLookup } from "../boardprompts.js";
import { createSmallModel } from "../smallmodel.js";
import { modelKeys } from "../modelkeys.js";
import { refineRoutes } from "../boards-refine.js";
import { planRoutes } from "../boardplan.js";
import { docker, exec as dockerExec, LABEL_NAME, listEnvContainers } from "../docker.js";
import { envs, HttpError, onEnvActivity } from "../envs.js";
import { ResourceMonitor } from "../resources.js";
import { mcpHub } from "../mcphub.js";
import { proxy } from "../proxy.js";
import { SANDBOX_LIMITS } from "../sandbox.js";
import { settings } from "../settings.js";
import { skillStore } from "../skillstore.js";
import { threads } from "../threads.js";
import { StreamRegistry } from "../threadstream.js";
import { DIMS, type UsageQuery } from "../usage.js";
import { type AgentSyncResult, type LimitPolicy, type UsageWindowKind, type GitSyncResult, type McpHubSyncResult, type SessionInfo, type UsageDim } from "../shared/types.js";

export function createRuntime(supervisor = new RuntimeSupervisor()) {
  const streams = new StreamRegistry(undefined, undefined, supervisor);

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
    supervisor.track(meter.pushBlocks()).catch((e) => console.warn(`Usage limits not pushed to the proxy: ${(e as Error).message}`));
  }

  directory.onChange(refreshBlocks);
  // A new user API key has a proxy key that must be blocked if its user is over a limit.

  userKeys.onChange(refreshBlocks);
  // So is a person's first dashboard model key (the small model).

  modelKeys.onChange(refreshBlocks);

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

  const throttle = new LoginThrottle();

  const BUSY = "Another sign-in attempt is still running. Try again in a moment.";

  const jsonTooLarge = (c: Context) => c.json({ error: "JSON body is too large" }, 413);

  const signInBodyLimit = bodyLimit({ maxSize: 16 * 1024, onError: jsonTooLarge });

  async function sessionInfoFor(userId: string): Promise<SessionInfo> {
    return { state: "signed-in", user: selfUser(await users.get(userId), directory.envsOf(userId)) };
  }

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
      await envs.pushHubState().catch((error) => console.warn(`Git access not refreshed after user removal: ${(error as Error).message}`));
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

  const desktopDeps: DesktopApiDeps = {
    listEnvs: () => envs.list(),
    pair: (name, opts) => envs.pair(name, opts),
    start: (name) => envs.action(name, "start"),
    sessions: (name) => envs.sessions(name),
    revokeSession: (name, sessionId) => envs.revokeSession(name, sessionId),
  };
  const desktopAuth = createDesktopAuth(desktopDeps);


  onGrantsRevoked(() => supervisor.track(sweepDesktopSessions(desktopDeps)));

  const boardExtraDeps: BoardExtraDeps = { db, threads, log: (msg) => console.log(msg) };

  async function envShell(env: string, script: string, vars: Record<string, string>, timeoutMs: number) {
    const { id } = await envs.apiTarget(env);
    return dockerExec(id, ["sh", "-c", script], {
      user: "dev",
      env: ["HOME=/home/dev", "GIT_TERMINAL_PROMPT=0", ...Object.entries(vars).map(([k, v]) => `${k}=${v}`)],
      timeoutMs,
    });
  }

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
    patchRepo: (id,fn) => settings.patchCodemapRepo(id,fn),
    patchState: (patch) => settings.patchCodemapState(patch),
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

  function envParam(c: Context<AuthEnv>): string {
    const name = c.req.param("name") ?? "";
    assertEnvAccess(c.get("user"), name);
    return name;
  }

  const boardWatcher = createBoardWatcher({
    db: () => defaultBoardDeps.db(),
    send: async (env, threadId, input) => {
      await threads.send(env, threadId, { message: input.message, mode: "auto", ...(input.notification ? { notification: input.notification } : {}) });
    },
    userName: (id) => (id ? (directory.user(id)?.displayName ?? "Someone") : "Someone"),
    reviewBotName: () => settings.raw.reviewBot.name,
  });

  defaultBoardDeps.onItemChange = (item, actor, activity) => {
    void supervisor.track(boardWatcher.changed(item, actor, activity));
    // A card that others wait for is done: tell them (their watching threads wake on the comment).
    if (activity.some((a) => a.kind === "status_change")) {
      void supervisor.track((async () => {
        const [st] = await db().query<{ category: string }>("SELECT category FROM board_statuses WHERE id = $1", [item.statusId]);
        if (st?.category === "done") await notifyUnblocked(boards.store, db(), item);
      })()).catch(() => undefined);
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
   * Each card is listed once (groupInbox).
   */

  const reviewRunner = new ReviewRunner({
    db: () => defaultBoardDeps.db(),
    store: boards.store,
    load: () => settings.raw.reviewBot,
    giteaServers: () => settings.raw.giteaServers,
    shell: envShell,
    resolveEnv: (choice, key) => resolveEnv(choice, key, "the review bot", { workers: workerList, load: reviewLoad }),
    threads,
  });

  const resourceMonitor = new ResourceMonitor({
    running: async () => {
      const containers = await listEnvContainers();
      resourceMonitor.observeContainers(containers.map((c) => c.State));
      const list = containers.filter((c) => c.State === "running" && c.Labels[LABEL_NAME]);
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

  function usageQueryFrom(q: Record<string, string>): UsageQuery {
    const filters: UsageQuery["filters"] = {};
    for (const d of DIMS) if (q[d]) filters[d] = q[d];
    const group = q.group as UsageDim | "none" | undefined;
    if (group && group !== "none" && !DIMS.includes(group)) throw new HttpError(400, "Unknown group");
    return { from: q.from, to: q.to, step: q.step || undefined, tz: q.tz, group, limit: Number(q.limit) || undefined, filters };
  }

  async function syncGit(): Promise<GitSyncResult> {
    try {
      return await envs.syncGit();
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
      return { synced: 0, failed: [], checks: [], unchecked: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
    }
  }

  function checkOrThrow(err: string | null): void {
    if (err) throw new HttpError(400, err);
  }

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
    save: (patch) => settings.update("skillsGit", patch),
    shell: envShell,
    resolveEnv: (choice) => resolveEnv(choice, "skills", "skills from Git", { workers: workerList, load: async () => new Map() }),
    store: skillStore,
    push: () => syncSkills(),
    log: (msg) => console.log(msg),
  });

  const attachment = (name: string) => `attachment; filename="${name.replace(/[^\w.-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;

  const limit = (k: keyof typeof SANDBOX_LIMITS) => z.number().int().min(SANDBOX_LIMITS[k].min).max(SANDBOX_LIMITS[k].max);

  async function syncHub(): Promise<McpHubSyncResult> {
    try {
      return await envs.syncHub();
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
      return { synced: 0, applied: [], unchecked: [], outdated: [], failed: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
    }
  }

  return {
    supervisor,
    streams,
    meter,
    refreshBlocks,
    body,
    throttle,
    BUSY,
    jsonTooLarge,
    signInBodyLimit,
    sessionInfoFor,
    proxyKeyRegistry,
    smallModel,
    dropProxyKey,
    adminOps,
    desktopDeps,
    desktopAuth,
    boardExtraDeps,
    envShell,
    workerList,
    reviewLoad,
    mappingLoad,
    botEnvs,
    workerCleanup,
    codemapRunner,
    envParam,
    boardWatcher,
    boards,
    reviewRunner,
    resourceMonitor,
    usageQueryFrom,
    syncGit,
    checkOrThrow,
    syncSkills,
    skillsGit,
    attachment,
    limit,
    syncHub,
  };
}
export type AppRuntime = ReturnType<typeof createRuntime>;
