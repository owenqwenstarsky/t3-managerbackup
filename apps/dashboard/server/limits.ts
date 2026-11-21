/**
 * Usage limits per user, the way Claude and ChatGPT subscriptions do it:
 *
 * - Two windows: a 5-hour session and a week. Each opens at the user's first
 *   request after the previous one ended, so a quiet user's clock isn't
 *   running.
 * - Limits are a cost budget (micro-dollars, priced with Settings → Pricing).
 *   Users only see a percentage and the reset time.
 * - The global policy sets the default. Per-user overrides replace it, or make
 *   someone unlimited. Admins are unlimited unless an override says otherwise.
 * - An admin can reset a window by hand: it closes, and the next request opens
 *   a fresh one. Requests that started before the reset don't count towards it.
 * - A request counts towards the window it started in. A long request that
 *   started before the current window opened, and after the previous one
 *   ended, was really the first: the window moves back to start with it.
 *   One that started in an earlier window, or before a reset, doesn't count.
 * - While a user is over either limit, their environments' proxy keys, and
 *   their developer API keys' proxy keys, are blocked in the proxy until the
 *   window resets (see meter.ts, pushBlocks).
 */
import { createHash } from "node:crypto";
import { userKeys } from "./apikeys.js";
import { MODEL_KEY_ENV, modelKeys } from "./modelkeys.js";
import { db, type Queryable } from "./db.js";
import { HttpError } from "./httperror.js";
import { settings } from "./settings.js";
import type { LimitPolicy, UsageWindowKind, UsageWindowView, UserUsage } from "./shared/types.js";
import { audit, directory, type UserRow } from "./users.js";

export const WINDOW_MS: Record<UsageWindowKind, number> = { "5h": 5 * 3600_000, week: 7 * 24 * 3600_000 };
export const WINDOW_KINDS: UsageWindowKind[] = ["5h", "week"];
const WINDOW_NAMES: Record<UsageWindowKind, string> = { "5h": "5-hour", week: "weekly" };

/** First 16 hex characters of sha256(key): how the proxy identifies a client key. */
export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key.trim()).digest("hex").slice(0, 16);
}

// --- policy ------------------------------------------------------------------

interface PolicyRow {
  enabled: boolean;
  limit_5h_micros: number | null;
  limit_week_micros: number | null;
  updated_at: number;
}

export async function getPolicy(q: Queryable = db()): Promise<LimitPolicy> {
  const [row] = await q.query<PolicyRow>("SELECT enabled, limit_5h_micros, limit_week_micros, updated_at FROM limit_policy WHERE id = 1");
  return {
    enabled: !!row?.enabled,
    fiveHourMicros: row?.limit_5h_micros ?? null,
    weeklyMicros: row?.limit_week_micros ?? null,
    updatedAt: Number(row?.updated_at ?? 0),
  };
}

export function validateMicros(v: number | null): void {
  if (v !== null && (!Number.isSafeInteger(v) || v < 0)) throw new HttpError(400, "Limits must be zero or more");
}

export async function setPolicy(q: Queryable, p: Omit<LimitPolicy, "updatedAt">, actor: string | null): Promise<LimitPolicy> {
  validateMicros(p.fiveHourMicros);
  validateMicros(p.weeklyMicros);
  await q.query("UPDATE limit_policy SET enabled = $1, limit_5h_micros = $2, limit_week_micros = $3, updated_at = $4 WHERE id = 1", [
    p.enabled,
    p.fiveHourMicros,
    p.weeklyMicros,
    Date.now(),
  ]);
  await audit(q, actor, "limits.policy", null, p);
  return getPolicy(q);
}

type LimitUser = Pick<UserRow, "role" | "unlimited" | "limit_5h_micros" | "limit_week_micros">;

/** The limit (micro-dollars) that applies to a user for each window; null = none. */
export function effectiveLimits(user: LimitUser, policy: LimitPolicy): Record<UsageWindowKind, number | null> {
  if (user.unlimited) return { "5h": null, week: null };
  const override = { "5h": user.limit_5h_micros, week: user.limit_week_micros };
  const out = { "5h": null, week: null } as Record<UsageWindowKind, number | null>;
  for (const kind of WINDOW_KINDS) {
    const own = override[kind];
    if (own !== null && own !== undefined) out[kind] = Number(own);
    // Admins aren't limited by the global policy, only by their own override.
    else if (policy.enabled && user.role !== "admin") out[kind] = kind === "5h" ? policy.fiveHourMicros : policy.weeklyMicros;
  }
  return out;
}

// --- windows -------------------------------------------------------------------

export interface WindowRow {
  user_id: string;
  kind: UsageWindowKind;
  started_at: number;
  resets_at: number;
  used_micros: number;
  floor_at: number;
}

type WindowState = Pick<WindowRow, "started_at" | "resets_at" | "used_micros" | "floor_at">;

/**
 * Adds one charge (a request that started at `ts`) to a window, opening a
 * new one if there's none or the old one has ended. Pure: returns the new
 * state. See the top of this file for requests that started early.
 */
export function chargeWindow(win: WindowState | undefined, kind: UsageWindowKind, ts: number, micros: number): WindowState {
  const len = WINDOW_MS[kind];
  if (!win) return { started_at: ts, resets_at: ts + len, used_micros: micros, floor_at: 0 };
  const w = { started_at: Number(win.started_at), resets_at: Number(win.resets_at), used_micros: Number(win.used_micros), floor_at: Number(win.floor_at ?? 0) };
  if (ts >= w.resets_at) return { started_at: ts, resets_at: ts + len, used_micros: micros, floor_at: w.resets_at };
  if (ts >= w.started_at) return { ...w, used_micros: w.used_micros + micros };
  if (ts >= w.floor_at) return { ...w, started_at: ts, resets_at: ts + len, used_micros: w.used_micros + micros };
  return w;
}

/** A window as people see it: an ended window counts as empty. */
export function windowView(kind: UsageWindowKind, win: WindowRow | undefined, limit: number | null, now: number): UsageWindowView {
  const live = win && now < Number(win.resets_at) ? win : undefined;
  const used = live ? Number(live.used_micros) : 0;
  return {
    kind,
    usedMicros: used,
    limitMicros: limit,
    startedAt: live ? Number(live.started_at) : undefined,
    resetsAt: live ? Number(live.resets_at) : undefined,
    percent: limit === null ? null : limit === 0 ? 100 : Math.min(100, (used / limit) * 100),
    limited: limit !== null && used >= limit,
  };
}

/**
 * Closes windows now, so the next request opens fresh ones. The closed
 * window stays as an empty one that ended now, with its floor at now:
 * requests from before the reset that the meter hasn't counted yet don't
 * count (see chargeWindow).
 */
export async function resetWindows(userId: string, kinds: UsageWindowKind[], actor: string | null, now = Date.now()): Promise<void> {
  // Not a uuid: Postgres would fail the query (a 500) instead of finding no one.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) throw new HttpError(404, "No such user");
  await db().tx(async (q) => {
    // The user row lock orders this with the meter's charges for the same user.
    const [u] = await q.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
    if (!u) throw new HttpError(404, "No such user");
    for (const kind of kinds) {
      await q.query(
        `INSERT INTO usage_windows (user_id, kind, started_at, resets_at, used_micros, floor_at) VALUES ($1, $2, $3, $3, 0, $3)
         ON CONFLICT (user_id, kind) DO UPDATE SET started_at = EXCLUDED.started_at, resets_at = EXCLUDED.resets_at, used_micros = 0, floor_at = EXCLUDED.floor_at`,
        [userId, kind, now],
      );
    }
    await audit(q, actor, "limits.reset", userId, { windows: kinds });
  });
}

// --- usage views -------------------------------------------------------------------

/** Each user's windows and limits, plus their spend per environment in the current week. */
export async function usageFor(userIds: string[] | "all", now = Date.now()): Promise<UserUsage[]> {
  const q = db();
  const [policy, users, windows] = await Promise.all([
    getPolicy(q),
    userIds === "all" ? q.query<UserRow>("SELECT * FROM users") : q.query<UserRow>("SELECT * FROM users WHERE id = ANY($1::uuid[])", [userIds]),
    userIds === "all" ? q.query<WindowRow>("SELECT * FROM usage_windows") : q.query<WindowRow>("SELECT * FROM usage_windows WHERE user_id = ANY($1::uuid[])", [userIds]),
  ]);
  // Per-environment spend in each user's current weekly window (none when no window is open).
  const byEnv = await q.query<{ user_id: string; env_name: string; micros: number }>(
    `SELECT c.user_id, c.env_name, sum(c.cost_micros)::bigint AS micros FROM usage_charges c
     JOIN usage_windows w ON w.user_id = c.user_id AND w.kind = 'week' AND w.resets_at > $1 AND c.ts >= w.started_at AND c.ts < w.resets_at
     ${userIds === "all" ? "" : "WHERE c.user_id = ANY($2::uuid[])"}
     GROUP BY c.user_id, c.env_name`,
    userIds === "all" ? [now] : [now, userIds],
  );
  return users.map((u) => {
    const limits = effectiveLimits(u, policy);
    const mine = (k: UsageWindowKind) => windows.find((w) => w.user_id === u.id && w.kind === k);
    const fiveHour = windowView("5h", mine("5h"), limits["5h"], now);
    const weekly = windowView("week", mine("week"), limits.week, now);
    const envRows = byEnv.filter((r) => r.user_id === u.id);
    const total = envRows.reduce((s, r) => s + Number(r.micros), 0);
    return {
      userId: u.id,
      unlimited: limits["5h"] === null && limits.week === null,
      fiveHour,
      weekly,
      limited: fiveHour.limited || weekly.limited,
      envs: envRows
        .map((r) => ({ env: r.env_name, micros: Number(r.micros), share: total ? Number(r.micros) / total : 0 }))
        .sort((a, b) => b.micros - a.micros),
    };
  });
}

/** What a user (not an admin) sees: percentages and reset times, no dollars. */
export function withoutMoney(u: UserUsage): UserUsage {
  const strip = (w: UsageWindowView): UsageWindowView => ({ ...w, usedMicros: 0, limitMicros: null });
  return { ...u, fiveHour: strip(u.fiveHour), weekly: strip(u.weekly), envs: u.envs.map((e) => ({ ...e, micros: 0 })) };
}

// --- blocks -------------------------------------------------------------------

export interface Block {
  key: string;
  message: string;
  until: number | null;
}

export function blockMessage(kind: UsageWindowKind, resetsAt: number | null): string {
  if (resetsAt === null) return `T3 Manager usage limit reached (${WINDOW_NAMES[kind]}): your limit is zero. Ask an admin to raise it.`;
  return `T3 Manager usage limit reached (${WINDOW_NAMES[kind]}). Resets ${new Date(resetsAt).toISOString()}. Ask an admin if you need it reset sooner.`;
}

/**
 * The proxy block list: every key of a user who's over a limit (until that
 * window resets; the later one if both are over; for good with a zero
 * limit), and of disabled users.
 */
export function computeBlocks(input: {
  users: UserUsage[];
  disabled: Set<string>;
  envKeys: { env: string; key: string }[];
  ownerOf: (env: string) => string | undefined;
  /** Users' developer API keys' proxy client keys. */
  apiKeys?: ApiClientKey[];
}): Block[] {
  const usage = new Map(input.users.map((u) => [u.userId, u]));
  const blocks: Block[] = [];
  const keys = [
    ...input.envKeys.map(({ env, key }) => ({ key, owner: input.ownerOf(env) })),
    ...(input.apiKeys ?? []).map(({ key, userId }) => ({ key, owner: userId })),
  ];
  for (const { key, owner } of keys) {
    if (!owner) continue;
    if (input.disabled.has(owner)) {
      blocks.push({ key: keyFingerprint(key), message: "This T3 Manager account is disabled. Ask an admin.", until: null });
      continue;
    }
    const u = usage.get(owner);
    if (!u?.limited) continue;
    const over = [u.fiveHour, u.weekly].filter((w) => w.limited);
    // Over with no window open: a zero limit, which blocks until it's raised.
    const zero = over.find((w) => !w.resetsAt);
    if (zero) {
      blocks.push({ key: keyFingerprint(key), message: blockMessage(zero.kind, null), until: null });
      continue;
    }
    if (!over.length) continue;
    const last = over.reduce((a, b) => (b.resetsAt! > a.resetsAt! ? b : a));
    blocks.push({ key: keyFingerprint(key), message: blockMessage(last.kind, last.resetsAt!), until: last.resetsAt! });
  }
  return blocks.sort((a, b) => a.key.localeCompare(b.key));
}

/** Environments with a proxy key, from settings.json. */
export function envKeys(): { env: string; key: string }[] {
  return Object.entries(settings.raw.envs).flatMap(([env, r]) => (r.proxyKey ? [{ env, key: r.proxyKey }] : []));
}

/** A user API key's proxy client key: its usage is charged to `userId`, under the name `env` ("api:<key name>"). */
export interface ApiClientKey {
  key: string;
  userId: string;
  env: string;
}

/**
 * Every user API key's proxy client key, from the in-memory mirror, recently
 * revoked ones included (their requests may still be running), and each
 * person's dashboard model key. Throws until both have loaded, so the meter
 * doesn't read (and skip for good) requests whose key it doesn't know yet.
 */
export function apiClientKeys(): ApiClientKey[] {
  if (!userKeys.loaded()) throw new Error("User API keys aren't loaded yet");
  if (!modelKeys.loaded()) throw new Error("Users' model keys aren't loaded yet");
  return [
    ...userKeys.attribution().map((k) => ({ key: k.proxyKey, userId: k.userId, env: `api:${k.name}` })),
    // The dashboard's own model calls for a person (the small model, modelkeys.ts).
    ...modelKeys.all().map((k) => ({ key: k.key, userId: k.userId, env: MODEL_KEY_ENV })),
  ];
}

export async function currentBlocks(now = Date.now()): Promise<Block[]> {
  const users = await usageFor("all", now);
  const disabled = new Set(directory.users().filter((u) => u.disabled).map((u) => u.id));
  return computeBlocks({ users, disabled, envKeys: envKeys(), ownerOf: (env) => directory.ownerOf(env)?.id, apiKeys: apiClientKeys() });
}
