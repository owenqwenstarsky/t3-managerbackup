/**
 * Pool limits for T3 Code in environments (`/api/env/cliproxy`).
 *
 * T3 Code can read subscription limits from a CLIProxyAPI hub (its
 * "usage limit sources", kind `cliproxy`): it lists accounts with
 * `GET v0/management/auth-files`, then asks the hub to call each provider's
 * usage endpoint with `POST v0/management/api-call`. This speaks just enough
 * of that protocol to show the proxy pool's real limits in T3 Code's
 * Usage → Limits tab.
 *
 * - Authenticated with the environment's own proxy client key, never the
 *   session cookie or the proxy's management key.
 * - `api-call` is an allow-list answered from the dashboard's limit data. It
 *   never forwards anything upstream, so the pool's tokens stay in the proxy.
 * - Environments may redeem a pool account's banked Codex reset and clear its
 *   cooldown, as the dashboard's Accounts page can.
 * - Google Antigravity accounts are answered in the quota-summary shape T3
 *   Code's Antigravity reader decodes; T3 Code shows them as Antigravity pool
 *   accounts (Gemini CLI spends them).
 * - When the environment's owner has T3 Manager usage limits, a first entry,
 *   "T3 Manager plan", shows their own 5-hour and weekly use, in the same
 *   shape as a Claude account's usage.
 */
import { envKeyAuth } from "./envauth.js";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Account, AccountLimits, LimitWindow, LimitsResponse, UserUsage } from "./shared/types.js";

export interface EnvLimitsDeps {
  /** Every environment's proxy client key. */
  envKeys(): { env: string; key: string }[];
  limits(): Promise<LimitsResponse>;
  accounts(): Promise<Account[]>;
  consumeResetCredit(authId: string): Promise<AccountLimits>;
  resetCooldown(authIndex: string): Promise<void>;
  /** The environment owner's own limits, if they have any. */
  planFor?(env: string): Promise<UserUsage | null>;
  /** How long one joined snapshot is reused. Default 15 s. */
  cacheMs?: number;
  now?: () => number;
}

type Env = { Variables: { env: string } };

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const CODEX_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
export const CODEX_CONSUME_URL = `${CODEX_CREDITS_URL}/consume`;
export const ANTIGRAVITY_SUMMARY_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
/** T3 Code's Antigravity reader requires a project id; the pool's stay in the proxy. */
export const ANTIGRAVITY_PROJECT = "t3m-pool";

/** Providers T3 Code's hub reader understands, keyed the way the proxy names them. */
const PROVIDERS = new Set(["claude", "codex", "antigravity"]);
/** The provider each allowed usage URL belongs to. */
const URL_PROVIDER = new Map([
  [CLAUDE_USAGE_URL, "claude"],
  [CODEX_USAGE_URL, "codex"],
  [CODEX_CREDITS_URL, "codex"],
  [CODEX_CONSUME_URL, "codex"],
  [ANTIGRAVITY_SUMMARY_URL, "antigravity"],
]);
/** Banked resets reported only as a count get a placeholder expiry this far out. */
const SYNTHETIC_CREDIT_MS = 30 * 24 * 3600_000;

/** The owner's own T3 Manager limits appear as this account. */
export const PLAN_INDEX = "t3m-plan";
export const PLAN_ID = "t3m-plan";
export const PLAN_LABEL = "T3 Manager plan";

/** A user's T3 Manager windows as the proxy reports an account's limits. */
export function planLimits(u: UserUsage): AccountLimits {
  const win = (w: UserUsage["fiveHour"], id: string, label: string, seconds: number): LimitWindow => ({
    id,
    label,
    used_percent: w.percent ?? 0,
    resets_at: w.resetsAt ? new Date(w.resetsAt).toISOString() : undefined,
    window_seconds: seconds,
  });
  const windows: LimitWindow[] = [];
  if (u.fiveHour.percent !== null) windows.push(win(u.fiveHour, "5h", "5-hour", 5 * 3600));
  if (u.weekly.percent !== null) windows.push(win(u.weekly, "7d", "weekly", 7 * 86400));
  return {
    auth_id: PLAN_ID,
    auth_index: PLAN_INDEX,
    provider: "claude",
    source: "live",
    observed_at: new Date().toISOString(),
    limit_reached: u.limited,
    windows,
  };
}

interface PoolAccount {
  limits: AccountLimits;
  account?: Account;
  /** The auth_index T3 Code sends back; the proxy's when known. */
  index: string;
}

interface Snapshot {
  at: number;
  accounts: PoolAccount[];
}

const epochSeconds = (iso?: string): number | null => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

/** A provider usage response body the way T3 Code's hub reader decodes it. */
export function claudeUsageBody(l: AccountLimits): unknown {
  const win = (w: LimitWindow | undefined) => (w ? { utilization: w.used_percent, resets_at: w.resets_at ?? null } : null);
  const byId = new Map(l.windows.map((w) => [w.id, w]));
  const scoped = l.windows
    .filter((w) => w.id.startsWith("7d_"))
    .map((w) => ({
      kind: "weekly_scoped",
      percent: w.used_percent,
      resets_at: w.resets_at ?? null,
      scope: { model: { display_name: w.label.replace(/^weekly\s*·\s*/i, "").trim() || w.id.slice(3) } },
    }));
  const extra = l.extra_usage;
  return {
    five_hour: win(byId.get("5h")),
    seven_day: win(byId.get("7d")),
    ...(scoped.length ? { limits: scoped } : {}),
    ...(extra
      ? {
          extra_usage: {
            is_enabled: extra.enabled,
            monthly_limit: extra.monthly_limit ?? null,
            used_credits: extra.used_credits ?? null,
            utilization: extra.used_percent ?? null,
          },
        }
      : {}),
  };
}

/**
 * Codex reports two positional windows. The proxy names them by length (5h,
 * 7d, …) and adds scoped extras as `<scope>_<id>`, which T3 Code can't place.
 */
export function codexUsageBody(l: AccountLimits): unknown {
  const plain = l.windows.filter((w) => !w.id.includes("_"));
  const seconds = (w: LimitWindow) => w.window_seconds ?? (w.id === "5h" ? 5 * 3600 : w.id === "7d" ? 7 * 86400 : Number.MAX_SAFE_INTEGER);
  const sorted = [...plain].sort((a, b) => seconds(a) - seconds(b));
  const win = (w: LimitWindow | undefined) =>
    w
      ? {
          used_percent: w.used_percent,
          reset_at: epochSeconds(w.resets_at),
          ...(w.window_seconds ? { limit_window_seconds: w.window_seconds } : {}),
        }
      : null;
  return {
    ...(l.plan ? { plan_type: l.plan } : {}),
    rate_limit: sorted.length ? { primary_window: win(sorted[0]), secondary_window: win(sorted[1]) } : null,
  };
}

/**
 * The proxy turns Antigravity's quota buckets into windows: the plain Gemini
 * family's 5-hour and weekly buckets are `5h`/`7d`, other families are
 * prefixed (`argon_5h`, `3p_7d`), other windows keep their bucket id. This
 * rebuilds buckets T3 Code labels the same way (family from the bucket id or
 * group name, window from `window`).
 */
export function antigravityQuotaBody(l: AccountLimits): unknown {
  const prefixes: Record<string, string> = { argon: "gemini-argon-", carbon: "gemini-carbon-", "3p": "3p-" };
  const groups = l.windows.map((w) => {
    const [family, ...rest] = w.label.split(" · ");
    const name = rest.join(" · ").trim();
    const m = /^(?:(.+)_)?(5h|7d)$/.exec(w.id);
    const bucket: Record<string, unknown> = {
      remainingFraction: Math.max(0, Math.min(1, 1 - w.used_percent / 100)),
      ...(w.resets_at ? { resetTime: w.resets_at } : {}),
    };
    if (m) {
      const window = m[2] === "5h" ? "5h" : "weekly";
      const prefix = m[1] === undefined ? "gemini-" : (prefixes[m[1]] ?? `${m[1]}-`);
      Object.assign(bucket, { bucketId: `${prefix}${window}`, window });
    } else {
      Object.assign(bucket, { bucketId: w.id, ...(name ? { displayName: name } : {}) });
    }
    return { ...(family?.trim() ? { displayName: family.trim() } : {}), buckets: [bucket] };
  });
  return { groups };
}

export function codexCreditsBody(l: AccountLimits, now: number): unknown {
  const rc = l.reset_credits;
  if (!rc) return { credits: [] };
  const known = (rc.credits ?? []).filter((c) => c.id);
  const fallbackExpiry = new Date(now + SYNTHETIC_CREDIT_MS).toISOString();
  const credits = known.map((c) => ({
    id: c.id!,
    status: "available",
    reset_type: "codex_rate_limits",
    expires_at: c.expires_at ?? fallbackExpiry,
  }));
  // Count-only reports: the proxy redeems "the next one" regardless of id.
  for (let i = credits.length; i < rc.available; i++) {
    credits.push({ id: `t3m-pool-${i + 1}`, status: "available", reset_type: "codex_rate_limits", expires_at: fallbackExpiry });
  }
  return { credits };
}

export function createEnvLimitsApi(deps: EnvLimitsDeps): Hono<Env> {
  const api = new Hono<Env>();
  const now = deps.now ?? Date.now;
  const cacheMs = deps.cacheMs ?? 15_000;
  let snapshot: Snapshot | undefined;
  let loading: Promise<Snapshot> | undefined;

  const load = (): Promise<Snapshot> => {
    if (snapshot && now() - snapshot.at < cacheMs) return Promise.resolve(snapshot);
    loading ??= (async () => {
      const [limits, accounts] = await Promise.all([deps.limits(), deps.accounts().catch(() => [] as Account[])]);
      const byId = new Map(accounts.map((a) => [a.id, a]));
      const pool = limits.accounts
        .filter((l) => PROVIDERS.has(l.provider.toLowerCase()))
        .map((l) => ({ limits: l, account: byId.get(l.auth_id), index: l.auth_index || l.auth_id }));
      snapshot = { at: now(), accounts: pool };
      return snapshot;
    })().finally(() => {
      loading = undefined;
    });
    return loading;
  };
  const find = async (index: unknown): Promise<PoolAccount | undefined> =>
    typeof index === "string" && index ? (await load()).accounts.find((a) => a.index === index) : undefined;

  api.onError((err, c) => {
    const status = (err as { status?: number }).status;
    const code = typeof status === "number" && status >= 400 && status < 600 ? status : 500;
    if (code >= 500 && code !== 502 && code !== 503) console.error(err);
    return c.json({ error: code === 500 ? "Internal error" : err.message }, code as 500);
  });
  api.notFound((c) => c.json({ error: "Not found" }, 404));

  api.use("*", envKeyAuth(deps));
  // Environments are untrusted: these requests are a few hundred bytes.
  api.use("*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "Request is too large" }, 413) }));

  const plan = async (c: Context<Env>): Promise<AccountLimits | null> => {
    if (!deps.planFor) return null;
    const u = await deps.planFor(c.get("env")).catch(() => null);
    return u ? planLimits(u) : null;
  };

  api.get("/v0/management/auth-files", async (c) => {
    const [{ accounts }, mine] = await Promise.all([load(), plan(c)]);
    return c.json({
      files: [
        ...(mine ? [{ id: PLAN_ID, auth_index: PLAN_INDEX, provider: "claude", email: PLAN_LABEL, label: PLAN_LABEL, disabled: false }] : []),
        ...accounts.map(({ limits: l, account: a, index }) => ({
        id: l.auth_id,
        auth_index: index,
        provider: l.provider.toLowerCase(),
        ...(a?.email ? { email: a.email } : {}),
        disabled: !!a?.disabled,
        ...(l.plan ? { id_token: { chatgpt_plan_type: l.plan } } : {}),
        ...(l.provider.toLowerCase() === "antigravity" ? { project_id: ANTIGRAVITY_PROJECT } : {}),
        })),
      ],
    });
  });

  const reply = (c: Context, status: number, body: unknown) => c.json({ status_code: status, body: JSON.stringify(body) });

  api.post("/v0/management/api-call", async (c) => {
    const req = (await c.req.json().catch(() => null)) as { auth_index?: unknown; method?: unknown; url?: unknown } | null;
    if (!req || typeof req.url !== "string") return c.json({ error: "Send a JSON body with auth_index, method and url" }, 400);
    const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";
    const url = req.url.split("?")[0];
    const wants = URL_PROVIDER.get(url);
    if (!wants) return reply(c, 404, { error: "not available through T3 Manager" });

    if (req.auth_index === PLAN_INDEX) {
      const mine = await plan(c);
      if (!mine) return reply(c, 404, { error: "unknown account" });
      if (url !== CLAUDE_USAGE_URL || method !== "GET") return reply(c, 404, { error: "not available for the T3 Manager plan" });
      return reply(c, 200, claudeUsageBody(mine));
    }
    const acct = await find(req.auth_index);
    if (!acct) return reply(c, 404, { error: "unknown account" });
    const l = acct.limits;
    const provider = l.provider.toLowerCase();
    if (provider !== wants) return reply(c, 400, { error: `not a ${wants} account` });

    if (url === CODEX_CONSUME_URL) {
      if (method !== "POST") return reply(c, 405, { error: "POST only" });
      try {
        await deps.consumeResetCredit(l.auth_id);
      } catch (e) {
        if ((e as { status?: number }).status === 409) return reply(c, 200, { code: "no_credit" });
        return reply(c, 502, { error: (e as Error).message });
      }
      snapshot = undefined;
      console.log(`env ${c.get("env")}: redeemed a banked Codex reset on ${l.auth_id}`);
      return reply(c, 200, { code: "reset" });
    }

    if (url === ANTIGRAVITY_SUMMARY_URL) {
      if (method !== "POST") return reply(c, 405, { error: "POST only" });
      if (l.windows.length === 0) return reply(c, l.error ? 502 : 503, { error: l.error ?? "no limits observed yet" });
      return reply(c, 200, antigravityQuotaBody(l));
    }
    if (method !== "GET") return reply(c, 405, { error: "GET only" });
    if (url === CODEX_CREDITS_URL) return reply(c, 200, codexCreditsBody(l, now()));
    // No readings at all: let T3 Code mark this account "couldn't check".
    if (l.windows.length === 0) return reply(c, l.error ? 502 : 503, { error: l.error ?? "no limits observed yet" });
    return reply(c, 200, provider === "claude" ? claudeUsageBody(l) : codexUsageBody(l));
  });

  api.post("/v0/management/reset-quota", async (c) => {
    const req = (await c.req.json().catch(() => null)) as { auth_index?: unknown } | null;
    const acct = await find(req?.auth_index);
    if (!acct) return c.json({ error: "unknown account" }, 404);
    if (!acct.account?.authIndex) return c.json({ error: "The proxy didn't report an index for this account" }, 409);
    await deps.resetCooldown(acct.account.authIndex);
    snapshot = undefined;
    return c.json({ ok: true });
  });

  return api;
}
