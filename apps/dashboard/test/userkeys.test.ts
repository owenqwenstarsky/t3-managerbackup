import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../server/db";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-userkeys-"));

let db: Db;
let U: typeof import("../server/users");
let K: typeof import("../server/apikeys");
let S: typeof import("../server/settings");

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  K = await import("../server/apikeys");
  S = await import("../server/settings");
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec("DELETE FROM api_keys; DELETE FROM environments; DELETE FROM sessions; DELETE FROM audit_log; DELETE FROM users;");
  await U.directory.refresh();
  await K.userKeys.reload();
  await S.settings.update({ apiKeys: [] });
});

const state = (id: string): "active" | "disabled" | "missing" => {
  const u = U.directory.user(id);
  return !u ? "missing" : u.disabled ? "disabled" : "active";
};

async function alice() {
  const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  const a = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, null);
  await U.owners.set("alice-env", a.id, admin.id);
  return { admin, alice: a };
}

describe("user API keys", () => {
  it("are created for the user's own environments, authenticate, and revoke", async () => {
    const { alice: a, admin } = await alice();
    const created = await K.userKeys.create(a.id, { name: " laptop ", envs: "*", scopes: ["threads:write", "models"] }, ["alice-env"]);
    expect(created.key).toMatch(/^t3mk_/);
    expect(created.apiKey).toMatchObject({ kind: "user", name: "laptop", envs: "*", scopes: ["threads:read", "threads:write", "models"] });
    const [row] = await db.query<{ hash: string; proxy_key: string | null; proxy_key_ref: string }>("SELECT hash, proxy_key, proxy_key_ref FROM api_keys");
    const proxyKey=await (await import("../server/secrets/store.js")).getSecret(row.proxy_key_ref,db);
    expect(row.hash).toBe(K.hashApiKey(created.key));
    expect(row.proxy_key).toBeNull();
    expect(proxyKey).toMatch(/^t3m-api-/);

    const auth = K.authenticateApiKey(created.key, state);
    expect(auth).toMatchObject({ ok: true, principal: { kind: "user", id: created.apiKey.id, userId: a.id, scopes: ["threads:read", "threads:write", "models"] } });
    expect(K.apiKeyActive(created.apiKey.id, state)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect((await db.query<{ last_used_at: number }>("SELECT last_used_at FROM api_keys"))[0].last_used_at).toBeGreaterThan(0);

    // Only its own user can revoke it through the user route.
    await expect(K.userKeys.revoke(created.apiKey.id, admin.id)).rejects.toMatchObject({ status: 404 });
    const gone = await K.userKeys.revoke(created.apiKey.id, a.id, 1_000_000);
    expect(gone.proxyKey).toBe(proxyKey);
    expect(K.authenticateApiKey(created.key, state)).toBeUndefined();
    expect(K.apiKeyActive(created.apiKey.id, state)).toBe(false);
    expect(K.currentPrincipal(created.apiKey.id, state)).toBeUndefined();
    expect(K.userKeys.of(a.id)).toEqual([]);
    await expect(K.userKeys.revoke(created.apiKey.id, a.id)).rejects.toMatchObject({ status: 404 });
    // Its usage is still charged while requests may be running, then it's forgotten.
    expect(K.userKeys.attribution().map((k) => k.proxyKey)).toEqual([proxyKey]);
    await K.userKeys.prune(1_000_000 + K.REVOKED_KEY_RETENTION_MS - 1);
    expect(K.userKeys.attribution()).toHaveLength(1);
    await K.userKeys.prune(1_000_000 + K.REVOKED_KEY_RETENTION_MS + 1);
    expect(K.userKeys.attribution()).toEqual([]);
  });

  it("merge concurrent edits with the current row, so none is undone", async () => {
    const { alice: a } = await alice();
    const created = await K.userKeys.create(a.id, { name: "ci", envs: "*", scopes: ["threads:write", "models"] }, []);
    await Promise.all([
      K.userKeys.update(created.apiKey.id, a.id, { scopes: ["models"] }, []),
      K.userKeys.update(created.apiKey.id, a.id, { name: "renamed" }, []),
    ]);
    expect(K.userKeys.get(created.apiKey.id)).toMatchObject({ name: "renamed", scopes: ["models"] });
    expect(K.currentPrincipal(created.apiKey.id, state)).toMatchObject({ kind: "user", scopes: ["models"] });
  });

  it("refuse management scopes, other people's environments and a 21st key", async () => {
    const { alice: a } = await alice();
    await expect(K.userKeys.create(a.id, { name: "x", envs: "*", scopes: ["users:read"] }, [])).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/users:read/) });
    await expect(K.userKeys.create(a.id, { name: "x", envs: "*", scopes: [] }, [])).rejects.toMatchObject({ status: 400 });
    await expect(K.userKeys.create(a.id, { name: "x", envs: ["bob-env"], scopes: ["models"] }, ["alice-env"])).rejects.toMatchObject({ message: "You don't own bob-env." });
    const made = [];
    for (let i = 0; i < K.MAX_USER_API_KEYS; i++) made.push(await K.userKeys.create(a.id, { name: `k${i}`, envs: ["alice-env"], scopes: ["models"] }, ["alice-env"]));
    await expect(K.userKeys.create(a.id, { name: "one more", envs: "*", scopes: ["models"] }, [])).rejects.toMatchObject({ status: 409 });
    // Revoked keys don't count towards the cap.
    await K.userKeys.revoke(made[0].apiKey.id, a.id);
    await K.userKeys.create(a.id, { name: "one more", envs: "*", scopes: ["models"] }, []);
  });

  it("can be edited, and stop working when their user is disabled or deleted", async () => {
    const { alice: a, admin } = await alice();
    const created = await K.userKeys.create(a.id, { name: "ci", envs: "*", scopes: ["models"] }, []);
    const edited = await K.userKeys.update(created.apiKey.id, a.id, { name: "ci-2", scopes: ["envs:control"] }, []);
    expect(edited).toMatchObject({ name: "ci-2", scopes: ["envs:read", "envs:control"] });
    expect(K.authenticateApiKey(created.key, state)).toMatchObject({ ok: true, principal: { scopes: ["envs:read", "envs:control"] } });

    await U.users.update(a.id, { disabled: true }, admin.id);
    expect(K.authenticateApiKey(created.key, state)).toEqual({ ok: false, error: "This T3 Manager account is disabled" });
    expect(K.apiKeyActive(created.apiKey.id, state)).toBe(false);

    await U.owners.set("alice-env", null, admin.id);
    await U.users.remove(a.id, admin.id);
    await K.userKeys.reload();
    expect(await db.query("SELECT * FROM api_keys")).toEqual([]);
    expect(K.authenticateApiKey(created.key, state)).toBeUndefined();
  });
});

describe("management keys", () => {
  it("merges concurrent management edits and issues a legacy proxy key only once", async () => {
    const legacyKey=K.newApiKey();
    await S.settings.update({apiKeys:[{id:"legacy",name:"Old",hash:K.hashApiKey(legacyKey),hint:"abcd",envs:"*",createdAt:1}]});
    const [first,second]=await Promise.all([K.apiKeys.proxyKey("legacy"),K.apiKeys.proxyKey("legacy")]);
    expect(first).toBe(second);
    await Promise.all([K.apiKeys.update("legacy",{name:"Renamed"}),K.apiKeys.update("legacy",{scopes:["models"]})]);
    expect(K.apiKeys.list()[0]).toMatchObject({name:"Renamed",scopes:["models"]});
  });

  it("default to the legacy scopes, take scopes, and get a proxy key on first use", async () => {
    const legacyKey = K.newApiKey();
    await S.settings.update({ apiKeys: [{ id: "old", name: "old", hash: K.hashApiKey(legacyKey), hint: "abcd", envs: ["dev"], createdAt: 1 }] });
    expect(K.authenticateApiKey(legacyKey, state)).toMatchObject({ ok: true, principal: { kind: "management", envs: ["dev"], scopes: ["envs:read", "threads:read", "threads:write"] } });
    expect(K.apiKeys.list()[0]).toMatchObject({ kind: "management", scopes: ["envs:read", "threads:read", "threads:write"] });
    const pk = await K.apiKeys.proxyKey("old");
    expect(pk).toMatch(/^t3m-api-/);
    expect(await K.apiKeys.proxyKey("old")).toBe(pk);

    const created = await K.apiKeys.create({ name: "ops", envs: "*", scopes: ["envs:admin", "proxy:write"] }, "00000000-0000-4000-8000-000000000001");
    if (typeof created === "string") throw new Error(created);
    expect(created.apiKey.scopes).toEqual(["envs:read", "envs:admin", "proxy:read", "proxy:write"]);
    expect(K.authenticateApiKey(created.key, state)).toMatchObject({ ok: true, principal: { createdBy: "00000000-0000-4000-8000-000000000001" } });
    expect(await K.apiKeys.create({ name: "x", envs: "*", scopes: ["usage:read"] })).toMatch(/usage:read/);
    expect(await K.apiKeys.update(created.apiKey.id, { scopes: ["models"] })).toMatchObject({ scopes: ["models"] });
    expect(await K.apiKeys.update("nope", { name: "x" })).toBe("No such key");
  });
});
