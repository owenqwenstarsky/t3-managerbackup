/**
 * The usage meter: reads the proxy's usage feed every few seconds, prices each
 * request, charges it to its environment's owner, or a developer API key's
 * user (usage_charges and their 5-hour and weekly windows), and keeps the
 * proxy's block list in line. Management keys' requests aren't charged.
 *
 * - The feed lists events in the order the proxy wrote them, after a cursor
 *   kept in meter_state, so every event is read once. Charges are keyed by
 *   event, so a replay (e.g. after a crash between steps) changes nothing.
 * - The first run starts at the feed's head: history isn't charged.
 * - Blocks are pushed after every batch that changed something, after any
 *   change to users, owners or limits, and every minute anyway (cheap; it
 *   also heals a proxy restart without its data volume).
 */
import { db, type Queryable } from "./db.js";
import { chargeWindow, computeBlocks, keyFingerprint, usageFor, WINDOW_KINDS, type ApiClientKey, type Block, type WindowRow } from "./limits.js";
import { Pricer } from "./pricing.js";
import type { FeedEvent, FeedPage } from "./proxy.js";
import type { MeterStatus, PriceRule, UsageWindowKind } from "./shared/types.js";

export const CHARGE_RETENTION_MS = 35 * 24 * 3600_000;

export interface MeterDeps {
  feed(after: string, limit?: number): Promise<FeedPage>;
  putBlocks(blocks: Block[]): Promise<void>;
  /** Every environment's proxy key. */
  envKeys(): { env: string; key: string }[];
  /** Owner (user id) of an environment. */
  ownerOf(env: string): string | undefined;
  /** Users' developer API keys' proxy keys: charged to their user. May throw while they're unknown: the tick then waits. */
  apiKeys?(): ApiClientKey[];
  disabledUsers(): Set<string>;
  pricing(): PriceRule[];
  now?: () => number;
}

export interface Charge {
  eventId: string;
  userId: string | null;
  env: string;
  ts: number;
  model: string;
  micros: number;
  unpriced: boolean;
}

/** Who a proxy client key's usage is charged to, and the name it's filed under. */
export interface ChargeTarget {
  env: string;
  userId: string | null;
}

/**
 * Turns feed events into charges. Events from unknown keys (not an
 * environment's or a user API key's, e.g. management keys) are skipped.
 */
export function priceEvents(events: FeedEvent[], targets: Map<string, ChargeTarget>, pricer: Pricer): Charge[] {
  const out: Charge[] = [];
  for (const e of events) {
    const target = e.key ? targets.get(e.key) : undefined;
    if (!target) continue;
    const env = target.env;
    const model = e.model || "unknown";
    const cost = pricer.cost(model, { input: e.input ?? 0, output: e.output ?? 0, cache_read: e.cache_read ?? 0, cache_creation: e.cache_creation ?? 0 });
    out.push({
      eventId: `${e.ts}:${e.id}`,
      userId: target.userId,
      env,
      ts: e.ts,
      model,
      micros: cost === null ? 0 : Math.round(cost * 1e6),
      unpriced: cost === null && (e.total ?? 0) > 0,
    });
  }
  return out;
}

/**
 * Stores charges and updates windows, in the caller's transaction. Only
 * charges not seen before count. Returns how many were new.
 */
export async function applyCharges(q: Queryable, charges: Charge[]): Promise<number> {
  if (!charges.length) return 0;
  const fresh: Charge[] = [];
  for (const c of charges) {
    const rows = await q.query(
      `INSERT INTO usage_charges (event_id, user_id, env_name, ts, model, cost_micros, unpriced)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [c.eventId, c.userId, c.env, c.ts, c.model, c.micros, c.unpriced],
    );
    if (rows.length) fresh.push(c);
  }
  const byUser = new Map<string, Charge[]>();
  for (const c of fresh) {
    if (!c.userId) continue;
    const list = byUser.get(c.userId) ?? [];
    list.push(c);
    byUser.set(c.userId, list);
  }
  for (const [userId, list] of byUser) {
    // Users deleted meanwhile have no row to charge. The lock orders this with resets (limits.ts).
    const [exists] = await q.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
    if (!exists) continue;
    const current = await q.query<WindowRow>("SELECT * FROM usage_windows WHERE user_id = $1 FOR UPDATE", [userId]);
    for (const kind of WINDOW_KINDS) {
      let win: Parameters<typeof chargeWindow>[0] = current.find((w) => w.kind === kind);
      // Oldest first, so the request that opened a window starts it.
      for (const c of [...list].sort((a, b) => a.ts - b.ts)) win = chargeWindow(win, kind as UsageWindowKind, c.ts, c.micros);
      if (!win) continue;
      await q.query(
        `INSERT INTO usage_windows (user_id, kind, started_at, resets_at, used_micros, floor_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, kind) DO UPDATE SET started_at = EXCLUDED.started_at, resets_at = EXCLUDED.resets_at, used_micros = EXCLUDED.used_micros, floor_at = EXCLUDED.floor_at`,
        [userId, kind, win.started_at, win.resets_at, win.used_micros, win.floor_at],
      );
    }
  }
  return fresh.length;
}

export class Meter {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private lastPushed: string | undefined;
  private lastPushAt = 0;
  private lastPrune = 0;
  private status: MeterStatus = { blocked: 0 };
  private loggedError: string | undefined;
  private pushing: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: MeterDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  start(intervalMs = 10_000): void {
    if (this.timer) return;
    const loop = () => {
      void this.tick().finally(() => {
        // stop() during the tick: don't schedule another one.
        if (this.timer) this.timer = setTimeout(loop, intervalMs);
      });
    };
    this.timer = setTimeout(loop, 1000);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  state(): MeterStatus {
    return { ...this.status };
  }

  /** One pass: read the feed until caught up, then refresh the blocks. Calls never overlap. */
  tick(): Promise<void> {
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async run(): Promise<void> {
    let changed = false;
    try {
      changed = await this.readFeed();
      this.status.lastRunAt = this.now();
      this.status.error = undefined;
      this.loggedError = undefined;
    } catch (e) {
      const msg = (e as Error).message;
      this.status.error = msg;
      if (this.loggedError !== msg) console.warn(`Usage meter: ${msg}`);
      this.loggedError = msg;
    }
    await this.pushBlocks({ force: changed || this.now() - this.lastPushAt > 60_000 }).catch(() => undefined);
    if (this.now() - this.lastPrune > 3600_000) {
      this.lastPrune = this.now();
      await db()
        .query("DELETE FROM usage_charges WHERE ts < $1", [this.now() - CHARGE_RETENTION_MS])
        .catch(() => undefined);
    }
  }

  /** Returns whether any new charge was stored. */
  private async readFeed(): Promise<boolean> {
    const q = db();
    const [state] = await q.query<{ cursor: string | null }>("SELECT cursor FROM meter_state WHERE id = 1");
    if (!state?.cursor) {
      // First run: start from now; history isn't charged.
      const head = await this.deps.feed("now");
      await q.query(
        "INSERT INTO meter_state (id, cursor, updated_at) VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at",
        [String(head.next), this.now()],
      );
      return false;
    }
    // Rebuilt for every page: a key created during a long catch-up is known by the time its requests show up.
    const chargeTargets = () => {
      const targets = new Map<string, ChargeTarget>();
      for (const { env, key } of this.deps.envKeys()) targets.set(keyFingerprint(key), { env, userId: this.deps.ownerOf(env) ?? null });
      for (const { env, key, userId } of this.deps.apiKeys?.() ?? []) targets.set(keyFingerprint(key), { env, userId });
      return targets;
    };
    chargeTargets(); // throws now, before reading the feed, while user API keys aren't known yet
    const pricer = new Pricer(this.deps.pricing());
    let cursor = state.cursor;
    let changed = false;
    // A bounded number of pages per tick; the next tick carries on.
    for (let page = 0; page < 20; page++) {
      const res = await this.deps.feed(cursor, 1000);
      const charges = priceEvents(res.events, chargeTargets(), pricer);
      const next = String(res.next);
      const added = await q.tx(async (t) => {
        const n = await applyCharges(t, charges);
        // Only move forward from where we read (another dashboard may share the database).
        await t.query("UPDATE meter_state SET cursor = $1, updated_at = $2 WHERE id = 1 AND cursor = $3", [next, this.now(), cursor]);
        return n;
      });
      changed ||= added > 0;
      cursor = next;
      if (!res.more) break;
    }
    return changed;
  }

  /**
   * Computes the block list and sends it to the proxy if it changed (or
   * `force`). One at a time, each computed after the previous was sent, so an
   * older list can never arrive after a newer one.
   */
  pushBlocks(opts: { force?: boolean } = {}): Promise<Block[]> {
    const run = this.pushing.then(() => this.pushBlocksNow(opts));
    this.pushing = run.catch(() => undefined);
    return run;
  }

  private async pushBlocksNow(opts: { force?: boolean }): Promise<Block[]> {
    const now = this.now();
    const users = await usageFor("all", now);
    const blocks = computeBlocks({
      users,
      disabled: this.deps.disabledUsers(),
      envKeys: this.deps.envKeys(),
      ownerOf: (env) => this.deps.ownerOf(env),
      apiKeys: this.deps.apiKeys?.(),
    });
    const json = JSON.stringify(blocks);
    if (opts.force || json !== this.lastPushed) {
      try {
        await this.deps.putBlocks(blocks);
        this.lastPushed = json;
        this.lastPushAt = now;
        this.status.blockError = undefined;
      } catch (e) {
        this.status.blockError = (e as Error).message;
        throw e;
      }
    }
    this.status.blocked = blocks.length;
    return blocks;
  }
}

/**
 * Models used in the last 7 days that had no price when charged and still
 * have none. Charges keep the flag they were stored with, so a model priced
 * since then drops out here instead of lingering for a week.
 */
export async function recentUnpricedModels(pricing: PriceRule[], now = Date.now()): Promise<string[]> {
  const rows = await db().query<{ model: string }>("SELECT DISTINCT model FROM usage_charges WHERE unpriced AND ts >= $1 ORDER BY model", [now - 7 * 24 * 3600_000]);
  const pricer = new Pricer(pricing);
  return rows.map((r) => r.model).filter((m) => !pricer.ruleFor(m));
}
