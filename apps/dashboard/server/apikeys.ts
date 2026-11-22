/**
 * Developer API keys. A key is `t3mk_<43 base64url chars>`; only its sha256
 * is stored, and the raw key is shown once, when it's created.
 *
 * - **Management keys** (admins, Settings) live in Postgres with encrypted
 *   proxy credentials. Keys made before scopes existed get
 *   LEGACY_SCOPES: what they could do then.
 * - **User keys** (each user, Account page) live in Postgres and are mirrored
 *   in memory. They only ever reach environments their user owns right now.
 *
 * Every key has its own client key for the model proxy (`proxyKey`), so its
 * model usage can be told apart: a user key's is charged to its user, a
 * management key's is only counted.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getSecret, putSecret } from "./secrets/store.js";
import { audit } from "./users.js";
import { db, type Queryable } from "./db.js";
import { HttpError } from "./httperror.js";
import { validateEnvName } from "./logic.js";
import { settings } from "./settings.js";
import { LEGACY_SCOPES, normalizeScopes, validateScopes, type ApiKeyKind, type Scope } from "./shared/scopes.js";
import type { CreatedApiKey, PublicApiKey } from "./shared/types.js";

/** A management key in the settings snapshot. */
export interface ApiKeyRecord {
  id: string;
  name: string;
  /** sha256 hex of the key */
  hash: string;
  hint: string;
  envs: "*" | string[];
  /** Missing on keys made before scopes: LEGACY_SCOPES. */
  scopes?: Scope[];
  /** Its client key in the model proxy; made on first use. */
  proxyKey?: string;
  /** The admin who made it (audit actor for what it does). */
  createdBy?: string;
  createdAt: number;
  lastUsedAt?: number;
}

/** A user key. */
export interface UserKeyRecord {
  id: string;
  userId: string;
  name: string;
  hash: string;
  hint: string;
  envs: "*" | string[];
  scopes: Scope[];
  proxyKey: string;
  createdAt: number;
  lastUsedAt?: number;
  /** Revoked keys don't authenticate, but stay for charging late usage (see REVOKED_KEY_RETENTION_MS). */
  revokedAt?: number;
}

/** How long a revoked user key's proxy key is still charged to its user: longer than any request runs. */
export const REVOKED_KEY_RETENTION_MS = 35 * 24 * 3600_000;

/** Who is calling the developer API. */
export interface ApiPrincipal {
  kind: ApiKeyKind;
  id: string;
  name: string;
  envs: "*" | string[];
  scopes: Scope[];
  /** User keys: their user. */
  userId?: string;
  /** Management keys: the admin who made it, if known. */
  createdBy?: string;
}

export const API_KEY_PREFIX = "t3mk_";
export const MAX_API_KEYS = 50;
export const MAX_USER_API_KEYS = 20;
const KEY_PATTERN = /^t3mk_[A-Za-z0-9_-]{43}$/;
const TOUCH_INTERVAL_MS = 60_000;

export function newApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function newProxyKey(): string {
  return `t3m-api-${randomBytes(24).toString("base64url")}`;
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function looksLikeApiKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** Finds the record for `key`, comparing every hash in constant time. */
export function findApiKey<R extends { hash: string }>(records: readonly R[], key: string): R | undefined {
  if (!looksLikeApiKey(key)) return undefined;
  const h = Buffer.from(hashApiKey(key), "hex");
  let found: R | undefined;
  for (const r of records) {
    const other = Buffer.from(r.hash, "hex");
    if (other.length === h.length && timingSafeEqual(other, h) && !found) found = r;
  }
  return found;
}

export function keyAllowsEnv(record: Pick<ApiKeyRecord, "envs">, env: string): boolean {
  return record.envs === "*" || record.envs.includes(env);
}

/** Parses the bearer token out of an Authorization header. */
export function bearerToken(header: string | undefined): string | undefined {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return m?.[1];
}

export interface ApiKeyInput {
  name: string;
  envs: "*" | string[];
  scopes?: string[];
}

export function validateApiKeyInput(input: ApiKeyInput, kind: ApiKeyKind = "management"): string | null {
  const name = input.name.trim();
  if (!name) return "Give the key a name.";
  if (name.length > 60) return "The name can be at most 60 characters.";
  if (input.envs !== "*") {
    if (input.envs.length === 0) return "Choose at least one environment, or all of them.";
    for (const e of input.envs) {
      const err = validateEnvName(e);
      if (err) return `${e}: ${err}`;
    }
  }
  if (input.scopes) return validateScopes(kind, input.scopes);
  return null;
}

const sortEnvs = (envs: "*" | string[]): "*" | string[] => (envs === "*" ? "*" : [...new Set(envs)].sort());

export function managementScopes(r: Pick<ApiKeyRecord, "scopes">): Scope[] {
  return r.scopes ? normalizeScopes("management", r.scopes) : LEGACY_SCOPES;
}

export function publicApiKey(r: ApiKeyRecord): PublicApiKey {
  return { id: r.id, kind: "management", name: r.name, hint: r.hint, envs: r.envs, scopes: managementScopes(r), createdAt: r.createdAt, lastUsedAt: r.lastUsedAt };
}

export function publicUserKey(r: UserKeyRecord, owner?: PublicApiKey["owner"]): PublicApiKey {
  return { id: r.id, kind: "user", name: r.name, hint: r.hint, envs: r.envs, scopes: r.scopes, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, ...(owner ? { owner } : {}) };
}

// --- management keys (Postgres) ------------------------------------------

export const apiKeys = {
  list(): PublicApiKey[] {
    return settings.raw.apiKeys.map(publicApiKey).sort((a, b) => b.createdAt - a.createdAt);
  },

  /** Returns the key once; it can't be read back later. */
  async create(input: ApiKeyInput, createdBy?: string): Promise<CreatedApiKey | string> {
    const invalid = validateApiKeyInput(input, "management");
    if (invalid) return invalid;
    if (settings.raw.apiKeys.length >= MAX_API_KEYS) return `You can have at most ${MAX_API_KEYS} keys. Revoke one first.`;
    const key = newApiKey();
    const record: ApiKeyRecord = {
      id: randomUUID(),
      name: input.name.trim(),
      hash: hashApiKey(key),
      hint: key.slice(-4),
      envs: sortEnvs(input.envs),
      scopes: input.scopes ? normalizeScopes("management", input.scopes) : LEGACY_SCOPES,
      proxyKey: newProxyKey(),
      ...(createdBy ? { createdBy } : {}),
      createdAt: Date.now(),
    };
    await settings.saveManagementKey(record);
    await audit(db(), createdBy ?? null, "apikey.create", record.id, { kind: "management", name: record.name });
    return { key, apiKey: publicApiKey(record) };
  },

  /** Renames a key or changes what it may do. */
  async update(id: string, patch: Partial<ApiKeyInput>): Promise<PublicApiKey | string> {
    const next = await settings.editManagementKey(id, (cur) => {
      const merged = { name: patch.name ?? cur.name, envs: patch.envs ?? cur.envs, scopes: patch.scopes ?? managementScopes(cur) };
      const invalid = validateApiKeyInput(merged, "management");
      if (invalid) return invalid;
      return { ...cur, name: merged.name.trim(), envs: sortEnvs(merged.envs), scopes: normalizeScopes("management", merged.scopes) };
    });
    if (!next) return "No such key";
    return typeof next === "string" ? next : publicApiKey(next);
  },

  /** Removes a key; returns it (for cleaning up its proxy key), or undefined. */
  async revoke(id: string, actor: string | null = null): Promise<ApiKeyRecord | undefined> {
    const found = settings.raw.apiKeys.find((k) => k.id === id);
    if (!found) return undefined;
    await settings.removeManagementKey(id);
    await audit(db(), actor, "apikey.revoke", id, { kind: "management" });
    return found;
  },

  active(id: string): boolean {
    return settings.raw.apiKeys.some((k) => k.id === id);
  },

  /** The record for a presented key, recording its use (at most once a minute). */
  authenticate(key: string): ApiKeyRecord | undefined {
    const found = findApiKey(settings.raw.apiKeys, key);
    if (!found) return undefined;
    const now = Date.now();
    if (!found.lastUsedAt || now - found.lastUsedAt > TOUCH_INTERVAL_MS) {
      found.lastUsedAt = now;
      void settings.touchManagementKey(found.id, now).catch((error) => console.warn("Could not save management key use", (error as Error).message));
    }
    return found;
  },

  /** The key's proxy client key, made and saved now for keys from before they had one. */
  async proxyKey(id: string): Promise<string | undefined> {
    const next = await settings.editManagementKey(id, (cur) => cur.proxyKey ? cur : { ...cur, proxyKey: newProxyKey() });
    return next && typeof next !== "string" ? next.proxyKey : undefined;
  },
};

// --- user keys (Postgres, mirrored in memory) -------------------------------------

interface UserKeyRow {
  id: string;
  user_id: string;
  name: string;
  hash: string;
  hint: string;
  envs: unknown;
  scopes: unknown;
  proxy_key: string | null;
  proxy_key_ref: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

async function fromRow(r: UserKeyRow, q: Queryable = db()): Promise<UserKeyRecord> {
  // jsonb arrives decoded (pg and PGlite both parse it).
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    hash: r.hash,
    hint: r.hint,
    envs: r.envs as "*" | string[],
    scopes: normalizeScopes("user", r.scopes as string[]),
    proxyKey: r.proxy_key_ref ? await getSecret(r.proxy_key_ref, q) : r.proxy_key!,
    createdAt: Number(r.created_at),
    lastUsedAt: r.last_used_at === null ? undefined : Number(r.last_used_at),
    ...(r.revoked_at === null || r.revoked_at === undefined ? {} : { revokedAt: Number(r.revoked_at) }),
  };
}

/** Every user key, revoked ones included (for charging); `active` is what authenticates. */
let cache: UserKeyRecord[] = [];
let active: UserKeyRecord[] = [];
let cacheLoaded = false;
let loadChain: Promise<void> = Promise.resolve();
const userKeyListeners: (() => void)[] = [];

export const userKeys = {
  /** Reloads the mirror. Runs one at a time, so an older read never overwrites a newer one. */
  async reload(q: Queryable = db()): Promise<void> {
    const run = loadChain.then(async () => {
      const rows = await q.query<UserKeyRow>("SELECT * FROM api_keys ORDER BY created_at DESC");
      cache = await Promise.all(rows.map((r) => fromRow(r,q)));
      active = cache.filter((k) => k.revokedAt === undefined);
      cacheLoaded = true;
      for (const l of userKeyListeners) l();
    });
    loadChain = run.catch(() => undefined);
    return run;
  },
  /** Called after each reload (e.g. to push usage-limit blocks for new proxy keys). */
  onChange(fn: () => void): void {
    userKeyListeners.push(fn);
  },
  /** Keys that work (not revoked). */
  all(): readonly UserKeyRecord[] {
    return active;
  },
  /** Every key whose usage is still charged to its user, revoked ones included. */
  attribution(): readonly UserKeyRecord[] {
    return cache;
  },
  /** False until the first load: the meter waits, so no request is read before its key is known. */
  loaded(): boolean {
    return cacheLoaded;
  },
  of(userId: string): UserKeyRecord[] {
    return active.filter((k) => k.userId === userId);
  },
  get(id: string): UserKeyRecord | undefined {
    return active.find((k) => k.id === id);
  },

  /**
   * Makes a key for a user. `ownedEnvs`: the environments they own, which a
   * chosen list must stay within.
   */
  async create(userId: string, input: ApiKeyInput, ownedEnvs: string[]): Promise<CreatedApiKey> {
    const invalid = validateApiKeyInput({ ...input, scopes: input.scopes ?? [] }, "user");
    if (invalid) throw new HttpError(400, invalid);
    const envs = sortEnvs(input.envs);
    if (envs !== "*") {
      const foreign = envs.filter((e) => !ownedEnvs.includes(e));
      if (foreign.length) throw new HttpError(400, `You don't own ${foreign.join(", ")}.`);
    }
    const key = newApiKey();
    const record: UserKeyRecord = {
      id: randomUUID(),
      userId,
      name: input.name.trim(),
      hash: hashApiKey(key),
      hint: key.slice(-4),
      envs,
      scopes: normalizeScopes("user", input.scopes ?? []),
      proxyKey: newProxyKey(),
      createdAt: Date.now(),
    };
    await db().tx(async (q) => {
      // Locks the user row, so two creates can't both pass the cap.
      const [u] = await q.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
      if (!u) throw new HttpError(404, "No such user");
      const [{ n }] = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
      if (Number(n) >= MAX_USER_API_KEYS) throw new HttpError(409, `You can have at most ${MAX_USER_API_KEYS} keys. Revoke one first.`);
      await q.query(
        `INSERT INTO api_keys (id, user_id, name, hash, hint, envs, scopes, proxy_key_ref, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [record.id, userId, record.name, record.hash, record.hint, JSON.stringify(record.envs), JSON.stringify(record.scopes), await putSecret(`apikey/${record.id}/proxyKey`,record.proxyKey,q), record.createdAt],
      );
    });
    await this.reload();
    await audit(db(), userId, "apikey.create", record.id, { kind: "user", name: record.name });
    return { key, apiKey: publicUserKey(record) };
  },

  /** Renames a key or changes what it may do. `userId`: only that user's key (null: any, for admins). */
  async update(id: string, userId: string | null, patch: Partial<ApiKeyInput>, ownedEnvs: string[]): Promise<PublicApiKey> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new HttpError(404, "No such key");
    // Merged with the row as it is now, under a lock, so concurrent edits can't undo each other.
    const next = await db().tx(async (q) => {
      const [row] = await q.query<UserKeyRow>("SELECT * FROM api_keys WHERE id = $1 AND revoked_at IS NULL FOR UPDATE", [id]);
      if (!row || (userId !== null && row.user_id !== userId)) throw new HttpError(404, "No such key");
      const cur = await fromRow(row,q);
      const merged = { name: patch.name ?? cur.name, envs: patch.envs ?? cur.envs, scopes: patch.scopes ?? cur.scopes };
      const invalid = validateApiKeyInput(merged, "user");
      if (invalid) throw new HttpError(400, invalid);
      const envs = sortEnvs(merged.envs);
      if (patch.envs && envs !== "*") {
        const foreign = envs.filter((e) => !ownedEnvs.includes(e));
        if (foreign.length) throw new HttpError(400, `You don't own ${foreign.join(", ")}.`);
      }
      const scopes = normalizeScopes("user", merged.scopes);
      await q.query("UPDATE api_keys SET name = $2, envs = $3, scopes = $4 WHERE id = $1", [id, merged.name.trim(), JSON.stringify(envs), JSON.stringify(scopes)]);
      return { ...cur, name: merged.name.trim(), envs, scopes };
    });
    await this.reload();
    return publicUserKey(next);
  },

  /**
   * Revokes a key: it stops authenticating at once, but its row stays for
   * REVOKED_KEY_RETENTION_MS, so usage the proxy reports later (requests still
   * running) is still charged. Returns it (for cleaning up its proxy key).
   * `userId`: only that user's key (null: any).
   */
  async revoke(id: string, userId: string | null, now = Date.now(), actor: string | null = userId): Promise<UserKeyRecord> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new HttpError(404, "No such key");
    const rows = await db().query<UserKeyRow>(
      "UPDATE api_keys SET revoked_at = $3 WHERE id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR user_id = $2::uuid) RETURNING *",
      [id, userId, now],
    );
    if (!rows.length) throw new HttpError(404, "No such key");
    await this.reload();
    await audit(db(), actor, "apikey.revoke", id, { kind: "user" });
    return fromRow(rows[0]);
  },

  /** Forgets keys revoked long ago. */
  async prune(now = Date.now()): Promise<void> {
    const rows = await db().query("DELETE FROM api_keys WHERE revoked_at < $1 RETURNING id", [now - REVOKED_KEY_RETENTION_MS]);
    if (rows.length) await this.reload();
  },

  /** The record for a presented key, recording its use (at most once a minute). */
  authenticate(key: string): UserKeyRecord | undefined {
    const found = findApiKey(active, key);
    if (!found) return undefined;
    const now = Date.now();
    if (!found.lastUsedAt || now - found.lastUsedAt > TOUCH_INTERVAL_MS) {
      found.lastUsedAt = now;
      void db()
        .query("UPDATE api_keys SET last_used_at = $2 WHERE id = $1", [found.id, now])
        .catch(() => undefined);
    }
    return found;
  },
};

/** For tests: replace the mirror without a database. */
export function setUserKeysForTest(records: UserKeyRecord[]): void {
  cache = records;
  active = records.filter((k) => k.revokedAt === undefined);
  cacheLoaded = true;
}

// --- principals ------------------------------------------------------------------------

export type UserState = "active" | "disabled" | "missing";
export type AuthResult = { ok: true; principal: ApiPrincipal } | { ok: false; error: string };

/**
 * Finds the key behind a presented token: management keys first, then user keys.
 * `userState`: whether a user exists and is enabled (from the directory).
 */
export function authenticateApiKey(token: string, userState: (id: string) => UserState): AuthResult | undefined {
  const m = apiKeys.authenticate(token);
  if (m) {
    return { ok: true, principal: { kind: "management", id: m.id, name: m.name, envs: m.envs, scopes: managementScopes(m), ...(m.createdBy ? { createdBy: m.createdBy } : {}) } };
  }
  const u = userKeys.authenticate(token);
  if (!u) return undefined;
  const state = userState(u.userId);
  if (state !== "active") return { ok: false, error: state === "disabled" ? "This T3 Manager account is disabled" : "Invalid API key" };
  return { ok: true, principal: { kind: "user", id: u.id, name: u.name, envs: u.envs, scopes: u.scopes, userId: u.userId } };
}

/** A key's principal as it is now (after edits), or undefined once revoked or its user is disabled or deleted. */
export function currentPrincipal(id: string, userState: (id: string) => UserState): ApiPrincipal | undefined {
  const m = settings.raw.apiKeys.find((k) => k.id === id);
  if (m) return { kind: "management", id: m.id, name: m.name, envs: m.envs, scopes: managementScopes(m), ...(m.createdBy ? { createdBy: m.createdBy } : {}) };
  const u = userKeys.get(id);
  if (!u || userState(u.userId) !== "active") return undefined;
  return { kind: "user", id: u.id, name: u.name, envs: u.envs, scopes: u.scopes, userId: u.userId };
}

/** False once a key was revoked, or its user disabled or deleted: open streams close. */
export function apiKeyActive(id: string, userState: (id: string) => UserState): boolean {
  if (apiKeys.active(id)) return true;
  const u = userKeys.get(id);
  return !!u && userState(u.userId) === "active";
}
