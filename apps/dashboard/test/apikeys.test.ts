import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Keep disk-backed skills and other test data outside the checkout.
const dataDir = mkdtempSync(path.join(tmpdir(), "t3m-apikeys-"));
process.env.DATA_DIR = dataDir;
type Mod = typeof import("../server/apikeys");
let m: Mod;
let testSettings: Awaited<ReturnType<typeof import("./helpers/settings.js")["settingsDatabase"]>>;
afterAll(async()=>{await testSettings.close();});
beforeAll(async () => {
  testSettings = await (await import("./helpers/settings.js")).settingsDatabase();
  m = await import("../server/apikeys");
});

describe("API keys", () => {
  it("have a recognizable format and a sha256 hash", () => {
    const k = m.newApiKey();
    expect(k).toMatch(/^t3mk_[A-Za-z0-9_-]{43}$/);
    expect(m.looksLikeApiKey(k)).toBe(true);
    expect(m.looksLikeApiKey(`${k}x`)).toBe(false);
    expect(m.hashApiKey(k)).toMatch(/^[0-9a-f]{64}$/);
    expect(m.newApiKey()).not.toBe(k);
  });

  it("are found by hash only", () => {
    const k = m.newApiKey();
    const other = m.newApiKey();
    const records = [
      { id: "a", name: "a", hash: m.hashApiKey(other), hint: "", envs: "*" as const, createdAt: 0 },
      { id: "b", name: "b", hash: m.hashApiKey(k), hint: "", envs: ["dev"], createdAt: 0 },
    ];
    expect(m.findApiKey(records, k)?.id).toBe("b");
    expect(m.findApiKey(records, m.newApiKey())).toBeUndefined();
    expect(m.findApiKey(records, "nonsense")).toBeUndefined();
  });

  it("scope environments", () => {
    expect(m.keyAllowsEnv({ envs: "*" }, "x")).toBe(true);
    expect(m.keyAllowsEnv({ envs: ["a", "b"] }, "b")).toBe(true);
    expect(m.keyAllowsEnv({ envs: ["a"] }, "b")).toBe(false);
  });

  it("parse bearer headers", () => {
    expect(m.bearerToken("Bearer t3mk_x")).toBe("t3mk_x");
    expect(m.bearerToken("bearer   t3mk_x ")).toBe("t3mk_x");
    expect(m.bearerToken("Basic abc")).toBeUndefined();
    expect(m.bearerToken(undefined)).toBeUndefined();
  });

  it("validate names and environments", () => {
    expect(m.validateApiKeyInput({ name: " ", envs: "*" })).toMatch(/name/);
    expect(m.validateApiKeyInput({ name: "ci", envs: [] })).toMatch(/at least one/);
    expect(m.validateApiKeyInput({ name: "ci", envs: ["Bad Name"] })).toMatch(/Bad Name/);
    expect(m.validateApiKeyInput({ name: "ci", envs: ["alice"] })).toBeNull();
  });

  it("are created once, authenticate, record use, and revoke", async () => {
    const created = await m.apiKeys.create({ name: " CI bot ", envs: ["bob", "alice", "bob"] });
    if (typeof created === "string") throw new Error(created);
    expect(created.apiKey).toMatchObject({ name: "CI bot", envs: ["alice", "bob"], hint: created.key.slice(-4) });
    // Only the hash is stored.
    const stored = JSON.stringify(await testSettings.db.query("SELECT * FROM management_api_keys"));
    expect(stored).not.toContain(created.key);
    expect(stored).toContain(m.hashApiKey(created.key));
    expect(m.apiKeys.list().find((k) => k.id === created.apiKey.id)).not.toHaveProperty("hash");

    const rec = m.apiKeys.authenticate(created.key);
    expect(rec?.id).toBe(created.apiKey.id);
    expect(m.apiKeys.list().find((k) => k.id === created.apiKey.id)?.lastUsedAt).toBeGreaterThan(0);
    expect(m.apiKeys.authenticate(m.newApiKey())).toBeUndefined();

    expect((await m.apiKeys.revoke(created.apiKey.id))?.id).toBe(created.apiKey.id);
    expect(await m.apiKeys.revoke(created.apiKey.id)).toBeUndefined();
    expect(m.apiKeys.authenticate(created.key)).toBeUndefined();
  });

  it("reject invalid input on create", async () => {
    expect(await m.apiKeys.create({ name: "", envs: "*" })).toMatch(/name/);
  });
});
