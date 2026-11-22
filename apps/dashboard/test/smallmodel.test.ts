/**
 * The small model (smallmodel.ts): calls on the caller's own key, error mapping
 * and the per-person rate limit; and each person's model key (modelkeys.ts),
 * charged to them through limits.ts.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../server/db";
import { cleanRefined, refinePrompt } from "../server/boardprompts";
import { completionText, createSmallModel, errorText, loadSmallModel, SMALL_MODEL_LIMITS, type SmallModelDeps } from "../server/smallmodel";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-smallmodel-"));

type Call = { url: string; init: RequestInit };

function fakeFetch(answer: (call: Call) => Response | Promise<Response>, calls: Call[] = []): typeof fetch {
  return (async (url: URL | string, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
}

const ok = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), { status: 200, headers: { "content-type": "application/json" } });

function small(over: Partial<SmallModelDeps> = {}) {
  return createSmallModel({
    model: () => "claude-haiku-5-5",
    proxyUrl: () => "http://proxy:8317",
    keyFor: async (userId) => `key-${userId}`,
    ...over,
  });
}

describe("createSmallModel", () => {
  it("posts a chat completion with the caller's key and returns the text", async () => {
    const calls: Call[] = [];
    const m = small({ fetch: fakeFetch(() => ok("  Tidy text  "), calls) });
    expect(m.enabled()).toBe(true);
    const r = await m.complete({ userId: "u1", system: "sys", user: "hello", maxTokens: 500 });
    expect(r).toEqual({ text: "Tidy text", model: "claude-haiku-5-5" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://proxy:8317/v1/chat/completions");
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer key-u1");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({ model: "claude-haiku-5-5", stream: false, max_tokens: 500 });
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ]);
  });

  it("answers 503 when no model is set or there's no proxy", async () => {
    await expect(small({ model: () => "" }).complete({ userId: "u", system: "", user: "x" })).rejects.toMatchObject({ status: 503 });
    expect(small({ model: () => "" }).enabled()).toBe(false);
    await expect(small({ proxyUrl: () => "" }).complete({ userId: "u", system: "", user: "x" })).rejects.toMatchObject({ status: 503 });
  });

  it("passes on the proxy's block message as 429", async () => {
    const m = small({ fetch: fakeFetch(() => new Response(JSON.stringify({ error: { message: "Weekly limit reached; resets Monday" } }), { status: 429 })) });
    await expect(m.complete({ userId: "u", system: "", user: "x" })).rejects.toMatchObject({ status: 429, message: "Weekly limit reached; resets Monday" });
  });

  it("forgets a key the proxy doesn't know, and maps other failures to 502", async () => {
    const rejected: string[] = [];
    const m401 = small({ fetch: fakeFetch(() => new Response("{}", { status: 401 })), rejected: (k) => rejected.push(k) });
    await expect(m401.complete({ userId: "u", system: "", user: "x" })).rejects.toMatchObject({ status: 502 });
    expect(rejected).toEqual(["key-u"]);
    const m500 = small({ fetch: fakeFetch(() => new Response("upstream broke", { status: 500 })) });
    await expect(m500.complete({ userId: "u", system: "", user: "x" })).rejects.toMatchObject({ status: 502, message: expect.stringContaining("upstream broke") });
    const down = small({ fetch: (async () => Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch });
    await expect(down.complete({ userId: "u", system: "", user: "x" })).rejects.toMatchObject({ status: 502 });
    const empty = small({ fetch: fakeFetch(() => ok("")) });
    await expect(empty.complete({ userId: "u", system: "", user: "x" })).rejects.toMatchObject({ status: 502 });
  });

  it("lets one person run one request at a time and a few a minute", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let now = 0;
    const m = small({
      now: () => now,
      fetch: fakeFetch(async () => {
        await gate;
        return ok("done");
      }),
    });
    const first = m.complete({ userId: "a", system: "", user: "x" });
    await expect(m.complete({ userId: "a", system: "", user: "x" })).rejects.toMatchObject({ status: 429 });
    // Someone else isn't held up.
    const other = m.complete({ userId: "b", system: "", user: "x" });
    release();
    await expect(first).resolves.toMatchObject({ text: "done" });
    await expect(other).resolves.toMatchObject({ text: "done" });
    for (let i = 1; i < SMALL_MODEL_LIMITS.perMinute; i++) await m.complete({ userId: "a", system: "", user: "x" });
    await expect(m.complete({ userId: "a", system: "", user: "x" })).rejects.toMatchObject({ status: 429 });
    now += 61_000;
    await expect(m.complete({ userId: "a", system: "", user: "x" })).resolves.toMatchObject({ text: "done" });
  });

  it("reads text from string and part-list answers, and error bodies of any shape", () => {
    expect(completionText({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] })).toBe("ab");
    expect(completionText({})).toBe("");
    expect(errorText({ error: "plain" })).toBe("plain");
    expect(errorText({ error: { message: "nested" } })).toBe("nested");
    expect(errorText("  text  ")).toBe("text");
    expect(errorText(undefined)).toBeUndefined();
  });

  it("loads settings saved by an older dashboard as off", () => {
    expect(loadSmallModel(undefined)).toEqual({ model: "" });
    expect(loadSmallModel({ model: " gpt-5-mini " })).toEqual({ model: "gpt-5-mini" });
  });
});

describe("refine prompt", () => {
  it("strips a wrapping code fence or description tags", () => {
    expect(cleanRefined("```markdown\n# Title\n\nText\n```")).toBe("# Title\n\nText");
    expect(cleanRefined("<description>\nHello\n</description>")).toBe("Hello");
    expect(cleanRefined("Plain `code` stays")).toBe("Plain `code` stays");
  });
  it("names the card and fences the description", () => {
    const p = refinePrompt({ ref: "T3M-1", title: "Fix it", body: "the thing is broke" });
    expect(p).toContain("Card T3M-1: Fix it");
    expect(p).toContain("<description>\nthe thing is broke\n</description>");
  });
});

describe("model keys", () => {
  let db: Db;
  let U: typeof import("../server/users");
  let MK: typeof import("../server/modelkeys");
  let K: typeof import("../server/apikeys");
  let L: typeof import("../server/limits");

  beforeAll(async () => {
    const D = await import("../server/db");
    db = await D.pgliteDb();
    await D.migrate(db);
    D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
    U = await import("../server/users");
    MK = await import("../server/modelkeys");
    K = await import("../server/apikeys");
    L = await import("../server/limits");
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });
  beforeEach(async () => {
    await db.exec("DELETE FROM users;");
    MK.modelKeys.reset();
    await K.userKeys.reload();
  });

  it("makes one key per person, reuses it, and charges it to them as dashboard", async () => {
    const a = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, null);
    const b = await U.users.create({ username: "bob", displayName: "Bob", password: "password-1", role: "user" }, null);
    expect(() => L.apiClientKeys()).toThrow(/model keys/);
    const ka = await MK.modelKeys.forUser(a.id);
    expect(ka).toMatch(/^t3m-api-/);
    expect(await MK.modelKeys.forUser(a.id)).toBe(ka);
    MK.modelKeys.reset();
    // Another dashboard (or a restart) finds the same key in the database.
    expect(await MK.modelKeys.forUser(a.id)).toBe(ka);
    const kb = await MK.modelKeys.forUser(b.id);
    expect(kb).not.toBe(ka);
    expect(L.apiClientKeys()).toEqual(
      expect.arrayContaining([
        { key: ka, userId: a.id, env: "dashboard" },
        { key: kb, userId: b.id, env: "dashboard" },
      ]),
    );
  });

  it("finishes concurrent refreshes and key creation, returning one encrypted key", async () => {
    const user = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, null);
    const [first, second] = await Promise.all([MK.modelKeys.forUser(user.id), MK.modelKeys.forUser(user.id), MK.modelKeys.reload()]);
    expect(first).toBe(second);
    expect(MK.modelKeys.of(user.id)).toBe(first);
    const [row] = await db.query<{proxy_key:null;proxy_key_ref:string}>("SELECT * FROM user_model_keys");
    expect(row.proxy_key).toBeNull();
    expect(row.proxy_key_ref).toBe(`modelkey/${user.id}`);
  });

  it("drops a deleted person's key with them", async () => {
    const a = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, null);
    await MK.modelKeys.forUser(a.id);
    await db.query("DELETE FROM users WHERE id = $1", [a.id]);
    await MK.modelKeys.reload();
    expect(MK.modelKeys.of(a.id)).toBeUndefined();
  });
});
