/**
 * Users, sessions and environment owners (Postgres).
 *
 * - Passwords are scrypt hashes (`scrypt$N$r$p$salt$hash`, base64url).
 * - A session cookie holds 32 random bytes; only their sha256 is stored. Sessions
 *   last 30 days from the last use. Disabling a user, changing their password
 *   or deleting them ends their sessions.
 * - `directory` mirrors user names and environment owners in memory, so
 *   environment listings can show owners without a query per environment.
 */
import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { db, type Queryable } from "./db.js";
import { HttpError } from "./httperror.js";
import { endShares, lockShares, revokeShareSessions, type ShareSession } from "./sharestate.js";
import type { PublicUser, UserRole } from "./shared/types.js";

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** last_seen_at (and the sliding expiry) is written at most this often per session. */
const TOUCH_EVERY_MS = 5 * 60_000;
export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 200;

function scrypt(password: string, salt: Buffer, opts: { N: number; r: number; p: number; keylen: number }): Promise<Buffer> {
  const o: ScryptOptions = { N: opts.N, r: opts.r, p: opts.p, maxmem: 64 * 1024 * 1024 };
  return new Promise((ok, fail) => scryptCb(password.normalize("NFKC"), salt, opts.keylen, o, (e, k) => (e ? fail(e) : ok(k))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = await scrypt(password, Buffer.from(salt, "base64url"), { N: Number(n), r: Number(r), p: Number(p), keylen: want.length });
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A hash to compare against when the username doesn't exist, so timing doesn't tell. */
let dummyHash: Promise<string> | undefined;
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  return dummyHash;
}

/** A readable temporary password: 4 groups of 4 (about 80 bits). */
export function temporaryPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyzACDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateUsername(name: string): string | null {
  if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(name)) return "Usernames are 2–32 characters: lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit";
  return null;
}

export function validatePassword(pw: string): string | null {
  if (pw.length < MIN_PASSWORD) return `Passwords need at least ${MIN_PASSWORD} characters`;
  if (pw.length > MAX_PASSWORD) return `Passwords can have at most ${MAX_PASSWORD} characters`;
  return null;
}

export function validateDisplayName(name: string): string | null {
  if (!name.trim()) return "Enter a name";
  if (name.length > 80) return "Names can have at most 80 characters";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "Names can't contain control characters";
  return null;
}

/** A username derived from free text (an old environment's owner), e.g. "Alice B." → "alice-b". */
export function usernameFrom(text: string): string {
  const base = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/@.*$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, 32);
  return base.length >= 2 ? base : `user-${base || "x"}`.slice(0, 32);
}

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  disabled: boolean;
  must_change_password: boolean;
  limit_5h_micros: number | null;
  limit_week_micros: number | null;
  unlimited: boolean;
  created_at: number;
  last_login_at: number | null;
}

export function publicUser(u: UserRow, envs: string[] = []): PublicUser {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    role: u.role,
    disabled: u.disabled,
    mustChangePassword: u.must_change_password,
    createdAt: Number(u.created_at),
    lastLoginAt: u.last_login_at === null ? undefined : Number(u.last_login_at),
    limits: {
      unlimited: u.unlimited,
      fiveHourMicros: u.limit_5h_micros === null ? null : Number(u.limit_5h_micros),
      weeklyMicros: u.limit_week_micros === null ? null : Number(u.limit_week_micros),
    },
    envs,
  };
}

/** A user as they see themselves: limits are shown as percentages, so no dollar amounts unless they're an admin. */
export function selfUser(u: UserRow, envs: string[] = []): PublicUser {
  const p = publicUser(u, envs);
  return u.role === "admin" ? p : { ...p, limits: { ...p.limits, fiveHourMicros: null, weeklyMicros: null } };
}

export async function audit(q: Queryable, actor: string | null, action: string, target: string | null, detail?: unknown): Promise<void> {
  await q.query("INSERT INTO audit_log (at, actor, action, target, detail) VALUES ($1, $2, $3, $4, $5)", [
    Date.now(),
    actor,
    action,
    target,
    detail === undefined ? null : JSON.stringify(detail),
  ]);
}

// Environment-session cleanup runs after commit, without importing envs.ts here.
const grantRevokedListeners = new Set<(ids: string[]) => Promise<void>>();
export function onGrantsRevoked(cb: (ids: string[]) => Promise<void>): () => void {
  grantRevokedListeners.add(cb);
  return () => { grantRevokedListeners.delete(cb); };
}

function grantsRevoked(ids: string[]): void {
  if (!ids.length) return;
  for (const cb of grantRevokedListeners) {
    void Promise.resolve().then(() => cb(ids)).catch((e) => console.warn("Desktop session cleanup failed:", (e as Error).message));
  }
}

async function deleteDesktopGrants(q: Queryable, userId: string, actor: string | null): Promise<string[]> {
  const rows = await q.query<{ id: string }>("DELETE FROM desktop_grants WHERE user_id = $1 RETURNING id", [userId]);
  for (const { id } of rows) await audit(q, actor, "desktop.revoke", id);
  const ids = rows.map((r) => r.id);
  await queueDesktopSessionCleanup(q, ids);
  return ids;
}

/**
 * Records, in the transaction that deletes the grants, that their T3 sessions still need
 * revoking in every environment, so a stopped environment is cleaned up once it runs again.
 */
export async function queueDesktopSessionCleanup(q: Queryable, ids: string[], now = Date.now()): Promise<void> {
  for (const id of ids) {
    await q.query("INSERT INTO desktop_session_cleanup (grant_id, env_name, created_at) VALUES ($1, '*', $2) ON CONFLICT DO NOTHING", [id, now]);
  }
}

// --- directory (in-memory mirror) -------------------------------------------

interface DirUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
}

let dirUsers = new Map<string, DirUser>();
let dirOwners = new Map<string, string>();
let dirLoaded = false;
const changeListeners: (() => void)[] = [];
// Refreshes run one at a time, so a slow one that read older rows can never
// publish after (and overwrite) a newer one, e.g. after an owner change.
let refreshChain: Promise<void> = Promise.resolve();

async function loadDirectory(q: Queryable): Promise<void> {
  const [users, owners] = await Promise.all([
    q.query<{ id: string; username: string; display_name: string; role: UserRole; disabled: boolean }>("SELECT id, username, display_name, role, disabled FROM users"),
    q.query<{ env_name: string; user_id: string }>("SELECT env_name, user_id FROM env_owners"),
  ]);
  dirUsers = new Map(users.map((u) => [u.id, { id: u.id, username: u.username, displayName: u.display_name, role: u.role, disabled: u.disabled }]));
  dirOwners = new Map(owners.map((o) => [o.env_name, o.user_id]));
  dirLoaded = true;
  for (const l of changeListeners) l();
}

export const directory = {
  /** Reloads users and owners from the database. Call after every change. */
  async refresh(q: Queryable = db()): Promise<void> {
    const run = refreshChain.then(() => loadDirectory(q));
    refreshChain = run.catch(() => undefined);
    return run;
  },
  /** Loads the directory if it hasn't been yet (so "no admin" never means "not loaded"). */
  async ensureLoaded(): Promise<void> {
    if (!dirLoaded) await this.refresh();
  },
  /** Called after each refresh (e.g. to push usage-limit blocks). */
  onChange(fn: () => void): void {
    changeListeners.push(fn);
  },
  ownerOf(env: string): DirUser | undefined {
    const id = dirOwners.get(env);
    return id ? dirUsers.get(id) : undefined;
  },
  envsOf(userId: string): string[] {
    return [...dirOwners.entries()].filter(([, u]) => u === userId).map(([e]) => e).sort();
  },
  owners(): ReadonlyMap<string, string> {
    return dirOwners;
  },
  user(id: string): DirUser | undefined {
    return dirUsers.get(id);
  },
  users(): DirUser[] {
    return [...dirUsers.values()];
  },
  hasAdmin(): boolean {
    return [...dirUsers.values()].some((u) => u.role === "admin" && !u.disabled);
  },
};

// --- users -----------------------------------------------------------------

export interface NewUser {
  username: string;
  displayName: string;
  password: string;
  role: UserRole;
  mustChangePassword?: boolean;
}

function checkOrThrow(err: string | null): void {
  if (err) throw new HttpError(400, err);
}

/** Ids are uuids: anything else would fail the query (a 500) instead of finding no one. */
function mustBeUserId(id: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new HttpError(404, "No such user");
}

/** Validates and inserts a user (inside the caller's transaction, if any). */
export async function insertUser(q: Queryable, input: NewUser, actor: string | null): Promise<UserRow> {
  const username = normalizeUsername(input.username);
  checkOrThrow(validateUsername(username));
  checkOrThrow(validateDisplayName(input.displayName));
  checkOrThrow(validatePassword(input.password));
  const taken = await q.query("SELECT 1 FROM users WHERE username = $1", [username]);
  if (taken.length) throw new HttpError(409, `The username ${username} is taken`);
  const [row] = await q.query<UserRow>(
    `INSERT INTO users (id, username, display_name, password_hash, role, must_change_password, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [randomUUID(), username, input.displayName.trim(), await hashPassword(input.password), input.role, !!input.mustChangePassword, Date.now()],
  );
  await audit(q, actor, "user.create", row.id, { username, role: input.role });
  return row;
}

/**
 * Active admins other than `exceptId`. Takes a transaction lock first, so two
 * admins demoting each other at once can't both see the other as remaining.
 */
async function activeAdmins(q: Queryable, exceptId?: string): Promise<number> {
  await q.query("SELECT pg_advisory_xact_lock(731402)");
  const rows = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled AND id <> $1", [
    exceptId ?? "00000000-0000-0000-0000-000000000000",
  ]);
  return Number(rows[0]?.n ?? 0);
}

export interface UserPatch {
  displayName?: string;
  role?: UserRole;
  disabled?: boolean;
  limits?: { unlimited: boolean; fiveHourMicros: number | null; weeklyMicros: number | null };
}

export const users = {
  async list(): Promise<PublicUser[]> {
    const rows = await db().query<UserRow>("SELECT * FROM users ORDER BY role, username");
    return rows.map((u) => publicUser(u, directory.envsOf(u.id)));
  },

  async get(id: string): Promise<UserRow> {
    mustBeUserId(id);
    const [row] = await db().query<UserRow>("SELECT * FROM users WHERE id = $1", [id]);
    if (!row) throw new HttpError(404, "No such user");
    return row;
  },

  async create(input: NewUser, actor: string | null): Promise<UserRow> {
    const row = await db().tx((q) => insertUser(q, input, actor));
    await directory.refresh();
    return row;
  },

  async update(id: string, patch: UserPatch, actor: string | null): Promise<UserRow> {
    mustBeUserId(id);
    let revoked: string[] = [];
    let shareSessions: ShareSession[] = [];
    const row = await db().tx(async (q) => {
      await lockShares(q);
      const [cur] = await q.query<UserRow>("SELECT * FROM users WHERE id = $1 FOR UPDATE", [id]);
      if (!cur) throw new HttpError(404, "No such user");
      const losingAdmin = cur.role === "admin" && !cur.disabled && ((patch.role && patch.role !== "admin") || patch.disabled === true);
      if (losingAdmin && (await activeAdmins(q, id)) === 0) throw new HttpError(409, "This is the last admin: make someone else an admin first");
      if (patch.displayName !== undefined) checkOrThrow(validateDisplayName(patch.displayName));
      for (const v of [patch.limits?.fiveHourMicros, patch.limits?.weeklyMicros]) {
        if (v !== undefined && v !== null && (!Number.isSafeInteger(v) || v < 0)) throw new HttpError(400, "Limits must be zero or more");
      }
      const [next] = await q.query<UserRow>(
        `UPDATE users SET display_name = $2, role = $3, disabled = $4, unlimited = $5, limit_5h_micros = $6, limit_week_micros = $7
         WHERE id = $1 RETURNING *`,
        [
          id,
          patch.displayName?.trim() ?? cur.display_name,
          patch.role ?? cur.role,
          patch.disabled ?? cur.disabled,
          patch.limits ? patch.limits.unlimited : cur.unlimited,
          patch.limits ? patch.limits.fiveHourMicros : cur.limit_5h_micros,
          patch.limits ? patch.limits.weeklyMicros : cur.limit_week_micros,
        ],
      );
      if (patch.disabled === true && !cur.disabled) {
        await q.query("DELETE FROM sessions WHERE user_id = $1", [id]);
        revoked = await deleteDesktopGrants(q, id, actor);
        shareSessions = await endShares(q, "owner_user_id = $1 OR recipient_user_id = $1", [id], "disabled", Date.now(), actor);
      }
      await audit(q, actor, "user.update", id, patch);
      return next;
    });
    grantsRevoked(revoked);
    await directory.refresh();
    await revokeShareSessions(shareSessions);
    return row;
  },

  /** Sets a password. `temporary`: the user must change it at next sign-in. Ends their other sessions. */
  async setPassword(
    id: string,
    password: string,
    opts: { temporary: boolean; actor: string | null; keepSession?: string; expectedHash?: string; restoreAdmin?: boolean },
  ): Promise<void> {
    mustBeUserId(id);
    checkOrThrow(validatePassword(password));
    const hash = await hashPassword(password);
    let shareSessions: ShareSession[] = [];
    const revoked = await db().tx(async (q) => {
      await lockShares(q);
      const rows = await q.query(
        `UPDATE users SET password_hash = $2, must_change_password = $3
         WHERE id = $1 AND ($4::text IS NULL OR (password_hash = $4 AND NOT disabled))
         RETURNING id`,
        [id, hash, opts.temporary, opts.expectedHash ?? null],
      );
      if (!rows.length && opts.expectedHash !== undefined) throw new HttpError(401, "Your sign-in changed. Reload the page and try again");
      if (!rows.length) throw new HttpError(404, "No such user");
      if (opts.restoreAdmin) await q.query("UPDATE users SET role = 'admin', disabled = false WHERE id = $1", [id]);
      await q.query("DELETE FROM sessions WHERE user_id = $1 AND id <> $2", [id, opts.keepSession ?? ""]);
      await audit(q, opts.actor, opts.temporary ? "user.password.reset" : "user.password.change", id);
      shareSessions = await endShares(q, "owner_user_id = $1 OR recipient_user_id = $1", [id], "password-changed", Date.now(), opts.actor);
      return deleteDesktopGrants(q, id, opts.actor);
    });
    grantsRevoked(revoked);
    await revokeShareSessions(shareSessions);
  },

  /** Deletes a user who owns no environments. The last admin can't be deleted. */
  async remove(id: string, actor: string | null): Promise<void> {
    mustBeUserId(id);
    let shareSessions: ShareSession[] = [];
    const revoked = await db().tx(async (q) => {
      await lockShares(q);
      const [cur] = await q.query<UserRow>("SELECT * FROM users WHERE id = $1 FOR UPDATE", [id]);
      if (!cur) throw new HttpError(404, "No such user");
      if (cur.role === "admin" && !cur.disabled && (await activeAdmins(q, id)) === 0) throw new HttpError(409, "This is the last admin and can't be deleted");
      const owned = await q.query<{ env_name: string }>("SELECT env_name FROM env_owners WHERE user_id = $1", [id]);
      if (owned.length) throw new HttpError(409, `Give ${owned.map((o) => o.env_name).join(", ")} to someone else first`);
      const ids = await deleteDesktopGrants(q, id, actor);
      shareSessions = await endShares(q, "owner_user_id = $1 OR recipient_user_id = $1", [id], "user-removed", Date.now(), actor);
      await q.query("DELETE FROM users WHERE id = $1", [id]);
      await audit(q, actor, "user.delete", id, { username: cur.username });
      return ids;
    });
    grantsRevoked(revoked);
    await directory.refresh();
    await revokeShareSessions(shareSessions);
  },

  /** Checks a username and password. Returns the user, or null (after the same work either way). */
  async authenticate(username: string, password: string): Promise<UserRow | null> {
    const [row] = await db().query<UserRow>("SELECT * FROM users WHERE username = $1", [normalizeUsername(username)]);
    const ok = await verifyPassword(password, row?.password_hash ?? (await dummyPasswordHash()));
    if (!row || !ok || row.disabled) return null;
    await db().query("UPDATE users SET last_login_at = $2 WHERE id = $1", [row.id, Date.now()]);
    return row;
  },
};

// --- environment owners ----------------------------------------------------

export const owners = {
  /** Gives an environment to a user, or takes it from everyone (null). */
  async set(env: string, userId: string | null, actor: string | null): Promise<void> {
    let shareSessions: ShareSession[] = [];
    await db().tx(async (q) => {
      await lockShares(q);
      const [previous] = await q.query<{ user_id: string }>("SELECT user_id FROM env_owners WHERE env_name = $1", [env]);
      if ((previous?.user_id ?? null) !== userId) {
        shareSessions = await endShares(q, "owner_env = $1", [env], "owner-changed", Date.now(), actor);
      }
      if (userId === null) {
        await q.query("UPDATE environments SET owner_id=NULL,version=version+1 WHERE name = $1", [env]);
      } else {
        const [u] = await q.query("SELECT 1 FROM users WHERE id = $1", [userId]);
        if (!u) throw new HttpError(400, "No such user");
        await q.query("INSERT INTO environments (name, owner_id, created_at) VALUES ($1, $2, 0) ON CONFLICT (name) DO UPDATE SET owner_id = EXCLUDED.owner_id,version=environments.version+1", [env, userId]);
      }
      await audit(q, actor, "env.owner", env, { userId });
    });
    await directory.refresh();
    await revokeShareSessions(shareSessions);
  },
};

// --- sessions ----------------------------------------------------------------

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export const sessions = {
  /**
   * Starts a session. `passwordHash`: the hash the password was checked
   * against; if it changed in the meantime (a reset, which also ends
   * sessions) or the user was disabled, no session is created.
   */
  async create(userId: string, userAgent?: string, passwordHash?: string): Promise<{ token: string; expiresAt: number }> {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    await db().tx(async (q) => {
      if (passwordHash !== undefined) {
        // FOR SHARE waits for a password change in flight, whose session cleanup then runs after this commits.
        const [u] = await q.query<{ password_hash: string; disabled: boolean }>("SELECT password_hash, disabled FROM users WHERE id = $1 FOR SHARE", [userId]);
        if (!u || u.disabled || u.password_hash !== passwordHash) throw new HttpError(401, "Wrong username or password");
      }
      await q.query("INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES ($1, $2, $3, $4, $3, $5)", [
        hashToken(token),
        userId,
        now,
        expiresAt,
        userAgent?.slice(0, 300) ?? null,
      ]);
    });
    // Opportunistic cleanup.
    await db().query("DELETE FROM sessions WHERE expires_at < $1", [now]).catch(() => undefined);
    return { token, expiresAt };
  },

  /** The user behind a session token, or null. Slides the expiry (at most every few minutes). */
  async resolve(token: string): Promise<{ user: UserRow; sessionId: string; renewed?: number } | null> {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const id = hashToken(token);
    const now = Date.now();
    const rows = await db().query<UserRow & { s_expires_at: number; s_last_seen_at: number }>(
      `SELECT u.*, s.expires_at AS s_expires_at, s.last_seen_at AS s_last_seen_at
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row || Number(row.s_expires_at) < now || row.disabled) return null;
    let renewed: number | undefined;
    if (now - Number(row.s_last_seen_at) > TOUCH_EVERY_MS) {
      renewed = now + SESSION_TTL_MS;
      await db().query("UPDATE sessions SET last_seen_at = $2, expires_at = $3 WHERE id = $1", [id, now, renewed]);
    }
    return { user: row, sessionId: id, renewed };
  },

  async remove(token: string): Promise<void> {
    await db().query("DELETE FROM sessions WHERE id = $1", [hashToken(token)]);
  },
};
