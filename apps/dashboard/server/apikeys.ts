/**
 * Developer API keys. A key is `t3mk_<43 base64url chars>`; only its sha256
 * is stored, and the raw key is shown once, when it's created.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { validateEnvName } from "./logic.js";
import { settings } from "./settings.js";
import type { CreatedApiKey, PublicApiKey } from "./shared/types.js";

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** sha256 hex of the key */
  hash: string;
  hint: string;
  envs: "*" | string[];
  createdAt: number;
  lastUsedAt?: number;
}

export const API_KEY_PREFIX = "t3mk_";
export const MAX_API_KEYS = 50;
const KEY_PATTERN = /^t3mk_[A-Za-z0-9_-]{43}$/;

export function newApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function looksLikeApiKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** Finds the record for `key`, comparing every hash in constant time. */
export function findApiKey(records: readonly ApiKeyRecord[], key: string): ApiKeyRecord | undefined {
  if (!looksLikeApiKey(key)) return undefined;
  const h = Buffer.from(hashApiKey(key), "hex");
  let found: ApiKeyRecord | undefined;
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

export function validateApiKeyInput(input: { name: string; envs: "*" | string[] }): string | null {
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
  return null;
}

export function publicApiKey(r: ApiKeyRecord): PublicApiKey {
  return { id: r.id, name: r.name, hint: r.hint, envs: r.envs, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt };
}

const TOUCH_INTERVAL_MS = 60_000;

export const apiKeys = {
  list(): PublicApiKey[] {
    return settings.raw.apiKeys.map(publicApiKey).sort((a, b) => b.createdAt - a.createdAt);
  },

  /** Returns the key once; it can't be read back later. */
  create(input: { name: string; envs: "*" | string[] }): CreatedApiKey | string {
    const invalid = validateApiKeyInput(input);
    if (invalid) return invalid;
    if (settings.raw.apiKeys.length >= MAX_API_KEYS) return `You can have at most ${MAX_API_KEYS} keys. Revoke one first.`;
    const key = newApiKey();
    const record: ApiKeyRecord = {
      id: randomUUID(),
      name: input.name.trim(),
      hash: hashApiKey(key),
      hint: key.slice(-4),
      envs: input.envs === "*" ? "*" : [...new Set(input.envs)].sort(),
      createdAt: Date.now(),
    };
    settings.update({ apiKeys: [...settings.raw.apiKeys, record] });
    return { key, apiKey: publicApiKey(record) };
  },

  revoke(id: string): boolean {
    const next = settings.raw.apiKeys.filter((k) => k.id !== id);
    if (next.length === settings.raw.apiKeys.length) return false;
    settings.update({ apiKeys: next });
    return true;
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
      settings.update({ apiKeys: settings.raw.apiKeys.map((k) => (k.id === found.id ? { ...k, lastUsedAt: now } : k)) });
    }
    return found;
  },
};
