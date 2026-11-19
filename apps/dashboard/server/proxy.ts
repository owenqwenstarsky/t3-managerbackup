import { config } from "./config.js";
import type { Account, AccountLimits, LimitsResponse } from "./shared/types.js";

export class ProxyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown, query?: Record<string, string | undefined>): Promise<T> {
  const url = new URL(path, config.proxyUrl);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${config.proxyManagementKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new ProxyError(`Model proxy unreachable at ${config.proxyUrl}: ${(e as Error).message}`, 503);
  }
  const text = await res.text();
  let data: unknown = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | undefined)?.error ?? `${res.status} ${res.statusText}`;
    throw new ProxyError(msg, res.status);
  }
  return data as T;
}

const M = "/v8/management";

export interface FeedEvent {
  seq: number;
  ts: number;
  id: string;
  key?: string;
  model?: string;
  input: number;
  output: number;
  cache_read?: number;
  cache_creation?: number;
  total: number;
  failed?: boolean;
}
export interface FeedPage {
  events: FeedEvent[];
  /** Opaque cursor: "<store id>.<sequence>". */
  next: string | number;
  more?: boolean;
}

// Key-list edits are read-modify-write; run them one at a time.
let keyLock: Promise<unknown> = Promise.resolve();
function withKeyLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = keyLock.then(fn, fn);
  keyLock = run.catch(() => undefined);
  return run;
}

interface RawCredential {
  id: string;
  auth_index?: string;
  name: string;
  provider?: string;
  type?: string;
  label?: string;
  email?: string;
  status?: string;
  status_message?: string;
  disabled?: boolean;
  unavailable?: boolean;
  requires_sign_in?: boolean;
  quota_blocked?: boolean;
  next_retry_after?: string;
  last_refresh?: string;
  access_token_expires_at?: string;
  account_type?: string;
  success?: number;
  failed?: number;
  recent_requests?: { time: string; success: number; failed: number }[];
}

export const proxy = {
  async health(): Promise<{ ok: boolean }> {
    const res = await fetch(new URL("/t3/v1/health", config.proxyUrl), { signal: AbortSignal.timeout(5000) });
    return (await res.json()) as { ok: boolean };
  },

  // --- client keys -------------------------------------------------------------
  async listKeys(): Promise<string[]> {
    const data = await call<string[] | { "api-keys"?: string[] }>("GET", `${M}/config/access/api-keys`);
    return Array.isArray(data) ? data : (data["api-keys"] ?? []);
  },
  async setKeys(keys: string[]): Promise<void> {
    await call("PUT", `${M}/config/access/api-keys`, keys);
  },
  /** Adds a client key and labels it in usage statistics. `env`: the environment it belongs to ("" for none). */
  async addKey(key: string, label: string, env = label): Promise<string> {
    await withKeyLock(async () => {
      const keys = await this.listKeys();
      if (!keys.includes(key)) await this.setKeys([...keys, key]);
    });
    const saved = await call<{ key: string }>("PUT", "/t3/v1/keys/_", { api_key: key, label, env });
    return saved.key;
  },
  /** Removes a key but never the last one: an empty list makes the proxy open. */
  async removeKey(key: string): Promise<void> {
    await withKeyLock(async () => {
      const keys = await this.listKeys();
      const next = keys.filter((k) => k !== key);
      if (next.length === keys.length) return;
      if (next.length === 0) throw new ProxyError("Refusing to remove the proxy's last client key", 409);
      await this.setKeys(next);
    });
  },

  // --- accounts ---------------------------------------------------------------
  async accounts(): Promise<Account[]> {
    const data = await call<{ files?: RawCredential[] }>("GET", `${M}/credentials`);
    return (data.files ?? []).map((f) => ({
      id: f.id,
      authIndex: f.auth_index || undefined,
      name: f.name,
      provider: (f.provider || f.type || "unknown").toLowerCase(),
      label: f.label || undefined,
      email: f.email || undefined,
      status: f.status ?? "unknown",
      statusMessage: f.status_message || undefined,
      disabled: !!f.disabled,
      unavailable: !!f.unavailable,
      requiresSignIn: !!f.requires_sign_in,
      quotaBlocked: !!f.quota_blocked,
      nextRetryAfter: f.next_retry_after || undefined,
      lastRefresh: f.last_refresh || undefined,
      accessTokenExpiresAt: f.access_token_expires_at || undefined,
      accountType: f.account_type || undefined,
      success: f.success ?? 0,
      failed: f.failed ?? 0,
      recent: f.recent_requests ?? [],
    }));
  },
  async setAccountDisabled(name: string, disabled: boolean): Promise<void> {
    await call("PATCH", `${M}/credentials/status`, { name, disabled });
  },
  async deleteAccount(name: string): Promise<void> {
    await call("DELETE", `${M}/credentials`, undefined, { name });
  },
  async refreshAccount(name: string): Promise<void> {
    await call("POST", `${M}/credentials/refresh`, { name });
  },
  async verifyAccount(name: string): Promise<unknown> {
    return call("POST", `${M}/credentials/verify`, { name });
  },
  /** Clears one credential's cooldown and per-model quota blocks. The proxy needs its auth_index. */
  async resetCooldown(authIndex: string): Promise<void> {
    await call("POST", `${M}/routing/cooldown/reset`, { auth_index: authIndex });
  },
  /** The proxy has no "reset all", so reset every account that has an index. */
  async resetAllCooldowns(): Promise<{ reset: number; failed: { name: string; error: string }[] }> {
    const accounts = await this.accounts();
    const targets = accounts.filter((a) => a.authIndex);
    const results = await Promise.allSettled(targets.map((a) => this.resetCooldown(a.authIndex!)));
    const failed: { name: string; error: string }[] = [];
    results.forEach((r, i) => {
      if (r.status === "rejected") failed.push({ name: targets[i].email || targets[i].name, error: (r.reason as Error)?.message ?? String(r.reason) });
    });
    return { reset: targets.length - failed.length, failed };
  },
  async routing(): Promise<{ strategy?: string }> {
    return call<{ strategy?: string }>("GET", `${M}/config/routing`).catch(() => ({}));
  },
  async setRoutingStrategy(strategy: string): Promise<void> {
    await call("PATCH", `${M}/config/routing`, { strategy });
  },

  // --- sign-in ----------------------------------------------------------------
  async oauthStart(provider: string): Promise<{ url: string; state: string }> {
    return call("GET", `${M}/oauth/auth-url`, undefined, { provider });
  },
  async oauthStatus(state: string): Promise<{ status: string; error?: string }> {
    return call("GET", `${M}/oauth/status`, undefined, { state });
  },
  async oauthCallback(body: { provider?: string; state?: string; code?: string; redirect_url?: string }): Promise<unknown> {
    return call("POST", `${M}/oauth/callback`, body);
  },
  async oauthCancel(state: string): Promise<void> {
    await call("DELETE", `${M}/oauth/session`, undefined, { state });
  },
  async deviceStart(): Promise<{ id: string; user_code: string; verification_url: string; expires_at: string }> {
    return call("POST", "/t3/v1/oauth/codex-device", {});
  },
  async deviceStatus(id: string): Promise<{ status: string; error?: string; email?: string }> {
    return call("GET", `/t3/v1/oauth/codex-device/${encodeURIComponent(id)}`);
  },
  async deviceCancel(id: string): Promise<void> {
    await call("DELETE", `/t3/v1/oauth/codex-device/${encodeURIComponent(id)}`);
  },

  // --- subscription limits (cached 5 min per account in the proxy) ------------
  async limits(opts: { refresh?: boolean; id?: string } = {}): Promise<LimitsResponse> {
    const data = await call<LimitsResponse>("GET", "/t3/v1/limits", undefined, {
      refresh: opts.refresh ? "1" : undefined,
      id: opts.id,
    });
    return { accounts: data.accounts ?? [], ttl_seconds: data.ttl_seconds ?? 300 };
  },

  /** Redeems one of a ChatGPT account's banked usage-limit resets; returns its fresh limits. */
  async consumeResetCredit(authId: string): Promise<AccountLimits> {
    return call<AccountLimits>("POST", `/t3/v1/limits/${encodeURIComponent(authId)}/reset-credit`, {});
  },

  // --- usage ------------------------------------------------------------------
  usage<T>(path: string, query: Record<string, string | undefined>): Promise<T> {
    return call<T>("GET", `/t3/v1/usage/${path}`, undefined, query);
  },
  async usageCsv(query: Record<string, string | undefined>): Promise<Response> {
    const url = new URL("/t3/v1/usage/export.csv", config.proxyUrl);
    for (const [k, v] of Object.entries(query)) if (v) url.searchParams.set(k, v);
    return fetch(url, { headers: { Authorization: `Bearer ${config.proxyManagementKey}` } });
  },
  /** Usage events in the order the proxy wrote them, after a cursor ("now": just the current head). */
  async feed(after: string, limit = 1000): Promise<FeedPage> {
    return call<FeedPage>("GET", "/t3/v1/usage/feed", undefined, { after, limit: String(limit) });
  },
  /** Replaces the proxy's usage-limit block list (key fingerprints). */
  async putBlocks(blocks: { key: string; message: string; until: number | null }[]): Promise<void> {
    await call("PUT", "/t3/v1/blocks", { blocks });
  },
  async keyLabels(): Promise<{ key: string; label: string; env?: string }[]> {
    const data = await call<{ keys: { key: string; label: string; env?: string }[] }>("GET", "/t3/v1/keys");
    return data.keys ?? [];
  },
};
