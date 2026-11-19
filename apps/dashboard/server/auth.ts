/**
 * Dashboard sign-in: session cookies backed by Postgres (see users.ts), roles
 * and the CSRF rules every authenticated route shares.
 */
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { dbState } from "./db.js";
import { HttpError } from "./httperror.js";
import { directory, SESSION_TTL_MS, sessions, type UserRow } from "./users.js";

export const SESSION_COOKIE = "t3m_sid";

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
  mustChangePassword: boolean;
  sessionId: string;
  row: UserRow;
}

export type AuthEnv = { Variables: { user: AuthUser } };

export function isSecureRequest(c: Context): boolean {
  return new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto") === "https";
}

export function setSessionCookie(c: Context, token: string, maxAgeMs = SESSION_TTL_MS): void {
  setCookie(c, SESSION_COOKIE, token, { httpOnly: true, sameSite: "Lax", secure: isSecureRequest(c), path: "/", maxAge: Math.floor(maxAgeMs / 1000) });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

export function sessionToken(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

/** The signed-in user, or null. Slides the cookie's expiry along with the session's. */
export async function currentUser(c: Context): Promise<AuthUser | null> {
  if (dbState().state !== "ready") return null;
  const token = sessionToken(c);
  if (!token) return null;
  const found = await sessions.resolve(token);
  if (!found) return null;
  if (found.renewed) setSessionCookie(c, token);
  const u = found.user;
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    role: u.role,
    mustChangePassword: u.must_change_password,
    sessionId: found.sessionId,
    row: u,
  };
}

/** Rejects browser mutations from other origins and non-JSON form posts. */
export function csrfCheck(c: Context): Response | null {
  if (c.req.method === "GET" || c.req.method === "HEAD") return null;
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  const target = new URL(c.req.url);
  if (isSecureRequest(c)) target.protocol = "https:";
  if (site === "cross-site" || site === "same-site" || (origin !== undefined && origin !== target.origin)) {
    return c.json({ error: "Cross-origin request rejected" }, 403);
  }
  const type = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const hasBody = Number(c.req.header("content-length") ?? "0") > 0 || c.req.header("transfer-encoding");
  if ((type || hasBody) && type !== "application/json") return c.json({ error: "JSON body required" }, 415);
  return null;
}

/** Paths a user with a temporary password may still use. */
const PASSWORD_CHANGE_PATHS = new Set(["/api/me", "/api/me/password"]);

export const requireAuth: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const db = dbState();
  if (db.state !== "ready") return c.json({ error: db.state === "unavailable" ? `Database unavailable: ${db.error}` : "Starting up", code: "db_unavailable" }, 503);
  await directory.ensureLoaded();
  if (!directory.hasAdmin()) return c.json({ error: "Finish setting up T3 Manager first", code: "setup_required" }, 409);
  const user = await currentUser(c);
  if (!user) return c.json({ error: "Sign in required" }, 401);
  if (user.mustChangePassword && !PASSWORD_CHANGE_PATHS.has(c.req.path)) {
    return c.json({ error: "Choose a new password first", code: "password_change_required" }, 403);
  }
  const csrf = csrfCheck(c);
  if (csrf) return csrf;
  c.set("user", user);
  await next();
};

export const requireAdmin: MiddlewareHandler<AuthEnv> = async (c, next) => {
  if (c.get("user")?.role !== "admin") return c.json({ error: "Only admins can do that" }, 403);
  await next();
};

/** Admins see every environment; users only their own. Others look like they don't exist. */
export function assertEnvAccess(user: Pick<AuthUser, "id" | "role">, env: string): void {
  if (user.role === "admin") return;
  if (directory.ownerOf(env)?.id !== user.id) throw new HttpError(404, `No environment named ${env}`);
}

export function canSeeEnv(user: Pick<AuthUser, "id" | "role">, env: string): boolean {
  return user.role === "admin" || directory.ownerOf(env)?.id === user.id;
}

// --- sign-in throttle --------------------------------------------------------

interface Strikes {
  fails: number;
  until: number;
  last: number;
}

/**
 * Backs off repeated failures per username (after 3) and per client address
 * (after 30: behind Tailscale Serve every browser shares one address).
 */
export class LoginThrottle {
  private readonly strikes = new Map<string, Strikes>();
  private readonly inflight = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Claims a slot for one attempt, so a burst of parallel guesses can't all
   * pass `wait()` before the first failure is counted: one at a time per
   * username, a few per address. Call `end()` when the attempt is over.
   */
  begin(keys: { user: string; ip: string }): boolean {
    const u = `u:${keys.user}`;
    const ip = `ip:${keys.ip}`;
    if ((this.inflight.get(u) ?? 0) >= 1 || (this.inflight.get(ip) ?? 0) >= 8) return false;
    for (const k of [u, ip]) this.inflight.set(k, (this.inflight.get(k) ?? 0) + 1);
    return true;
  }

  end(keys: { user: string; ip: string }): void {
    for (const k of [`u:${keys.user}`, `ip:${keys.ip}`]) {
      const n = (this.inflight.get(k) ?? 1) - 1;
      if (n > 0) this.inflight.set(k, n);
      else this.inflight.delete(k);
    }
  }

  /** Milliseconds to wait before another attempt with these keys, 0 if none. */
  wait(keys: { user: string; ip: string }): number {
    const t = this.now();
    return Math.max(0, ...[`u:${keys.user}`, `ip:${keys.ip}`].map((k) => (this.strikes.get(k)?.until ?? 0) - t));
  }

  fail(keys: { user: string; ip: string }): void {
    const t = this.now();
    this.bump(`u:${keys.user}`, 3, t);
    this.bump(`ip:${keys.ip}`, 30, t);
    if (this.strikes.size > 10_000) {
      for (const [k, s] of this.strikes) if (t - s.last > 3600_000) this.strikes.delete(k);
    }
  }

  succeed(keys: { user: string; ip: string }): void {
    this.strikes.delete(`u:${keys.user}`);
  }

  private bump(key: string, free: number, t: number): void {
    const prev = this.strikes.get(key);
    // Strikes are forgotten after an hour without failures.
    const fails = (prev && t - prev.last < 3600_000 ? prev.fails : 0) + 1;
    const over = fails - free;
    const until = over > 0 ? t + Math.min(1000 * 2 ** (over - 1), 5 * 60_000) : 0;
    this.strikes.set(key, { fails, until, last: t });
  }
}

/** The socket peer, never a forwarding header. Empty for app.request tests. */
export function clientPeer(c: Context): string {
  try { return getConnInfo(c).remote.address ?? ""; } catch { return ""; }
}

export function isLoopbackPeer(c: Context): boolean {
  return LOOPBACK.has(clientPeer(c));
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
/**
 * The client's address for throttling. Forwarding headers are only believed
 * from loopback (Tailscale Serve inside the container); anyone else could
 * rotate them to dodge the per-address limit.
 */
export function clientIp(c: Context): string {
  const peer = clientPeer(c);
  if (peer && !LOOPBACK.has(peer)) return peer;
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || c.req.header("x-real-ip") || peer || "direct";
}
