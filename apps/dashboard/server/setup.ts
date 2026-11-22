/**
 * First-run setup, and the upgrade from the single shared password.
 *
 * T3 Manager is "in setup" while no active admin exists. Only someone who
 * knows the old ADMIN_PASSWORD (upgrades) or the one-time setup code printed
 * in the dashboard's log may run it, so nobody else on the network can claim
 * the first admin account. Everything the wizard collects is committed in one
 * transaction at the end.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { isSecureRequest } from "./auth.js";
import { config } from "./config.js";
import { db, type Queryable } from "./db.js";
import { HttpError } from "./httperror.js";
import { settings } from "./settings.js";
import type { CreatedUser, SetupInfo } from "./shared/types.js";
import { audit, directory, insertUser, normalizeUsername, publicUser, temporaryPassword, type UserRow } from "./users.js";

const SETUP_COOKIE = "t3m_setup";
const SETUP_TTL_MS = 2 * 3600_000;

/** One per process: a restart prints a new one. */
const setupCode = (() => {
  // No 0/O or 1/I, so it reads off a log reliably (about 60 bits).
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const raw = [...randomBytes(12)].map((b) => alphabet[b % alphabet.length]).join("");
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
})();

export function setupCodeForLog(): string {
  return setupCode;
}

function same(a: string, b: string): boolean {
  const ha = createHmac("sha256", "t3m-setup").update(a).digest();
  const hb = createHmac("sha256", "t3m-setup").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function setupKind(): "fresh" | "upgrade" {
  return Object.keys(settings.raw.envs).length > 0 || config.adminPassword !== "" ? "upgrade" : "fresh";
}

/** Accepts the setup code (any spacing or case) or the old ADMIN_PASSWORD. */
export function checkSetupSecret(secret: string): boolean {
  const code = secret.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const okCode = same(code, setupCode.replace(/-/g, ""));
  const okLegacy = config.adminPassword !== "" && same(secret, config.adminPassword);
  return okCode || okLegacy;
}

function sign(exp: string): string {
  return createHmac("sha256", settings.raw.sessionSecret).update(`setup.${exp}`).digest("base64url");
}

export function issueSetupCookie(c: Context): void {
  const exp = String(Date.now() + SETUP_TTL_MS);
  setCookie(c, SETUP_COOKIE, `${exp}.${sign(exp)}`, {
    httpOnly: true, sameSite: "Strict", secure: isSecureRequest(c), path: "/api", maxAge: SETUP_TTL_MS / 1000,
  });
}

export function clearSetupCookie(c: Context): void {
  deleteCookie(c, SETUP_COOKIE, { path: "/api" });
}

export function setupVerified(c: Context): boolean {
  const raw = getCookie(c, SETUP_COOKIE);
  if (!raw) return false;
  const [exp, sig] = raw.split(".");
  if (!exp || !sig) return false;
  const want = Buffer.from(sign(exp));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got) && Number(exp) > Date.now();
}

/** Existing environments: records in settings.json plus containers that predate records. */
export function setupInfo(containers: { name: string; owner?: string; createdAt?: number }[]): SetupInfo {
  const byName = new Map<string, { name: string; owner?: string; createdAt?: number }>();
  for (const [name, r] of Object.entries(settings.raw.envs)) byName.set(name, { name, owner: r.owner, createdAt: r.createdAt });
  for (const c of containers) {
    const prev = byName.get(c.name);
    byName.set(c.name, { name: c.name, owner: prev?.owner || c.owner || undefined, createdAt: prev?.createdAt ?? c.createdAt });
  }
  return {
    kind: setupKind(),
    envs: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    legacyPassword: config.adminPassword !== "",
  };
}

export type Assignment = { env: string; to: { kind: "admin" } | { kind: "new"; username: string; displayName: string } };

export interface SetupInput {
  admin: { username: string; displayName: string; password: string };
  assignments: Assignment[];
}

export interface SetupResult {
  admin: UserRow;
  created: CreatedUser[];
}

/**
 * Creates the admin, any new users (with temporary passwords) and the
 * environment owners, all or nothing. Several environments may name the same
 * new user.
 */
export async function completeSetup(input: SetupInput, extra?: (q: Queryable, admin: UserRow) => Promise<void>): Promise<SetupResult> {
  const result = await db().tx(async (q) => {
    // Two browsers finishing at once: the second waits here, then sees the first's admin.
    await q.query("SELECT pg_advisory_xact_lock(731401)");
    const [{ n }] = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled");
    if (Number(n) > 0) throw new HttpError(409, "T3 Manager is already set up");
    const admin = await insertUser(q, { ...input.admin, role: "admin" }, null);
    await q.query("UPDATE users SET last_login_at = $2 WHERE id = $1", [admin.id, Date.now()]);
    await audit(q, admin.id, "setup.complete", null, { kind: setupKind(), envs: input.assignments.length });

    const created = new Map<string, CreatedUser & { row: UserRow }>();
    const owners: { env: string; userId: string }[] = [];
    for (const a of input.assignments) {
      if (a.to.kind === "admin") {
        owners.push({ env: a.env, userId: admin.id });
        continue;
      }
      const username = normalizeUsername(a.to.username);
      if (username === admin.username) {
        owners.push({ env: a.env, userId: admin.id });
        continue;
      }
      let entry = created.get(username);
      if (!entry) {
        const temporary = temporaryPassword();
        const row = await insertUser(q, { username, displayName: a.to.displayName, password: temporary, role: "user", mustChangePassword: true }, admin.id);
        entry = { row, user: publicUser(row), temporaryPassword: temporary };
        created.set(username, entry);
      }
      owners.push({ env: a.env, userId: entry.row.id });
    }
    for (const o of owners) {
      await q.query("INSERT INTO environments (name, owner_id, created_at) VALUES ($1, $2, 0) ON CONFLICT (name) DO UPDATE SET owner_id = EXCLUDED.owner_id,version=environments.version+1", [o.env, o.userId]);
    }
    if (extra) await extra(q, admin);
    return {
      admin,
      created: [...created.values()].map(({ row, temporaryPassword: temporary }) => ({
        user: publicUser(row, owners.filter((o) => o.userId === row.id).map((o) => o.env)),
        temporaryPassword: temporary,
      })),
    };
  });
  await directory.refresh();
  return result;
}

/** Whether the dashboard is waiting for setup. */
export function needsSetup(): boolean {
  return !directory.hasAdmin();
}
