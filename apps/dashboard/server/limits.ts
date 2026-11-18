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
 *   a fresh one.
 * - While a user is over either limit, their environments' proxy keys are
 *   blocked in the proxy until the window resets (see meter.ts, pushBlocks).
 */
import { createHash } from "node:crypto";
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
}

/**
 * Adds one charge to a window, opening a new one if there's none or the old
 * one has ended. Pure: returns the new state.
 */
export function chargeWindow(win: Pick<WindowRow, "started_at" | "resets_at" | "used_micros"> | undefined, kind: UsageWindowKind, ts: number, micros: number) {
  if (!win || ts >= Number(win.resets_at)) return { started_at: ts, resets_at: ts + WINDOW_MS[kind], used_micros: micros };
  return { started_at: Number(win.started_at), resets_at: Number(win.resets_at), used_micros: Number(win.used_micros) + micros };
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

/** Closes windows now, so the next request opens fresh ones. */
export async function resetWindows(userId: string, kinds: UsageWindowKind[], actor: string): Promise<void> {
  await db().tx(async (q) => {
    const [u] = await q.query("SELECT 1 FROM users WHERE id = $1", [userId]);
    if (!u) throw new HttpError(404, "No such user");
    await q.query("DELETE FROM usage_windows WHERE user_id = $1 AND kind = ANY($2::text[])", [userId, kinds]);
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
  // Per-environment spend since the start of each user's weekly window (or the last 7 days).
  const since = now - WINDOW_MS.week;
  const byEnv = await q.query<{ user_id: string; env_name: string; micros: number; first_ts: number }>(
    `SELECT user_id, env_name, sum(cost_micros)::bigint AS micros, min(ts) AS first_ts FROM usage_charges
     WHERE ts >= $1 AND user_id IS NOT NULL ${userIds === "all" ? "" : "AND user_id = ANY($2::uuid[])"}
     GROUP BY user_id, env_name`,
    userIds === "all" ? [since] : [since, userIds],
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

export function blockMessage(kind: UsageWindowKind, resetsAt: number): string {
  return `T3 Manager usage limit reached (${WINDOW_NAMES[kind]}). Resets ${new Date(resetsAt).toISOString()}. Ask an admin if you need it reset sooner.`;
}

/**
 * The proxy block list: every key of a user who's over a limit (until that
 * window resets; the later one if both are over), and of disabled users.
 */
export function computeBlocks(input: {
  users: UserUsage[];
  disabled: Set<string>;
  envKeys: { env: string; key: string }[];
  ownerOf: (env: string) => string | undefined;
}): Block[] {
  const usage = new Map(input.users.map((u) => [u.userId, u]));
  const blocks: Block[] = [];
  for (const { env, key } of input.envKeys) {
    const owner = input.ownerOf(env);
    if (!owner) continue;
    if (input.disabled.has(owner)) {
      blocks.push({ key: keyFingerprint(key), message: "This T3 Manager account is disabled. Ask an admin.", until: null });
      continue;
    }
    const u = usage.get(owner);
    if (!u?.limited) continue;
    const over = [u.fiveHour, u.weekly].filter((w) => w.limited && w.resetsAt);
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

export async function currentBlocks(now = Date.now()): Promise<Block[]> {
  const users = await usageFor("all", now);
  const disabled = new Set(directory.users().filter((u) => u.disabled).map((u) => u.id));
  return computeBlocks({ users, disabled, envKeys: envKeys(), ownerOf: (env) => directory.ownerOf(env)?.id });
}
