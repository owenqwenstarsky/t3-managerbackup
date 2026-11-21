import { Hono } from "hono";
import { apiKeyActive, apiKeys, authenticateApiKey, currentPrincipal, userKeys, type ApiPrincipal, type UserState } from "../apikeys.js";
import { type AuthEnv } from "../auth.js";
import { config } from "../config.js";
import { db } from "../db.js";
import { directory, publicUser, temporaryPassword, users } from "../users.js";
import { getPolicy, usageFor, withoutMoney } from "../limits.js";
import { createDevApi } from "../devapi.js";
import { publicCodemaps } from "../codemaps.js";
import { type AdminDeps } from "../devapi-admin.js";
import { envs, HttpError } from "../envs.js";
import { mcpHub } from "../mcphub.js";
import { proxy } from "../proxy.js";
import { settings, settingsWriteContext } from "../settings.js";
import { threads } from "../threads.js";
import { DIMS, events, summary, timeseries, windows } from "../usage.js";
import { type CodemapView, type UsageDim } from "../shared/types.js";
import { defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(app: Hono<AuthEnv>, deps: AppRuntime) {
  const { proxyKeyRegistry, adminOps, boards, usageQueryFrom } = deps;
  const userState = (id: string): UserState => {
    const u = directory.user(id);
    return !u ? "missing" : u.disabled ? "disabled" : "active";
  };
  /**
   * Developer API keys' proxy client keys, registered with the proxy on first
   * model call. The block list is pushed first, so a new key of a user who's
   * over a limit is blocked before its first request goes through.
   */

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
      const key = await apiKeys.proxyKey(p.id);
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
  // Mounted before the dashboard's /api so its requests never reach requireAuth.

  app.use("/api/v1/*", async(c,next)=>{
    const token=/^Bearer\s+(\S+)/i.exec(c.req.header("authorization") ?? "")?.[1];
    const result=token ? authenticateApiKey(token,userState) : undefined;
    const actor=result?.ok ? result.principal.userId ?? result.principal.createdBy ?? null : null;
    await settingsWriteContext.run({actor},next);
  });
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
      streams: deps.streams,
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

}
