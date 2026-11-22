import { readInbox } from "./routes/inbox.js";
import type { RuntimeSupervisor } from "./runtime/supervisor.js";
let runtimeSupervisor: RuntimeSupervisor | undefined;
export function superviseDesktopCleanup(supervisor: RuntimeSupervisor): void { runtimeSupervisor = supervisor; }
import { allow, defineRoutes } from "./http/policy.js";
/** Desktop authorization codes, hashed grants and the cookie-free bearer API. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { bearerToken } from "./apikeys.js";
import { assertEnvAccess, canSeeEnv, csrfCheck, isLoopbackPeer, type AuthEnv } from "./auth.js";
import { db, dbState } from "./db.js";
import { HttpError } from "./httperror.js";
import { validateEnvName } from "./logic.js";
import { audit, directory, hashToken, queueDesktopSessionCleanup, type UserRow } from "./users.js";
import type { DesktopEnv, DesktopGrant, DesktopMe, DesktopTokenResponse, EnvSummary, PairLink, PairedSession } from "./shared/types.js";

export const DESKTOP_TTL_MS = 90 * 24 * 3600_000;
const CODE_TTL_MS = 2 * 60_000;
const TOUCH_MS = 60_000;
/** Pending authorization codes kept per user; older ones are dropped. */
const CODES_PER_USER = 10;
/** T3 sessions last at most 30 days, so older cleanup has nothing left to revoke. */
const CLEANUP_KEEP_MS = 31 * 24 * 3600_000;
const SWEEP_EVERY_MS = 60_000;
/** An environment's T3 server takes a moment to accept commands after a start. */
const SWEEP_AFTER_START_MS = [5_000, 15_000, 30_000];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DesktopSessionDeps {
  listEnvs(): Promise<EnvSummary[]>;
  sessions(name: string): Promise<PairedSession[]>;
  revokeSession(name: string, sessionId: string): Promise<void>;
  now?: () => number;
}

export interface DesktopApiDeps extends DesktopSessionDeps {
  pair(name: string, opts: { label: string; ttl: string }): Promise<PairLink>;
  start(name: string): Promise<void>;
}

interface GrantRow {
  id: string;
  user_id: string;
  device_name: string;
  platform: string;
  app_version: string;
  created_at: number;
  last_used_at: number | null;
  expires_at: number;
}
interface Principal { user: UserRow; grant: GrantRow }
export type DesktopAuthEnv = { Variables: { desktop: Principal } };

/** The whole grant id, so one grant's cleanup can never match another grant's sessions. */
export function grantTag(id: string): string { return `g:${id.replaceAll("-", "").toLowerCase()}`; }

/** Revokes this environment's sessions labelled with any of the tags; throws unless all of them went. */
export async function revokeTaggedSessions(name: string, tags: string[], deps: DesktopSessionDeps): Promise<void> {
  const sessions = (await deps.sessions(name)).filter((s) => {
    const label = s.client?.label;
    return typeof label === "string" && tags.some((tag) => label.endsWith(tag));
  });
  const results = await Promise.allSettled(sessions.map((s) => deps.revokeSession(name, s.sessionId)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

interface CleanupRow { grant_id: string; env_name: string; created_at: number }

/**
 * Works through desktop_session_cleanup: expands new rows to every environment, drops
 * environments that are gone, and revokes in each running one. A stopped or failing
 * environment keeps its rows for a later sweep. One environment's failure never blocks another.
 */
async function sweepOnce(deps: DesktopSessionDeps): Promise<void> {
  const now = (deps.now ?? Date.now)();
  await db().query("DELETE FROM desktop_session_cleanup WHERE created_at <= $1", [now - CLEANUP_KEEP_MS]);
  if (!(await db().query("SELECT 1 FROM desktop_session_cleanup LIMIT 1")).length) return;
  const envs = await deps.listEnvs();
  const names = envs.map((e) => e.name);
  await db().tx(async (q) => {
    const rows = await q.query<CleanupRow>("SELECT * FROM desktop_session_cleanup FOR UPDATE");
    for (const r of rows) {
      if (r.env_name === "*") {
        for (const name of names) {
          await q.query("INSERT INTO desktop_session_cleanup (grant_id, env_name, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [r.grant_id, name, r.created_at]);
        }
      }
      if (r.env_name === "*" || !names.includes(r.env_name)) {
        await q.query("DELETE FROM desktop_session_cleanup WHERE grant_id = $1 AND env_name = $2", [r.grant_id, r.env_name]);
      }
    }
  });
  const pending = new Map<string, string[]>();
  for (const r of await db().query<CleanupRow>("SELECT * FROM desktop_session_cleanup")) {
    pending.set(r.env_name, [...(pending.get(r.env_name) ?? []), r.grant_id]);
  }
  const running = envs.filter((e) => e.dockerState === "running" && pending.has(e.name));
  await Promise.allSettled(running.map(async (env) => {
    const ids = pending.get(env.name)!;
    await revokeTaggedSessions(env.name, ids.map(grantTag), deps);
    await db().query("DELETE FROM desktop_session_cleanup WHERE env_name = $1 AND grant_id = ANY($2::uuid[])", [env.name, ids]);
  }));
}

const sweeps = new WeakMap<DesktopSessionDeps, { running: Promise<void>; again: boolean }>();

/** Single-flight per deps: a call during a sweep runs one more after it, so new rows aren't missed. */
export function sweepDesktopSessions(deps: DesktopSessionDeps): Promise<void> {
  const current = sweeps.get(deps);
  if (current) {
    current.again = true;
    return current.running;
  }
  const sweep = { running: Promise.resolve(), again: false };
  sweep.running = (async () => {
    try {
      do {
        sweep.again = false;
        await sweepOnce(deps);
      } while (sweep.again);
    } finally { sweeps.delete(deps); }
  })();
  sweeps.set(deps, sweep);
  return sweep.running;
}

function sweepSoon(deps: DesktopSessionDeps): void {
  const work = sweepDesktopSessions(deps);
  if (runtimeSupervisor) runtimeSupervisor.track(work);
  void work.catch((e) => console.warn("Desktop session cleanup failed:", (e as Error).message));
}

/** After an environment starts, retry its pending cleanup before the periodic sweep would. */
export function sweepAfterStart(deps: DesktopSessionDeps): void {
  for (const ms of SWEEP_AFTER_START_MS) {
    if (runtimeSupervisor) runtimeSupervisor.timeout({ name: "desktop-retry", delayMs: ms, run: () => sweepDesktopSessions(deps) });
    else setTimeout(() => sweepSoon(deps), ms).unref?.();
  }
}

/** The periodic sweep picks up environments that started without going through the dashboard. */
export function startDesktopSessionSweeper(deps: DesktopSessionDeps): () => void {
  sweepSoon(deps);
  const timer = setInterval(() => sweepSoon(deps), SWEEP_EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Hide flags belong to one environment: a new one that reuses the name starts shown. */
export async function forgetDesktopEnvPrefs(name: string): Promise<void> {
  await db().query("DELETE FROM desktop_env_prefs WHERE env_name = $1", [name]);
}

/** Only the owner may revoke a grant, including when called from a cookie route. */
export async function revokeGrant(id: string, userId: string, deps: DesktopApiDeps): Promise<void> {
  if (!UUID.test(id)) throw new HttpError(404, "No such desktop sign-in");
  await db().tx(async (q) => {
    const rows = await q.query("DELETE FROM desktop_grants WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
    if (!rows.length) throw new HttpError(404, "No such desktop sign-in");
    await audit(q, userId, "desktop.revoke", id);
    await queueDesktopSessionCleanup(q, [id], (deps.now ?? Date.now)());
  });
  sweepSoon(deps);
}

async function purgeExpired(deps: DesktopApiDeps): Promise<void> {
  const ids = await db().tx(async (q) => {
    const rows = await q.query<{ id: string; user_id: string }>("DELETE FROM desktop_grants WHERE expires_at <= $1 RETURNING id, user_id", [(deps.now ?? Date.now)()]);
    for (const r of rows) await audit(q, r.user_id, "desktop.revoke", r.id, { reason: "expired" });
    await queueDesktopSessionCleanup(q, rows.map((r) => r.id), (deps.now ?? Date.now)());
    return rows.map((r) => r.id);
  });
  if (ids.length) sweepSoon(deps);
}

/** Forwarded origins are trusted only from the local reverse proxy. */
export function desktopDashboardUrl(c: Context): string {
  const origin = new URL(c.req.url).origin;
  if (!isLoopbackPeer(c)) return origin;
  const proto = c.req.header("x-forwarded-proto");
  const host = c.req.header("x-forwarded-host");
  if (!host || (proto !== "http" && proto !== "https")) return origin;
  try {
    const url = new URL(`${proto}://${host}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return origin;
    return url.origin;
  } catch { return origin; }
}

function me(c: Context, p: Principal): DesktopMe {
  const u = p.user;
  return { user: { id: u.id, username: u.username, displayName: u.display_name, role: u.role }, dashboardUrl: desktopDashboardUrl(c), grantId: p.grant.id };
}

async function json<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try { raw = await c.req.json(); } catch { throw new HttpError(400, "Send a JSON body"); }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return parsed.data;
}

/** Require the literal loopback authority and path, avoiding URL normalization tricks. */
function validRedirect(value: string): boolean {
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})\/t3m\/callback$/.exec(value);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return false;
  try { new URL(value); return true; } catch { return false; }
}
const authorizeSchema = z.object({
  redirectUri: z.string().refine(validRedirect, "redirectUri must be http://127.0.0.1:<port>/t3m/callback or http://[::1]:<port>/t3m/callback (port 1–65535; no query, fragment or userinfo)"),
  state: z.string().regex(/^[A-Za-z0-9._~-]{8,200}$/, "state must be 8–200 unreserved characters"),
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "codeChallenge must be 43 base64url characters"),
  codeChallengeMethod: z.literal("S256"),
  deviceName: z.string().transform((s) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()).pipe(z.string().min(1, "deviceName is required").max(100)),
  platform: z.string().max(40),
  appVersion: z.string().max(40),
  deny: z.boolean().optional(),
});
interface AuthorizationCode {
  userId: string;
  passwordHash: string;
  redirectUri: string;
  codeChallenge: string;
  deviceName: string;
  platform: string;
  appVersion: string;
  expiresAt: number;
}

/** One factory owns both ends of the short-lived, process-local code exchange. */
export function createDesktopAuth(deps: DesktopApiDeps) {
  const now = deps.now ?? Date.now;
  const codes = new Map<string, AuthorizationCode>();
  const cookieApi = new Hono<AuthEnv>();
  defineRoutes(cookieApi).post("/authorize", allow("user"), async (c) => {
    const input = await json(c, authorizeSchema);
    const user = c.get("user");
    const t = now();
    for (const [key, code] of codes) if (code.expiresAt <= t) codes.delete(key);
    const redirect = new URL(input.redirectUri);
    if (input.deny) redirect.searchParams.set("error", "access_denied");
    else {
      // Bounded per user; Map order is insertion order, so the first ones found are the oldest.
      const mine = [...codes].filter(([, c]) => c.userId === user.id);
      for (const [key] of mine.slice(0, Math.max(0, mine.length - CODES_PER_USER + 1))) codes.delete(key);
      const code = randomBytes(32).toString("base64url");
      codes.set(code, { ...input, userId: user.id, passwordHash: user.row.password_hash, expiresAt: t + CODE_TTL_MS });
      redirect.searchParams.set("code", code);
    }
    redirect.searchParams.set("state", input.state);
    await audit(db(), user.id, "desktop.authorize", null, { deviceName: input.deviceName, denied: !!input.deny });
    // Preserve the exact redirect URI, including an explicit :80 port.
    return c.json({ redirect: `${input.redirectUri}${redirect.search}` });
  });
  defineRoutes(cookieApi).get("/grants", allow("user"), async (c) => {
    await purgeExpired(deps);
    const rows = await db().query<GrantRow>("SELECT * FROM desktop_grants WHERE user_id = $1 ORDER BY created_at DESC, id", [c.get("user").id]);
    return c.json(rows.map((r): DesktopGrant => ({ id: r.id, deviceName: r.device_name, platform: r.platform, appVersion: r.app_version,
      createdAt: Number(r.created_at), lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at), expiresAt: Number(r.expires_at) })));
  });
  defineRoutes(cookieApi).delete("/grants/:id", allow("user"), async (c) => {
    await revokeGrant(c.req.param("id"), c.get("user").id, deps);
    return c.json({ ok: true });
  });

  const tokenApi = new Hono();
  // Unauthenticated: stop a large body before it's buffered.
  const tokenBodyLimit = bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "JSON body is too large", code: "invalid_request" }, 413) });
  tokenApi.post("/token", tokenBodyLimit, async (c) => {
    const csrf = csrfCheck(c);
    if (csrf) return csrf;
    if (!(c.req.header("content-type") ?? "").includes("application/json")) return c.json({ error: "JSON body required" }, 415);
    if (dbState().state !== "ready") return c.json({ error: "The database isn't available yet", code: "db_unavailable" }, 503);
    // No throttle: a code is 256 random bits and spent on its first use, so guessing is hopeless,
    // and behind Tailscale Serve every client shares one address, so any throttle key would be shared.
    const invalid = (error: string) => c.json({ error, code: "invalid_grant" }, 400);
    let input: Record<string, unknown>;
    try {
      const raw: unknown = await c.req.json();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("Invalid authorization code exchange");
      input = raw as Record<string, unknown>;
    } catch { return invalid("Send a JSON body"); }
    const code = typeof input.code === "string" ? codes.get(input.code) : undefined;
    // Consume before any verification, even on a malformed or incorrect exchange.
    if (typeof input.code === "string") codes.delete(input.code);
    if (!code || code.expiresAt <= now()) return invalid("Authorization code is invalid or expired");
    const verifier = input.code_verifier;
    if (input.grant_type !== "authorization_code" || input.redirect_uri !== code.redirectUri || typeof verifier !== "string" ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || createHash("sha256").update(verifier).digest("base64url") !== code.codeChallenge) {
      return invalid("Authorization code verification failed");
    }
    const token = `t3md_${randomBytes(32).toString("base64url")}`;
    const t = now();
    const expiresAt = t + DESKTOP_TTL_MS;
    const principal = await db().tx(async (q): Promise<Principal | null> => {
      // Serialize against password changes, disabling and deletion, just like browser sessions.
      const [user] = await q.query<UserRow>("SELECT * FROM users WHERE id = $1 FOR SHARE", [code.userId]);
      if (!user || user.disabled || user.password_hash !== code.passwordHash) return null;
      const [grant] = await q.query<GrantRow>(`INSERT INTO desktop_grants
        (id, user_id, token_hash, device_name, platform, app_version, created_at, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [randomUUID(), user.id, hashToken(token), code.deviceName, code.platform, code.appVersion, t, expiresAt]);
      await audit(q, user.id, "desktop.grant", grant.id, { deviceName: code.deviceName });
      return { user, grant };
    });
    if (!principal) return invalid("This account's sign-in has ended");
    await purgeExpired(deps);
    c.header("Cache-Control", "no-store");
    return c.json({ token, expiresAt, me: me(c, principal) } satisfies DesktopTokenResponse);
  });
  return { cookieApi, tokenApi };
}

/** Validates a desktop grant and slides its expiry, never consulting a cookie. */
export function requireDesktop(deps: DesktopApiDeps): MiddlewareHandler<DesktopAuthEnv> {
  const now = deps.now ?? Date.now;
  return async (c, next) => {
    if (dbState().state !== "ready") return c.json({ error: "The database isn't available yet", code: "db_unavailable" }, 503);
    const invalid = () => c.json({ error: "Your T3 Manager sign-in has ended. Sign in again.", code: "desktop_token_invalid" }, 401);
    const token = bearerToken(c.req.header("authorization"));
    if (!token || !/^t3md_[A-Za-z0-9_-]{43}$/.test(token)) return invalid();
    const [row] = await db().query<UserRow & { grant: GrantRow }>(`SELECT u.*, row_to_json(g) AS grant
      FROM desktop_grants g JOIN users u ON u.id = g.user_id WHERE g.token_hash = $1`, [hashToken(token)]);
    if (!row || row.disabled) return invalid();
    const t = now();
    if (Number(row.grant.expires_at) <= t) {
      await purgeExpired(deps);
      return invalid();
    }
    if (row.must_change_password) return c.json({ error: "Choose a new password in the T3 Manager dashboard first", code: "password_change_required" }, 403);
    // A guarded UPDATE also limits concurrent requests to one touch per minute.
    if (row.grant.last_used_at === null || t - Number(row.grant.last_used_at) >= TOUCH_MS) {
      await db().query(`UPDATE desktop_grants SET last_used_at = $2, expires_at = $3
        WHERE id = $1 AND (last_used_at IS NULL OR last_used_at <= $4)`, [row.grant.id, t, t + DESKTOP_TTL_MS, t - TOUCH_MS]);
    }
    await directory.ensureLoaded();
    c.set("desktop", { user: row, grant: row.grant });
    await next();
  };
}

/** No cookie authentication: this API accepts only a desktop grant bearer. `extra` mounts later features' routes. */
export function createDesktopApi(deps: DesktopApiDeps, extra: ((api: Hono<DesktopAuthEnv>) => void)[] = []): Hono<DesktopAuthEnv> {
  const api = new Hono<DesktopAuthEnv>();
  const now = deps.now ?? Date.now;
  api.use("*", requireDesktop(deps));
  function envName(c: Context<DesktopAuthEnv>): string {
    const name = c.req.param("name") ?? "";
    if (validateEnvName(name)) throw new HttpError(404, `No environment named ${name}`);
    assertEnvAccess(c.get("desktop").user, name);
    return name;
  }
  api.get("/me", (c) => c.json(me(c, c.get("desktop"))));
  api.get("/me/inbox", async (c) => c.json(await readInbox(c.get("desktop").user.id)));
  api.get("/envs", async (c) => {
    const { user } = c.get("desktop");
    const prefs = new Map((await db().query<{ env_name: string; hidden: boolean }>("SELECT env_name, hidden FROM desktop_env_prefs WHERE user_id = $1", [user.id])).map((p) => [p.env_name, p.hidden]));
    const envs = (await deps.listEnvs()).filter((e) => canSeeEnv(user, e.name)).map((e): DesktopEnv => {
      const owner = directory.ownerOf(e.name);
      return { name: e.name, owner: owner ? { username: owner.username, displayName: owner.displayName } : null,
        mine: owner?.id === user.id, phase: e.phase, running: e.dockerState === "running", url: e.tailnet?.url, hidden: prefs.get(e.name) ?? false };
    });
    return c.json(envs.sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name)));
  });
  api.put("/envs/:name/prefs", async (c) => {
    const name = envName(c);
    const { hidden } = await json(c, z.object({ hidden: z.boolean() }));
    await db().query(`INSERT INTO desktop_env_prefs (user_id, env_name, hidden, updated_at) VALUES ($1,$2,$3,$4)
      ON CONFLICT (user_id, env_name) DO UPDATE SET hidden = EXCLUDED.hidden, updated_at = EXCLUDED.updated_at`, [c.get("desktop").user.id, name, hidden, now()]);
    return c.json({ ok: true });
  });
  api.post("/envs/:name/pair", async (c) => {
    const name = envName(c);
    const { grant } = c.get("desktop");
    const prefix = "T3 Manager desktop · ";
    const suffix = ` · ${grantTag(grant.id)}`;
    const label = `${prefix}${grant.device_name.slice(0, 100 - prefix.length - suffix.length)}${suffix}`;
    // The app pairs again when its session nears expiry or is rejected, so it no longer needs the
    // old one. Best effort: a failure here shouldn't stop the app reconnecting.
    await revokeTaggedSessions(name, [grantTag(grant.id)], deps)
      .catch((e) => console.warn(`Could not revoke the old desktop session in ${name}:`, (e as Error).message));
    const link = await deps.pair(name, { label, ttl: "5m" });
    return c.json({ baseUrl: new URL(link.pairUrl).origin, credential: link.token, expiresAt: link.expiresAt });
  });
  api.post("/envs/:name/start", async (c) => {
    await deps.start(envName(c));
    sweepAfterStart(deps);
    return c.json({ ok: true });
  });
  api.delete("/session", async (c) => {
    const p = c.get("desktop");
    await revokeGrant(p.grant.id, p.user.id, deps);
    return c.json({ ok: true });
  });
  for (const mount of extra) mount(api);
  // Keep unmatched desktop paths from falling through to cookie authentication.
  api.all("*", (c) => c.json({ error: "Not found" }, 404));
  return api;
}
