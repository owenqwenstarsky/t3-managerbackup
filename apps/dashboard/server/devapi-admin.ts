/**
 * Management keys' admin routes in the developer API: environments, users,
 * usage limits and the model proxy. Each needs its scope (see
 * shared/scopes.ts); user keys can never hold these scopes, and every route
 * checks the key's kind too. The dependencies are the same functions the
 * dashboard's own admin routes call (wired in index.ts).
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { intQuery, jsonBody as body, need, type DevEnv } from "./devapi-util.js";
import { HttpError } from "./httperror.js";
import type { Scope } from "./shared/scopes.js";
import type { Account, AccountLimits, CreatedUser, EnvSummary, LimitPolicy, LimitsResponse, McpHubSyncResult, PublicUser, UsageWindowKind, UserUsage } from "./shared/types.js";

export interface AdminDeps {
  envs: {
    create(input: { name: string; ownerId?: string; features?: { ptero?: boolean } }, actor: string | null): Promise<EnvSummary>;
    remove(env: string, purge: boolean): Promise<void>;
    setOwner(env: string, userId: string | null, actor: string | null): Promise<EnvSummary>;
    setFeatures(env: string, features: { ptero?: boolean }): Promise<{ env: EnvSummary; sync: McpHubSyncResult }>;
  };
  users: {
    list(): Promise<PublicUser[]>;
    get(id: string): Promise<PublicUser>;
    create(input: { username: string; displayName: string; role: "admin" | "user" }, actor: string | null): Promise<CreatedUser>;
    update(id: string, patch: { displayName?: string; role?: "admin" | "user"; disabled?: boolean; limits?: { unlimited: boolean; fiveHourMicros: number | null; weeklyMicros: number | null } }, actor: string | null): Promise<PublicUser>;
    resetPassword(id: string, actor: string | null): Promise<CreatedUser>;
    remove(id: string, actor: string | null): Promise<void>;
  };
  limits: {
    policy(): Promise<LimitPolicy>;
    setPolicy(p: Omit<LimitPolicy, "updatedAt">, actor: string | null): Promise<LimitPolicy>;
    usage(ids: string[] | "all"): Promise<UserUsage[]>;
    reset(userId: string, windows: UsageWindowKind[], actor: string | null): Promise<UserUsage>;
  };
  proxy: {
    accounts(): Promise<Account[]>;
    limits(opts: { refresh?: boolean; id?: string }): Promise<LimitsResponse>;
    setDisabled(name: string, disabled: boolean): Promise<void>;
    refresh(name: string): Promise<void>;
    verify(name: string): Promise<unknown>;
    remove(name: string): Promise<void>;
    resetCooldown(name: string): Promise<void>;
    resetAllCooldowns(): Promise<unknown>;
    resetCredit(name: string): Promise<AccountLimits>;
    routing(): Promise<{ strategy?: string }>;
    setRouting(strategy: "round-robin" | "fill-first" | "weighted-round-robin"): Promise<void>;
    /** Proxy usage statistics, with the dashboard's query parameters. */
    usage(view: "summary" | "timeseries" | "windows" | "events", query: Record<string, string>): Promise<unknown>;
  };
}

const micros = z.number().int().min(0).max(1e12).nullable();
const role = z.enum(["admin", "user"]);

export function adminRoutes(deps: AdminDeps, helpers: { envOf(c: Context<DevEnv>): string }): Hono<DevEnv> {
  const api = new Hono<DevEnv>();
  /** The scope check, plus the key's kind: only management keys reach these routes. */
  const admin = (c: Context<DevEnv>, scope: Scope): string | null => {
    const p = need(c, scope);
    if (p.kind !== "management") throw new HttpError(403, "Only management keys can do that");
    return p.createdBy ?? null;
  };
  const userId = (c: Context<DevEnv>) => {
    const id = c.req.param("id") ?? "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new HttpError(404, "No such user");
    return id;
  };

  // --- environments ---------------------------------------------------------
  api.post("/envs", async (c) => {
    const actor = admin(c, "envs:admin");
    if (c.get("apiKey").envs !== "*") throw new HttpError(403, "Only a key that covers every environment can create one");
    const input = await body(c, z.object({ name: z.string().min(1).max(100), ownerId: z.string().uuid().optional(), features: z.object({ ptero: z.boolean().optional() }).optional() }));
    return c.json(await deps.envs.create(input, actor), 201);
  });
  api.delete("/envs/:env", async (c) => {
    admin(c, "envs:admin");
    const purge = c.req.query("purge");
    await deps.envs.remove(helpers.envOf(c), purge === "1" || purge === "true");
    return c.json({ ok: true });
  });
  api.put("/envs/:env/owner", async (c) => {
    const actor = admin(c, "envs:admin");
    const env = helpers.envOf(c);
    const { userId: owner } = await body(c, z.object({ userId: z.string().uuid().nullable() }));
    return c.json(await deps.envs.setOwner(env, owner, actor));
  });
  api.put("/envs/:env/features", async (c) => {
    admin(c, "envs:admin");
    const env = helpers.envOf(c);
    return c.json(await deps.envs.setFeatures(env, await body(c, z.object({ ptero: z.boolean().optional() }))));
  });

  // --- users and limits -------------------------------------------------------
  // Static paths before /users/:id.
  api.get("/users/usage", async (c) => {
    admin(c, "limits:read");
    const [users, policy] = await Promise.all([deps.limits.usage("all"), deps.limits.policy()]);
    return c.json({ users, policy });
  });
  api.get("/users", async (c) => {
    admin(c, "users:read");
    return c.json({ users: await deps.users.list() });
  });
  api.post("/users", async (c) => {
    const actor = admin(c, "users:write");
    const input = await body(c, z.object({ username: z.string().max(100), displayName: z.string().max(200), role }));
    return c.json(await deps.users.create(input, actor), 201);
  });
  api.get("/users/:id", async (c) => {
    admin(c, "users:read");
    return c.json(await deps.users.get(userId(c)));
  });
  api.patch("/users/:id", async (c) => {
    const actor = admin(c, "users:write");
    const id = userId(c);
    const input = await body(
      c,
      z.object({
        displayName: z.string().max(200).optional(),
        role: role.optional(),
        disabled: z.boolean().optional(),
        limits: z.object({ unlimited: z.boolean(), fiveHourMicros: micros, weeklyMicros: micros }).optional(),
      }),
    );
    return c.json(await deps.users.update(id, input, actor));
  });
  api.post("/users/:id/password", async (c) => {
    const actor = admin(c, "users:write");
    return c.json(await deps.users.resetPassword(userId(c), actor));
  });
  api.delete("/users/:id", async (c) => {
    const actor = admin(c, "users:write");
    await deps.users.remove(userId(c), actor);
    return c.json({ ok: true });
  });
  api.get("/users/:id/usage", async (c) => {
    admin(c, "limits:read");
    const [one] = await deps.limits.usage([userId(c)]);
    if (!one) throw new HttpError(404, "No such user");
    return c.json(one);
  });
  api.post("/users/:id/reset", async (c) => {
    const actor = admin(c, "limits:write");
    const id = userId(c);
    const { windows } = await body(c, z.object({ windows: z.array(z.enum(["5h", "week"])).min(1).max(2) }));
    return c.json(await deps.limits.reset(id, windows, actor));
  });
  api.get("/limits", async (c) => {
    admin(c, "limits:read");
    return c.json(await deps.limits.policy());
  });
  api.put("/limits", async (c) => {
    const actor = admin(c, "limits:write");
    const input = await body(c, z.object({ enabled: z.boolean(), fiveHourMicros: micros, weeklyMicros: micros }));
    return c.json(await deps.limits.setPolicy(input, actor));
  });

  // --- model proxy --------------------------------------------------------------
  api.get("/accounts", async (c) => {
    admin(c, "proxy:read");
    return c.json({ accounts: await deps.proxy.accounts() });
  });
  api.get("/accounts/limits", async (c) => {
    admin(c, "proxy:read");
    return c.json(await deps.proxy.limits({ id: c.req.query("id") || undefined }));
  });
  // Before /accounts/:name/refresh, which would take "limits" as a name.
  api.post("/accounts/limits/refresh", async (c) => {
    admin(c, "proxy:write");
    const { id } = await body(c, z.object({ id: z.string().max(300).optional() }), { allowEmpty: true });
    return c.json(await deps.proxy.limits({ refresh: true, id }));
  });
  api.post("/accounts/cooldowns/reset", async (c) => {
    admin(c, "proxy:write");
    return c.json(await deps.proxy.resetAllCooldowns());
  });
  api.post("/accounts/:name/disabled", async (c) => {
    admin(c, "proxy:write");
    const { disabled } = await body(c, z.object({ disabled: z.boolean() }));
    await deps.proxy.setDisabled(c.req.param("name"), disabled);
    return c.json({ ok: true });
  });
  api.post("/accounts/:name/refresh", async (c) => {
    admin(c, "proxy:write");
    await deps.proxy.refresh(c.req.param("name"));
    return c.json({ ok: true });
  });
  api.post("/accounts/:name/verify", async (c) => {
    admin(c, "proxy:write");
    return c.json((await deps.proxy.verify(c.req.param("name"))) ?? {});
  });
  api.post("/accounts/:name/cooldown/reset", async (c) => {
    admin(c, "proxy:write");
    await deps.proxy.resetCooldown(c.req.param("name"));
    return c.json({ ok: true });
  });
  api.post("/accounts/:name/reset-credit", async (c) => {
    admin(c, "proxy:write");
    return c.json(await deps.proxy.resetCredit(c.req.param("name")));
  });
  api.delete("/accounts/:name", async (c) => {
    admin(c, "proxy:write");
    await deps.proxy.remove(c.req.param("name"));
    return c.json({ ok: true });
  });
  api.get("/routing", async (c) => {
    admin(c, "proxy:read");
    return c.json(await deps.proxy.routing());
  });
  api.put("/routing", async (c) => {
    admin(c, "proxy:write");
    const { strategy } = await body(c, z.object({ strategy: z.enum(["round-robin", "fill-first", "weighted-round-robin"]) }));
    await deps.proxy.setRouting(strategy);
    return c.json({ ok: true });
  });
  api.get("/usage/:view{summary|timeseries|windows|events}", async (c) => {
    admin(c, "proxy:read");
    intQuery(c, "limit", 1, 1000);
    return c.json(await deps.proxy.usage(c.req.param("view") as "summary" | "timeseries" | "windows" | "events", c.req.query()));
  });

  return api;
}
