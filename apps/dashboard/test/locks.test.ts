import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../server/db";
import type { LockDeps } from "../server/locks";
import type { EnvLockState, LockCatalog, LockSettingsResponse, SettingLock } from "../server/shared/types";
import { editorKind, enumValues, initialValue, parseEditorValue, settingLabel } from "../web/src/lib/settingLocks";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-locks-"));
let L: typeof import("../server/locks");
let store: { settingLocks: SettingLock[]; lockOrganization: string; lockCatalog: LockCatalog | null };
let deps: LockDeps;
let app: Hono;
let desktop: Hono;
let signedIn: { id: string; display_name: string; role: "admin" | "user" };
let owner: { id: string; username: string; displayName: string; role: "admin" | "user"; disabled: boolean } | undefined;
const catalog = (version = "0.10.0", key = "chatWidth") => ({ t3codeVersion: version, entries: [{ scope: "client" as const, key, label: "Chat width", jsonSchema: { type: "number", minimum: 200, maximum: 1000 }, default: 600 }] });
const lock = (key = "chatWidth"): SettingLock => ({ scope: "client", key, value: 600, lockedBy: "Admin", lockedById: "admin-id", lockedAt: 100 });

beforeAll(async () => { L = await import("../server/locks"); });
beforeEach(() => {
  store = { settingLocks: [], lockOrganization: "T3 Manager", lockCatalog: null };
  owner = { id: "admin-id", username: "admin", displayName: "Admin", role: "admin", disabled: false };
  deps = {
    ...L.defaultLockDeps, read: () => store, update: (patch) => { store = { ...store, ...patch }; },
    directory: { ensureLoaded: vi.fn(async () => {}), ownerOf: () => owner }, ready: () => true,
    envKeys: () => [{ env: "test-env", key: "env-secret" }], audit: vi.fn(async () => {}),
    now: () => 100, waiters: new L.LockWaiters(), pollMs: 40,
  };
  app = L.createEnvLocksApi(deps) as unknown as Hono;
  signedIn = { id: "admin-id", display_name: "Admin", role: "admin" };
  desktop = desktopApp();
});
// The real /api/desktop/v1 checks the desktop grant first; here `signedIn` is that person.
function desktopApp(): Hono {
  const d = new Hono<import("../server/desktopauth").DesktopAuthEnv>();
  d.onError((e, c) => c.json({ error: e.message }, ((e as { status?: number }).status ?? 500) as 400));
  d.use("*", async (c, next) => { c.set("desktop", { user: signedIn, grant: { device_name: "laptop" } } as never); await next(); });
  L.desktopLockRoutes(deps)(d);
  return d as unknown as Hono;
}
const dreq = (method: string, url: string, body?: unknown) => desktop.request(`/locks${url}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const req = (method: string, url: string, body?: unknown, signal?: AbortSignal) => app.request(url, { method, signal, headers: { Authorization: "Bearer env-secret", "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const state = async () => await (await req("GET", "/")).json() as EnvLockState;

describe("lock validation and state helpers", () => {
  it("validates scopes and keys including their length", () => {
    for (const key of ["chatWidth", "ui.panel-width_2", "a".repeat(200)]) expect(() => L.validateLockKey("client", key)).not.toThrow();
    for (const key of ["", ".a", "1a", "a..b", "a/b", "a-b", "a".repeat(201)]) expect(() => L.validateLockKey("server", key)).toThrow();
    expect(() => L.validateLockKey("device", "a")).toThrow(/Scope/);
  });
  it("requires a JSON value and limits serialized UTF-8 bytes", () => {
    for (const value of [null, false, 0, "", { nested: [1, true] }]) expect(L.validateLockValue({ value })).toEqual(value);
    for (const body of [null, [], {}, { value: undefined }, { value: NaN }, { value: { x: undefined } }, { value: 1n }]) expect(() => L.validateLockValue(body)).toThrow();
    const cycle: unknown[] = []; cycle.push(cycle);
    expect(() => L.validateLockValue({ value: cycle })).toThrow();
    expect(() => L.validateLockValue({ value: "a".repeat(65534) })).not.toThrow();
    expect(() => L.validateLockValue({ value: "é".repeat(32767) })).not.toThrow();
    expect(() => L.validateLockValue({ value: "é".repeat(32768) })).toThrow(/64 KB/);
    for (const value of ["a\u0000b", { ["k\u0000"]: 1 }]) expect(() => L.validateLockValue({ value })).toThrow(/NUL/);
  });
  it("trims organization and enforces limits", () => {
    expect(L.validateOrganization("  BloxBlast  ")).toBe("BloxBlast");
    for (const name of [null, " ", "a".repeat(81), "Blox\u0000Blast"]) expect(() => L.validateOrganization(name)).toThrow();
    expect(L.validateOrganization("a".repeat(80))).toHaveLength(80);
  });
  it("upserts uniquely, removes idempotently, and enforces the 500-lock cap", () => {
    const locks = [lock()];
    expect(L.upsertLock(locks, { ...lock(), value: false, lockedAt: 200 })).toEqual([{ ...lock(), value: false, lockedAt: 200 }]);
    expect(L.upsertLock(locks, { ...lock(), scope: "server" })).toHaveLength(2);
    expect(L.removeLock(locks, "server", "chatWidth")).toEqual(locks);
    expect(L.removeLock(locks, "client", "chatWidth")).toEqual([]);
    const full = Array.from({ length: 500 }, (_, i) => lock(`key${i}`));
    expect(() => L.upsertLock(full, lock())).toThrow(/500/);
    expect(L.upsertLock(full, lock("key0"))).toHaveLength(500);
    expect(locks[0].value).toBe(600);
  });
  it("versions change with organization, locks or management permission", () => {
    const version = L.lockVersion("Org", [], false);
    expect(L.lockVersion("Org", [], false)).toBe(version);
    expect(new Set([version, L.lockVersion("Other", [], false), L.lockVersion("Org", [lock()], false), L.lockVersion("Org", [], true)]).size).toBe(4);
  });
  it("validates catalog shape and size", () => {
    expect(L.validateCatalog(catalog(), 123).reportedAt).toBe(123);
    for (const body of [null, {}, { ...catalog(), entries: [] }, { ...catalog(), entries: Array(2001).fill(catalog().entries[0]) }, { ...catalog(), entries: [{ ...catalog().entries[0], scope: "bad" }] }, { ...catalog(), entries: [{ ...catalog().entries[0], key: "bad/key" }] }, { ...catalog(), entries: [{ ...catalog().entries[0], jsonSchema: [] }] }, { ...catalog(), entries: [{ ...catalog().entries[0], jsonSchema: null }] }, { ...catalog(), t3codeVersion: 123 }, { ...catalog(), padding: "x".repeat(1024 * 1024) }]) expect(() => L.validateCatalog(body, 123)).toThrow();
  });
  it("never lets an environment manage locks, even an active admin's (its agents can read the key)", async () => {
    expect((await L.envLockState("test-env", deps)).canManage).toBe(false);
  });
});

describe("environment locks API", () => {
  it("requires env-key authentication on all routes", async () => {
    for (const [method, url] of [["GET", "/"], ["PUT", "/client/chatWidth"], ["DELETE", "/client/chatWidth"], ["POST", "/catalog"]]) {
      expect((await app.request(url, { method })).status).toBe(401);
      expect((await app.request(url, { method, headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    }
  });
  it("refuses lock changes with the proxy key and says where they moved", async () => {
    for (const method of ["PUT", "DELETE"]) {
      const response = await req(method, "/client/chatWidth", { value: 0 });
      expect(response.status).toBe(410);
      expect(await response.json()).toMatchObject({ code: "moved_to_desktop" });
    }
    expect(store.settingLocks).toEqual([]);
    expect(deps.audit).not.toHaveBeenCalled();
  });
  it("lets only admins change locks from the desktop app", async () => {
    signedIn = { ...signedIn, role: "user" };
    for (const method of ["PUT", "DELETE"]) {
      const response = await dreq(method, "/client/chatWidth", { value: 0 });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Only an admin can change locks" });
    }
    expect(store.settingLocks).toEqual([]);
  });
  it("sets, replaces, gets and idempotently deletes locks from the desktop app with decoded path keys and audit", async () => {
    const response = await dreq("PUT", "/client/ui%2Echat-width", { value: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ organization: "T3 Manager", locks: [{ ...lock("ui.chat-width"), value: false }] });
    expect(deps.audit).toHaveBeenCalledWith("admin-id", "lock.set", "client:ui.chat-width", { via: "desktop:laptop", value: false });
    await dreq("PUT", "/client/ui.chat-width", { value: null });
    expect((await state()).locks).toEqual([{ ...lock("ui.chat-width"), value: null }]);
    expect((await dreq("DELETE", "/client/ui.chat-width")).status).toBe(200);
    expect(deps.audit).toHaveBeenLastCalledWith("admin-id", "lock.remove", "client:ui.chat-width", { via: "desktop:laptop" });
    const count = vi.mocked(deps.audit).mock.calls.length;
    await dreq("DELETE", "/client/ui.chat-width");
    expect(deps.audit).toHaveBeenCalledTimes(count);
    expect((await (await dreq("GET", "")).json() as { locks: unknown[] }).locks).toEqual([]);
  });
  it("rejects invalid scope, key, missing or oversize values and malformed JSON", async () => {
    for (const [url, body] of [["/other/a", { value: 1 }], ["/client/a%2Fb", { value: 1 }], ["/client/a", {}], ["/client/a", { value: "x".repeat(65536) }]] as const) expect((await dreq("PUT", url, body)).status).toBe(400);
    const malformed = await desktop.request("/locks/client/a", { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{" });
    expect(malformed.status).toBe(400);
    expect((await desktop.request("/locks/client/a", { method: "PUT", body: JSON.stringify({ value: "x".repeat(70 * 1024) }) })).status).toBe(413);
    expect((await dreq("DELETE", "/other/a")).status).toBe(400);
    expect(deps.audit).not.toHaveBeenCalled();
  });
  it("accepts catalog reports from any authenticated env and replaces only newer versions", async () => {
    owner!.role = "user";
    expect((await req("POST", "/catalog", catalog("0.9.0"))).status).toBe(204);
    await req("POST", "/catalog", catalog("0.10.0"));
    await req("POST", "/catalog", catalog("0.9.0", "older"));
    expect(store.lockCatalog?.entries[0].key).toBe("chatWidth");
    await req("POST", "/catalog", catalog("0.10.0", "equal"));
    expect(store.lockCatalog?.entries[0].key).toBe("chatWidth");
    expect((await req("POST", "/catalog", { entries: [] })).status).toBe(400);
    expect((await req("POST", "/catalog", { ...catalog(), padding: "a".repeat(1024 * 1024) })).status).toBe(400);
    for (const version of ["", "x1", "1".repeat(65), "1 2"]) expect((await req("POST", "/catalog", catalog(version))).status).toBe(400);
    expect(deps.audit).not.toHaveBeenCalled();
  });
  it("prefers catalogs from admin-owned environments over newer ones from other environments", async () => {
    await req("POST", "/catalog", catalog("0.9.0", "admin"));
    expect(store.lockCatalog).toMatchObject({ fromAdmin: true, entries: [{ key: "admin" }] });
    owner!.role = "user";
    await req("POST", "/catalog", catalog("999.0.0", "spoofed"));
    expect(store.lockCatalog?.entries[0].key).toBe("admin");
    owner!.role = "admin";
    await req("POST", "/catalog", catalog("0.8.0", "older"));
    expect(store.lockCatalog?.entries[0].key).toBe("admin");
    await req("POST", "/catalog", catalog("0.10.0", "newer"));
    expect(store.lockCatalog?.entries[0].key).toBe("newer");
  });
  it("applies nothing when the audit record can't be written", async () => {
    store.settingLocks = [lock("kept")];
    deps.audit = vi.fn(async () => { throw new Error("audit down"); });
    app = L.createEnvLocksApi(deps) as unknown as Hono;
    desktop = desktopApp();
    const before = (await state()).version;
    expect((await dreq("PUT", "/client/chatWidth", { value: 700 })).status).toBe(500);
    expect((await dreq("DELETE", "/client/kept")).status).toBe(500);
    expect(store.settingLocks).toEqual([lock("kept")]);
    expect((await state()).version).toBe(before);
  });
  it("returns immediately for a different since and returns unchanged state at timeout", async () => {
    const first = await state();
    expect((await req("GET", "/?since=old")).status).toBe(200);
    expect(deps.waiters.size).toBe(0);
    expect(await (await req("GET", `/?since=${first.version}`)).json()).toEqual(first);
    expect(deps.waiters.size).toBe(0);
  });
  it("wakes on a lock change and removes the waiter", async () => {
    deps.pollMs = 2000;
    app = L.createEnvLocksApi(deps) as unknown as Hono;
    desktop = desktopApp();
    const first = await state();
    const pending = req("GET", `/?since=${first.version}`);
    await vi.waitFor(() => expect(deps.waiters.size).toBe(1));
    await dreq("PUT", "/server/theme", { value: "dark" });
    const next = await (await pending).json() as EnvLockState;
    expect(next.version).not.toBe(first.version);
    expect(next.locks[0].value).toBe("dark");
    expect(deps.waiters.size).toBe(0);
  });
  it("cleans up aborted long-polls", async () => {
    deps.pollMs = 2000;
    app = L.createEnvLocksApi(deps) as unknown as Hono;
    const controller = new AbortController();
    const pending = req("GET", `/?since=${(await state()).version}`, undefined, controller.signal);
    await vi.waitFor(() => expect(deps.waiters.size).toBe(1));
    controller.abort();
    await pending;
    expect(deps.waiters.size).toBe(0);
  });
});

describe("schema-driven lock value editing", () => {
  it("uses enum and const unions, including falsy choices", () => {
    const schema = { anyOf: [{ const: false }, { const: null }, { enum: [0, ""] }] };
    expect(enumValues(schema)).toEqual([false, null, 0, ""]);
    expect(editorKind(schema)).toBe("enum");
    expect(enumValues({ anyOf: [{ type: "string" }, { const: false }] })).toBeUndefined();
    const entry = { ...catalog().entries[0], jsonSchema: schema, default: false };
    expect(initialValue(entry)).toBe("false");
    expect(parseEditorValue(entry, "null")).toEqual({ value: null });
  });
  it("honors numeric bounds and integers; validates JSON and preserves empty strings", () => {
    const entry = catalog().entries[0];
    expect(initialValue(entry)).toBe("600");
    expect(parseEditorValue(entry, "199").error).toMatch(/Minimum/);
    expect(parseEditorValue(entry, "1001").error).toMatch(/Maximum/);
    expect(parseEditorValue(entry, "").error).toBeTruthy();
    expect(parseEditorValue({ ...entry, jsonSchema: { type: "integer" } }, "2.5").error).toMatch(/whole/);
    expect(parseEditorValue({ ...entry, jsonSchema: { type: "string" } }, "")).toEqual({ value: "" });
    expect(parseEditorValue({ ...entry, jsonSchema: {} }, "{").error).toMatch(/JSON/);
    expect(settingLabel({ key: "chatWidth" })).toBe("Chat width");
  });
});

describe("session-authenticated admin lock routes and settings persistence", () => {
  let db: Db;
  let realApp: Hono;
  let S: typeof import("../server/settings");
  let U: typeof import("../server/users");
  let adminId: string;
  let adminCookie: string;
  let userCookie: string;
  beforeAll(async () => {
    const D = await import("../server/db");
    db = await D.pgliteDb(); await D.migrate(db); D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
    U = await import("../server/users");
    const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    const user = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
    adminId = admin.id;
    adminCookie = `t3m_sid=${(await U.sessions.create(admin.id)).token}`;
    userCookie = `t3m_sid=${(await U.sessions.create(user.id)).token}`;
    S = await import("../server/settings");
    await S.settings.patchEnv("root-env", { proxyKey: "real-env-key" });
    await U.owners.set("root-env", admin.id, admin.id);
    const { envs } = await import("../server/envs");
    vi.spyOn(envs, "list").mockResolvedValue([]);
    realApp = (await import("../server/index")).app as unknown as Hono;
  }, 60_000);
  beforeEach(async () => { if (db) { await S.settings.update({ settingLocks: [], lockOrganization: "T3 Manager", lockCatalog: null }); await db.exec("DELETE FROM audit_log"); } });
  afterAll(async () => { vi.restoreAllMocks(); if (db) await db.close(); });
  const adminReq = (method: string, url: string, body?: unknown, cookie = adminCookie) => realApp.request(url, { method, headers: { Cookie: cookie, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  it("requires sessions and admin role", async () => {
    for (const [method, url] of [["GET", "/api/settings/locks"], ["PUT", "/api/settings/locks/client/chatWidth"], ["DELETE", "/api/settings/locks/client/chatWidth"], ["PUT", "/api/settings/lock-organization"], ["DELETE", "/api/settings/lock-catalog"]]) {
      expect((await adminReq(method, url, undefined, "")).status).toBe(401);
      expect((await adminReq(method, url, undefined, userCookie)).status).toBe(403);
    }
  });
  it("sets and removes locks, updates organization, preserves fields and records audit details", async () => {
    expect(await (await adminReq("GET", "/api/settings/locks")).json()).toEqual({ organization: "T3 Manager", locks: [], catalog: null });
    const set = await adminReq("PUT", "/api/settings/locks/client/chatWidth", { value: 0 });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ organization: "T3 Manager", locks: [expect.objectContaining({ value: 0, lockedBy: "Root", lockedById: adminId })] });
    expect((await adminReq("PUT", "/api/settings/locks/server/key", {})).status).toBe(400);
    expect((await adminReq("PUT", "/api/settings/lock-organization", { organization: "  BloxBlast  " })).status).toBe(200);
    expect((await adminReq("PUT", "/api/settings/lock-organization", { organization: " " })).status).toBe(400);
    const general = await (await adminReq("GET", "/api/settings")).json() as Record<string, unknown>;
    for (const key of ["settingLocks", "lockOrganization", "lockCatalog"]) expect(general).not.toHaveProperty(key);
    await adminReq("PUT", "/api/settings", { settingLocks: [], lockOrganization: "Clobbered", lockCatalog: null });
    expect(S.settings.raw.lockOrganization).toBe("BloxBlast");
    expect(S.settings.raw.settingLocks).toHaveLength(1);
    const saved = (await db.query<{value: {settingLocks: {value:unknown}[]}}>("SELECT value FROM app_settings WHERE domain='locks'"))[0].value;
    expect(saved.settingLocks[0].value).toBe(0);
    await adminReq("DELETE", "/api/settings/locks/client/chatWidth");
    await adminReq("DELETE", "/api/settings/locks/client/chatWidth");
    const records = await db.query<{ actor: string; action: string; target: string; detail: unknown }>("SELECT actor, action, target, detail FROM audit_log WHERE action LIKE 'lock.%' ORDER BY id");
    expect(records).toEqual([
      { actor: adminId, action: "lock.set", target: "client:chatWidth", detail: { via: "dashboard", value: 0 } },
      { actor: adminId, action: "lock.organization", target: null, detail: { via: "dashboard", organization: "BloxBlast" } },
      { actor: adminId, action: "lock.remove", target: "client:chatWidth", detail: { via: "dashboard" } },
    ]);
  });
  it("lets an admin clear the reported catalog", async () => {
    await S.settings.update({ lockCatalog: { ...catalog(), reportedAt: 1 } });
    const cleared = await adminReq("DELETE", "/api/settings/lock-catalog");
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ catalog: null });
    expect(S.settings.raw.lockCatalog).toBeNull();
    const records = await db.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'lock.%'");
    expect(records).toEqual([{ action: "lock.catalog.clear" }]);
  });
  it("mounts the env API and wakes on admin organization and directory changes", async () => {
    const envApp = (await import("../server/index")).envApp;
    const envReq = (url: string) => envApp.request(url, { headers: { Authorization: "Bearer real-env-key" } });
    const first = await (await envReq("/api/env/locks")).json() as EnvLockState;
    expect(first.canManage).toBe(false);
    let pending = envReq(`/api/env/locks?since=${first.version}`);
    await vi.waitFor(() => expect(L.lockWaiters.size).toBe(1));
    await adminReq("PUT", "/api/settings/lock-organization", { organization: "BloxBlast" });
    const next = await (await pending).json() as EnvLockState;
    expect(next.organization).toBe("BloxBlast");
    pending = envReq(`/api/env/locks?since=${next.version}`);
    await vi.waitFor(() => expect(L.lockWaiters.size).toBe(1));
    await adminReq("PUT", "/api/settings/locks/client/chatWidth", { value: 640 });
    expect((await (await pending).json() as EnvLockState).locks).toMatchObject([{ key: "chatWidth", value: 640 }]);
    const data = await (await adminReq("GET", "/api/settings/locks")).json() as LockSettingsResponse;
    expect(data.organization).toBe("BloxBlast");
  });
});
