import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../server/db";
import type { FeedEvent } from "../server/proxy";

const dataDir = mkdtempSync(path.join(tmpdir(), "t3m-meter-"));
process.env.DATA_DIR = dataDir;

let db: Db;
let U: typeof import("../server/users");
let L: typeof import("../server/limits");
let M: typeof import("../server/meter");
let E: typeof import("../server/envlimits");

const HOUR = 3600_000;
const T0 = Date.UTC(2026, 10, 18, 9, 0, 0);
/** Opus-ish: $5 per million input tokens, so 1M input tokens = $5. */
const PRICING = [{ match: "model-a", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }];

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  L = await import("../server/limits");
  M = await import("../server/meter");
  E = await import("../server/envlimits");
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec(
    "DELETE FROM usage_charges; DELETE FROM usage_windows; DELETE FROM meter_state; DELETE FROM environments; DELETE FROM sessions; DELETE FROM audit_log; DELETE FROM users; UPDATE limit_policy SET enabled = false, limit_5h_micros = NULL, limit_week_micros = NULL;",
  );
  await U.directory.refresh();
});

/** A fake proxy: a feed of events and the last block list it was sent. */
function fakeProxy() {
  const events: FeedEvent[] = [];
  const state = { blocks: [] as { key: string; message: string; until: number | null }[], pushes: 0 };
  return {
    state,
    add(e: Omit<FeedEvent, "seq" | "id" | "total"> & { id?: string }) {
      const seq = events.length + 1;
      events.push({ ...e, seq, id: e.id ?? `r${seq}`, total: (e.input ?? 0) + (e.output ?? 0) } as FeedEvent);
    },
    async feed(after: string, limit = 1000) {
      // Cursors look like the proxy's: "<store id>.<sequence>".
      const from = after === "now" ? events.length : Number(after.split(".").at(-1));
      const page = events.slice(from, from + limit);
      return { events: page, next: `store1.${from + page.length}`, more: from + page.length < events.length };
    },
    async putBlocks(b: { key: string; message: string; until: number | null }[]) {
      state.blocks = b;
      state.pushes++;
    },
  };
}

async function setup() {
  const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  const alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, null);
  await U.owners.set("alice-env", alice.id, admin.id);
  await U.owners.set("admin-env", admin.id, admin.id);
  const keys = [
    { env: "alice-env", key: "t3m-alice-env-key" },
    { env: "admin-env", key: "t3m-admin-env-key" },
  ];
  /** Users' developer API keys' proxy keys (tests add some); management keys' proxy keys aren't listed. */
  const apiKeys: { key: string; userId: string; env: string }[] = [];
  const proxy = fakeProxy();
  let now = T0;
  const meter = new M.Meter({
    feed: proxy.feed,
    putBlocks: proxy.putBlocks,
    envKeys: () => keys,
    ownerOf: (env) => U.directory.ownerOf(env)?.id,
    apiKeys: () => apiKeys,
    disabledUsers: () => new Set(U.directory.users().filter((u) => u.disabled).map((u) => u.id)),
    pricing: () => PRICING,
    now: () => now,
  });
  const fp = (env: string) => L.keyFingerprint((keys.find((k) => k.env === env) ?? apiKeys.find((k) => k.env === env))!.key);
  return {
    apiKeys,
    admin,
    alice,
    proxy,
    meter,
    fp,
    setNow: (t: number) => {
      now = t;
    },
    /** One request of `usd` dollars (as input tokens on model-a). */
    spend: (env: string, ts: number, usd: number, id?: string) => proxy.add({ ts, key: fp(env), model: "model-a", input: Math.round(usd * 200_000), output: 0, id }),
  };
}

const usage = async (id: string, now: number) => (await L.usageFor([id], now))[0];

describe("limits", () => {
  it("resolves the effective limit: override, global policy, unlimited, admins", () => {
    const policy = { enabled: true, fiveHourMicros: 10, weeklyMicros: 100, updatedAt: 0 };
    const user = { role: "user" as const, unlimited: false, limit_5h_micros: null, limit_week_micros: null };
    expect(L.effectiveLimits(user, policy)).toEqual({ "5h": 10, week: 100 });
    expect(L.effectiveLimits({ ...user, limit_week_micros: 500 }, policy)).toEqual({ "5h": 10, week: 500 });
    expect(L.effectiveLimits({ ...user, unlimited: true, limit_5h_micros: 1 }, policy)).toEqual({ "5h": null, week: null });
    expect(L.effectiveLimits(user, { ...policy, enabled: false })).toEqual({ "5h": null, week: null });
    expect(L.effectiveLimits({ ...user, limit_5h_micros: 3 }, { ...policy, enabled: false })).toEqual({ "5h": 3, week: null });
    expect(L.effectiveLimits({ ...user, role: "admin" }, policy)).toEqual({ "5h": null, week: null });
    expect(L.effectiveLimits({ ...user, role: "admin", limit_5h_micros: 7 }, policy)).toEqual({ "5h": 7, week: null });
  });

  it("opens a window at the first charge and a new one after it ends", () => {
    let w = L.chargeWindow(undefined, "5h", T0, 5);
    expect(w).toEqual({ started_at: T0, resets_at: T0 + 5 * HOUR, used_micros: 5, floor_at: 0 });
    w = L.chargeWindow(w, "5h", T0 + HOUR, 3);
    expect(w).toEqual({ started_at: T0, resets_at: T0 + 5 * HOUR, used_micros: 8, floor_at: 0 });
    w = L.chargeWindow(w, "5h", T0 + 5 * HOUR, 2);
    expect(w).toEqual({ started_at: T0 + 5 * HOUR, resets_at: T0 + 10 * HOUR, used_micros: 2, floor_at: T0 + 5 * HOUR });
  });

  it("places requests that started before the window opened", () => {
    // A long request (started at T0) finishes after a short one opened the window at T0+1m: it was the first.
    let w = L.chargeWindow(undefined, "5h", T0 + 60_000, 1);
    w = L.chargeWindow(w, "5h", T0, 4);
    expect(w).toEqual({ started_at: T0, resets_at: T0 + 5 * HOUR, used_micros: 5, floor_at: 0 });
    // The next window: a straggler from the previous one doesn't count here.
    w = L.chargeWindow(w, "5h", T0 + 6 * HOUR, 2);
    expect(L.chargeWindow(w, "5h", T0 + 4 * HOUR, 9)).toEqual(w);
    // After the previous window ended but before this one opened: the window moves back to it.
    expect(L.chargeWindow(w, "5h", T0 + 5.5 * HOUR, 1)).toEqual({ started_at: T0 + 5.5 * HOUR, resets_at: T0 + 10.5 * HOUR, used_micros: 3, floor_at: T0 + 5 * HOUR });
  });

  it("shows an ended window as empty", () => {
    const row = { user_id: "u", kind: "5h" as const, started_at: T0, resets_at: T0 + 5 * HOUR, used_micros: 50 };
    expect(L.windowView("5h", row, 100, T0 + HOUR)).toMatchObject({ usedMicros: 50, percent: 50, limited: false, resetsAt: T0 + 5 * HOUR });
    expect(L.windowView("5h", row, 50, T0 + HOUR)).toMatchObject({ percent: 100, limited: true });
    expect(L.windowView("5h", row, 100, T0 + 5 * HOUR)).toMatchObject({ usedMicros: 0, percent: 0, resetsAt: undefined });
    expect(L.windowView("5h", row, null, T0)).toMatchObject({ percent: null, limited: false });
  });
});

describe("meter", () => {
  it("starts at the feed's head, then charges owners, opening windows at the first request", async () => {
    const t = await setup();
    t.spend("alice-env", T0 - HOUR, 100); // before the meter ever ran: not charged
    await t.meter.tick();
    expect(await usage(t.alice.id, T0)).toMatchObject({ fiveHour: { usedMicros: 0 }, unlimited: true });

    t.spend("alice-env", T0 + 10 * 60_000, 1);
    t.spend("alice-env", T0 + 20 * 60_000, 2);
    t.spend("admin-env", T0 + 20 * 60_000, 4);
    t.proxy.add({ ts: T0, key: "ffffffffffffffff", model: "model-a", input: 1000, output: 0 }); // not an environment's key
    t.proxy.add({ ts: T0 + 30 * 60_000, key: t.fp("alice-env"), model: "mystery", input: 10, output: 10 });
    await t.meter.tick();

    const a = await usage(t.alice.id, T0 + HOUR);
    expect(a.fiveHour).toMatchObject({ usedMicros: 3_000_000, startedAt: T0 + 10 * 60_000, resetsAt: T0 + 10 * 60_000 + 5 * HOUR });
    expect(a.weekly).toMatchObject({ usedMicros: 3_000_000, resetsAt: T0 + 10 * 60_000 + 7 * 24 * HOUR });
    expect(a.envs).toEqual([{ env: "alice-env", micros: 3_000_000, share: 1 }]);
    expect((await usage(t.admin.id, T0 + HOUR)).fiveHour.usedMicros).toBe(4_000_000);
    expect(await M.recentUnpricedModels(PRICING, T0 + HOUR)).toEqual(["mystery"]);
    // Priced since: no longer listed, though its old charges keep the flag.
    expect(await M.recentUnpricedModels([...PRICING, { match: "myst*", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }], T0 + HOUR)).toEqual([]);
    expect(await db.query("SELECT * FROM usage_charges")).toHaveLength(4);
  });

  it("charges a user's API key to them, and never a management key", async () => {
    const t = await setup();
    t.apiKeys.push({ key: "t3m-api-alice-laptop", userId: t.alice.id, env: "api:laptop" });
    await L.setPolicy(db, { enabled: true, fiveHourMicros: 5_000_000, weeklyMicros: null }, null);
    await t.meter.tick();
    t.spend("alice-env", T0, 1);
    t.spend("api:laptop", T0 + 60_000, 2);
    t.proxy.add({ ts: T0, key: L.keyFingerprint("t3m-api-management-key"), model: "model-a", input: 10_000_000, output: 0 });
    await t.meter.tick();
    const a = await usage(t.alice.id, T0 + HOUR);
    expect(a.fiveHour.usedMicros).toBe(3_000_000);
    expect(a.envs).toEqual([
      { env: "api:laptop", micros: 2_000_000, share: 2 / 3 },
      { env: "alice-env", micros: 1_000_000, share: 1 / 3 },
    ]);
    expect(await db.query("SELECT env_name FROM usage_charges ORDER BY env_name")).toEqual([{ env_name: "alice-env" }, { env_name: "api:laptop" }]);

    // Over the limit: the environment's key and the API key are both blocked.
    t.spend("api:laptop", T0 + 2 * 60_000, 2.5);
    await t.meter.tick();
    expect(t.proxy.state.blocks.map((b) => b.key).sort()).toEqual([t.fp("alice-env"), t.fp("api:laptop")].sort());
  });

  it("knows a key created while it reads the feed", async () => {
    const t = await setup();
    await t.meter.tick();
    // A request with a key the meter hasn't seen yet ($1: 200k input tokens on model-a).
    t.proxy.add({ ts: T0, key: L.keyFingerprint("t3m-api-alice-late"), model: "model-a", input: 200_000, output: 0 });
    const deps = (t.meter as unknown as { deps: { feed: (a: string, l?: number) => Promise<unknown> } }).deps;
    const feed = deps.feed;
    let calls = 0;
    deps.feed = async (after, limit) => {
      const page = await feed(after, limit);
      // The key shows up in the mirror while its page is being fetched.
      if (calls++ === 0) t.apiKeys.push({ key: "t3m-api-alice-late", userId: t.alice.id, env: "api:late" });
      return page;
    };
    await t.meter.tick();
    expect((await usage(t.alice.id, T0 + HOUR)).envs).toEqual([{ env: "api:late", micros: 1_000_000, share: 1 }]);
  });

  it("waits while user API keys aren't known yet, then charges what it read", async () => {
    const t = await setup();
    await t.meter.tick();
    t.apiKeys.push({ key: "t3m-api-alice-ci", userId: t.alice.id, env: "api:ci" });
    t.spend("api:ci", T0, 1);
    const keys = [...t.apiKeys];
    t.apiKeys.length = 0;
    // Simulates the mirror not having loaded: the tick reads nothing.
    (t.meter as unknown as { deps: { apiKeys: () => unknown } }).deps.apiKeys = () => {
      throw new Error("User API keys aren't loaded yet");
    };
    await t.meter.tick();
    expect(t.meter.state().error).toMatch(/aren't loaded/);
    expect((await usage(t.alice.id, T0 + HOUR)).fiveHour.usedMicros).toBe(0);
    (t.meter as unknown as { deps: { apiKeys: () => unknown } }).deps.apiKeys = () => keys;
    await t.meter.tick();
    expect((await usage(t.alice.id, T0 + HOUR)).fiveHour.usedMicros).toBe(1_000_000);
  });

  it("charges each event once, even when replayed", async () => {
    const t = await setup();
    await t.meter.tick();
    t.spend("alice-env", T0, 1, "same");
    await t.meter.tick();
    // A replay of the same event (e.g. the cursor was lost) changes nothing.
    await db.query("UPDATE meter_state SET cursor = '0'");
    await t.meter.tick();
    expect((await usage(t.alice.id, T0 + HOUR)).fiveHour.usedMicros).toBe(1_000_000);
  });

  it("blocks a user over a limit until the window resets, and a reset unblocks them", async () => {
    const t = await setup();
    await L.setPolicy(db, { enabled: true, fiveHourMicros: 5_000_000, weeklyMicros: 50_000_000 }, null);
    await t.meter.tick();
    t.spend("alice-env", T0, 3);
    t.spend("admin-env", T0, 30); // admins aren't limited by the policy
    await t.meter.tick();
    expect(t.proxy.state.blocks).toEqual([]);
    expect((await usage(t.alice.id, T0)).fiveHour.percent).toBeCloseTo(60);

    t.spend("alice-env", T0 + HOUR, 2.5);
    await t.meter.tick();
    const u = await usage(t.alice.id, T0 + HOUR);
    expect(u.limited).toBe(true);
    expect(t.proxy.state.blocks).toEqual([{ key: t.fp("alice-env"), message: expect.stringContaining("(5-hour)"), until: T0 + 5 * HOUR }]);

    t.setNow(T0 + HOUR);
    await L.resetWindows(t.alice.id, ["5h"], t.admin.id, T0 + HOUR);
    await t.meter.pushBlocks();
    expect(t.proxy.state.blocks).toEqual([]);
    expect(await usage(t.alice.id, T0 + HOUR)).toMatchObject({ limited: false, fiveHour: { usedMicros: 0, resetsAt: undefined }, weekly: { usedMicros: 5_500_000 } });
    const log = await db.query<{ action: string }>("SELECT action FROM audit_log WHERE action = 'limits.reset'");
    expect(log).toHaveLength(1);

    // A request from before the reset, counted only now, doesn't undo it.
    t.spend("alice-env", T0 + 30 * 60_000, 4);
    await t.meter.tick();
    expect(t.proxy.state.blocks).toEqual([]);
    expect((await usage(t.alice.id, T0 + HOUR)).fiveHour).toMatchObject({ usedMicros: 0, resetsAt: undefined });
    // The next one opens a fresh window.
    t.spend("alice-env", T0 + 2 * HOUR, 1);
    await t.meter.tick();
    expect((await usage(t.alice.id, T0 + 2 * HOUR)).fiveHour).toMatchObject({ usedMicros: 1_000_000, startedAt: T0 + 2 * HOUR });
  });

  it("blocks a zero limit even with no window open", async () => {
    const t = await setup();
    await U.users.update(t.alice.id, { limits: { unlimited: false, fiveHourMicros: 0, weeklyMicros: null } }, t.admin.id);
    const blocks = await t.meter.pushBlocks();
    expect(blocks).toEqual([{ key: t.fp("alice-env"), message: expect.stringContaining("zero"), until: null }]);
  });

  it("splits a user's spend by environment within their weekly window only", async () => {
    const t = await setup();
    await t.meter.tick();
    t.spend("alice-env", T0, 2);
    await t.meter.tick();
    expect((await usage(t.alice.id, T0 + HOUR)).envs).toEqual([{ env: "alice-env", micros: 2_000_000, share: 1 }]);
    await L.resetWindows(t.alice.id, ["week"], t.admin.id, T0 + HOUR);
    expect((await usage(t.alice.id, T0 + HOUR)).envs).toEqual([]);
  });

  it("uses the later reset when both windows are over, and overrides and unlimited apply", async () => {
    const t = await setup();
    await L.setPolicy(db, { enabled: true, fiveHourMicros: 1_000_000, weeklyMicros: 1_000_000 }, null);
    await t.meter.tick();
    t.spend("alice-env", T0, 2);
    await t.meter.tick();
    expect(t.proxy.state.blocks[0]).toMatchObject({ until: T0 + 7 * 24 * HOUR, message: expect.stringContaining("(weekly)") });

    await U.users.update(t.alice.id, { limits: { unlimited: false, fiveHourMicros: 10_000_000, weeklyMicros: 10_000_000 } }, t.admin.id);
    await t.meter.pushBlocks();
    expect(t.proxy.state.blocks).toEqual([]);

    await U.users.update(t.alice.id, { limits: { unlimited: true, fiveHourMicros: 1, weeklyMicros: 1 } }, t.admin.id);
    await t.meter.pushBlocks();
    expect(t.proxy.state.blocks).toEqual([]);
    expect((await usage(t.alice.id, T0)).unlimited).toBe(true);
  });

  it("blocks a disabled user's keys indefinitely", async () => {
    const t = await setup();
    await U.users.update(t.alice.id, { disabled: true }, t.admin.id);
    const blocks = await t.meter.pushBlocks();
    expect(blocks).toEqual([{ key: t.fp("alice-env"), message: expect.stringContaining("disabled"), until: null }]);
  });

  it("hides money from users", async () => {
    const t = await setup();
    await L.setPolicy(db, { enabled: true, fiveHourMicros: 4_000_000, weeklyMicros: null }, null);
    await t.meter.tick();
    t.spend("alice-env", T0, 1);
    await t.meter.tick();
    const plain = L.withoutMoney(await usage(t.alice.id, T0));
    expect(plain.fiveHour).toMatchObject({ usedMicros: 0, limitMicros: null, percent: 25 });
    expect(plain.weekly.percent).toBeNull();
    expect(plain.envs[0]).toMatchObject({ micros: 0, share: 1 });
  });
});

describe("T3 Code plan entry", () => {
  it("reports the owner's windows in Claude's usage shape", async () => {
    const t = await setup();
    await L.setPolicy(db, { enabled: true, fiveHourMicros: 4_000_000, weeklyMicros: 40_000_000 }, null);
    await t.meter.tick();
    t.spend("alice-env", Date.now() - 60_000, 1);
    await t.meter.tick();
    const api = E.createEnvLimitsApi({
      envKeys: () => [{ env: "alice-env", key: "t3m-alice-env-key" }],
      limits: async () => ({ accounts: [], ttl_seconds: 300 }),
      accounts: async () => [],
      consumeResetCredit: async () => {
        throw new Error("no");
      },
      resetCooldown: async () => undefined,
      planFor: async (env) => {
        const [u] = await L.usageFor([U.directory.ownerOf(env)!.id]);
        return u.unlimited ? null : u;
      },
    });
    const auth = { authorization: "Bearer t3m-alice-env-key", "content-type": "application/json" };
    const files = (await (await api.request("/v0/management/auth-files", { headers: auth })).json()) as { files: { auth_index: string; email?: string }[] };
    expect(files.files[0]).toMatchObject({ auth_index: E.PLAN_INDEX, email: E.PLAN_LABEL });
    const res = (await (
      await api.request("/v0/management/api-call", { method: "POST", headers: auth, body: JSON.stringify({ auth_index: E.PLAN_INDEX, method: "GET", url: E.CLAUDE_USAGE_URL }) })
    ).json()) as { status_code: number; body: string };
    expect(res.status_code).toBe(200);
    const body = JSON.parse(res.body) as { five_hour: { utilization: number }; seven_day: { utilization: number } };
    expect(body.five_hour.utilization).toBeCloseTo(25);
    expect(body.seven_day.utilization).toBeCloseTo(2.5);
  });
});
