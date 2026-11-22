import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../server/db";
import type { Deps } from "../server/shares";
import type { DesktopAuthEnv } from "../server/desktopauth";
import { HttpError } from "../server/httperror";
import type { IncomingShare, MyShares, ShareCreateInput, ShareCreateResponse, ShareOutgoingResponse, ShareReceivedResponse, ShareUsersResponse } from "../server/shared/types";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-shares-"));
let db: Db;
let U: typeof import("../server/users");
let S: typeof import("../server/shares");
let app: Hono;
let desktop: Hono;
let realApp: Hono;
let now: number;
let deps: Deps;
let admin: import("../server/users").UserRow;
let alice: typeof admin;
let bob: typeof admin;
let carol: typeof admin;
let disabled: typeof admin;
let cookies: Record<string, string>;
let revoke: ReturnType<typeof vi.fn<Deps["revokeSession"]>>;

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  const { envs } = await import("../server/envs");
  vi.spyOn(envs, "list").mockResolvedValue([]);
  revoke = vi.spyOn(envs, "revokeSession").mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  S = await import("../server/shares");
  realApp = (await import("../server/index")).app as unknown as Hono;
}, 60_000);
afterAll(async () => { vi.restoreAllMocks(); await db.close(); });

beforeEach(async () => {
  await db.exec("DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log; DELETE FROM desktop_session_cleanup; DELETE FROM env_identities;");
  now = Date.now();
  revoke.mockReset().mockResolvedValue(undefined);
  admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  bob = await U.users.create({ username: "bob", displayName: "Bob", password: "password-1", role: "user" }, admin.id);
  carol = await U.users.create({ username: "carol", displayName: "Carol", password: "password-1", role: "user" }, admin.id);
  disabled = await U.users.create({ username: "disabled", displayName: "Disabled", password: "password-1", role: "user" }, admin.id);
  await U.users.update(disabled.id, { disabled: true }, admin.id);
  await U.owners.set("alice-env", alice.id, admin.id);
  await U.owners.set("bob-env", bob.id, admin.id);
  await U.owners.set("root-env", admin.id, admin.id);
  cookies = {};
  for (const u of [admin, alice, bob, carol]) cookies[u.id] = `t3m_sid=${(await U.sessions.create(u.id)).token}`;
  deps = {
    db: () => db, directory: U.directory, now: () => now,
    envKeys: () => ["alice-env", "bob-env", "root-env", "unowned"].map((env) => ({ env, key: `key-${env}` })),
    baseUrlFor: vi.fn(async (env) => `https://${env}.tailnet.ts.net`),
    revokeSession: revoke,
    environmentId: vi.fn(async (env) => envIds[env] ?? `t3-${env}`),
    runningEnvs: async () => [],
  };
  app = S.createEnvSharesApi(deps) as unknown as Hono;
  // The real /api/desktop/v1 checks a desktop grant first; here a header names the signed-in user.
  const d = new Hono<DesktopAuthEnv>();
  d.onError((e, c) => c.json({ error: e.message }, (e instanceof HttpError ? e.status : 500) as 400));
  d.use("*", async (c, next) => {
    const user = (await db.query<import("../server/users").UserRow>("SELECT * FROM users WHERE id = $1", [c.req.header("x-user")]))[0];
    c.set("desktop", { user, grant: { device_name: "test" } } as DesktopAuthEnv["Variables"]["desktop"]);
    await next();
  });
  S.desktopShareRoutes(deps)(d);
  desktop = d as unknown as Hono;
});
const envIds: Record<string, string> = { "alice-env": "t3-env-1", "bob-env": "t3-env-2", "root-env": "t3-env-3" };
const ownerOf = (env: string) => env === "bob-env" ? bob.id : env === "root-env" ? admin.id : alice.id;
function desktopReq(method: string, url: string, userId: string, body?: unknown) {
  return desktop.request(url, { method, headers: { "x-user": userId, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function post(over: Partial<ShareCreateInput> = {}, env = "alice-env", userId = ownerOf(env)) {
  return desktopReq("POST", "/shares", userId, { env, ...input(over) });
}

function req(method: string, url: string, body?: unknown, env = "alice-env", key = `key-${env}`) {
  return app.request(url, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function cookieReq(method: string, url: string, userId = alice.id) {
  return realApp.request(url, { method, headers: { Cookie: cookies[userId], "Content-Type": "application/json" } });
}
function input(over: Partial<ShareCreateInput> = {}): ShareCreateInput {
  return { threadId: "thread-1", threadTitle: "Build a feature", environmentId: "t3-env-1", permission: "read-send",
    expiresAt: new Date(now + 3600_000).toISOString(), recipients: [{ userId: bob.id, sessionId: "session-bob", sessionToken: "secret-token-bob" }], ...over };
}
async function create(over: Partial<ShareCreateInput> = {}, env = "alice-env") {
  const res = await post({ environmentId: envIds[env], ...over }, env);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as ShareCreateResponse).shares;
}
async function outgoing(env = "alice-env") {
  return (await (await req("GET", "/outgoing", undefined, env)).json() as ShareOutgoingResponse).shares;
}
async function incoming(userId = bob.id) {
  const res = await desktopReq("GET", "/shares/incoming", userId);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json() as { shares: IncomingShare[] }).shares;
}
async function ended(id: string) {
  return (await db.query<{ ended_at: number | null; end_reason: string | null }>("SELECT ended_at, end_reason FROM thread_shares WHERE id = $1", [id]))[0];
}

describe("environment thread sharing", () => {
  it("requires an environment proxy key on every route", async () => {
    for (const [method, route, body] of [["GET", "/users"], ["POST", "/", input()], ["GET", "/outgoing"], ["GET", "/incoming"], ["GET", "/received"], ["POST", "/x/end", { reason: "stopped" }]] as const) {
      expect((await req(method, route, body, "alice-env", "wrong")).status).toBe(401);
      expect((await app.request(route, { method, headers: { Cookie: cookies[alice.id] } })).status).toBe(401);
    }
  });

  it("never creates shares or hands out credentials with the proxy key (agents can read it)", async () => {
    for (const [method, route, body] of [["POST", "/", input()], ["GET", "/incoming"], ["GET", "/users"]] as const) {
      const res = await req(method, route, body, "bob-env");
      expect(res.status, route).toBe(410);
      expect(await res.json()).toMatchObject({ code: "moved_to_desktop" });
    }
    expect(await db.query("SELECT * FROM thread_shares")).toEqual([]);
  });

  it("lists active users other than the signed-in person, sorted by name, with environment availability", async () => {
    const res = await desktopReq("GET", "/shares/users", alice.id);
    const { users } = await res.json() as ShareUsersResponse;
    expect(users).toEqual([
      { id: bob.id, username: "bob", displayName: "Bob", hasEnvironment: true },
      { id: carol.id, username: "carol", displayName: "Carol", hasEnvironment: false },
      { id: admin.id, username: "root", displayName: "Root", hasEnvironment: true },
    ]);
  });

  it("validates expiry, recipients, permissions and required fields", async () => {
    for (const patch of [
      { expiresAt: new Date(now - 1000).toISOString() },
      { expiresAt: new Date(now + 59_000).toISOString() },
      { expiresAt: new Date(now + 24 * 3600_000 + 60_001).toISOString() },
      { expiresAt: "not-a-date" },
      { recipients: [{ userId: alice.id, sessionId: "s", sessionToken: "t" }] },
      { recipients: [{ userId: disabled.id, sessionId: "s", sessionToken: "t" }] },
      { recipients: [{ userId: "00000000-0000-4000-8000-000000000000", sessionId: "s", sessionToken: "t" }] },
      { recipients: [...input().recipients, ...input().recipients] },
      { recipients: [] },
      { recipients: Array.from({ length: 21 }, () => input().recipients[0]) },
      { recipients: [{ userId: bob.id, sessionId: "", sessionToken: "t" }] },
      { threadId: "" }, { environmentId: "" }, { permission: "admin" },
    ]) {
      const res = await post(patch as Partial<ShareCreateInput>);
      expect(res.status, JSON.stringify(patch)).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect((await post({}, "unowned", alice.id)).status).toBe(403);
    expect(await db.query("SELECT * FROM thread_shares")).toEqual([]);
    await create({ expiresAt: new Date(now + 24 * 3600_000 + 60_000).toISOString() });
    await create({ expiresAt: new Date(now + 59_001).toISOString() });
  });

  it("creates and lists shares with credentials only in incoming", async () => {
    const [share] = await create();
    expect(share).toEqual({ id: expect.any(String), threadId: "thread-1", recipient: { id: bob.id, username: "bob", displayName: "Bob" }, permission: "read-send", createdAt: new Date(now).toISOString(), expiresAt: input().expiresAt });
    expect(await outgoing()).toEqual([{ id: share.id, threadId: "thread-1", recipientUserId: bob.id, permission: "read-send", expiresAt: input().expiresAt,
      createdAt: new Date(now).toISOString(), recipient: { id: bob.id, username: "bob", displayName: "Bob" }, sessionId: "session-bob" }]);
    const received = (await (await req("GET", "/received", undefined, "bob-env")).json() as ShareReceivedResponse).shares;
    expect(received).toEqual([{ id: share.id, owner: { id: alice.id, username: "alice", displayName: "Alice" }, threadId: "thread-1", threadTitle: "Build a feature",
      permission: "read-send", createdAt: new Date(now).toISOString(), expiresAt: input().expiresAt }]);
    expect(await incoming()).toEqual([{
      id: share.id, owner: { id: alice.id, username: "alice", displayName: "Alice" }, threadId: "thread-1", threadTitle: "Build a feature", permission: "read-send",
      createdAt: new Date(now).toISOString(), expiresAt: input().expiresAt, environmentId: "t3-env-1", baseUrl: "https://alice-env.tailnet.ts.net", token: "secret-token-bob",
    }]);
    const ownerMe = await (await cookieReq("GET", "/api/me/shares")).json() as MyShares;
    expect(ownerMe.outgoing).toHaveLength(1);
    expect(ownerMe.incoming).toEqual([]);
    expect(ownerMe.outgoing[0]).toMatchObject({ threadTitle: "Build a feature", owner_env: "alice-env", recipient: { displayName: "Bob" } });
    const recipientMe = await (await cookieReq("GET", "/api/me/shares", bob.id)).json() as MyShares;
    expect(recipientMe.incoming[0].owner.displayName).toBe("Alice");
    for (const result of [share, await outgoing(), received, ownerMe, recipientMe, await db.query("SELECT * FROM audit_log")]) {
      expect(JSON.stringify(result)).not.toContain("secret-token-bob");
      expect(JSON.stringify(result)).not.toContain('"token"');
      expect(JSON.stringify(result)).not.toContain("baseUrl");
    }
  });

  it("skips incoming without a connection or known base URL", async () => {
    await create();
    vi.mocked(deps.baseUrlFor).mockResolvedValue(undefined);
    expect(await incoming()).toEqual([]);
    vi.mocked(deps.baseUrlFor).mockResolvedValue("https://alice.ts.net");
    await db.query("DELETE FROM share_connections");
    expect(await incoming()).toEqual([]);
  });

  it("replaces a share and updates the single recipient connection without revoking it", async () => {
    const [old] = await create();
    const [fresh] = await create({ permission: "read", recipients: [{ userId: bob.id, sessionId: "fresh-session", sessionToken: "fresh-secret" }] });
    expect(await ended(old.id)).toEqual({ ended_at: now, end_reason: "replaced" });
    expect((await outgoing()).map((s) => s.id)).toEqual([fresh.id]);
    expect((await incoming())[0].token).toBe("fresh-secret");
    expect(await db.query("SELECT session_id FROM share_connections")).toEqual([{ session_id: "fresh-session" }]);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("ends idempotently only from the owning environment and revokes only the last share", async () => {
    const [first] = await create();
    const [second] = await create({ threadId: "thread-2" });
    expect((await req("POST", `/${first.id}/end`, { reason: "settled" }, "bob-env")).status).toBe(404);
    expect((await req("POST", "/not-an-id/end", { reason: "stopped" })).status).toBe(404);
    expect((await req("POST", `/${first.id}/end`, { reason: "invalid" })).status).toBe(400);
    expect((await req("POST", `/${first.id}/end`, { reason: "settled" })).status).toBe(200);
    expect(revoke).not.toHaveBeenCalled();
    expect(await ended(first.id)).toEqual({ ended_at: now, end_reason: "settled" });
    expect((await req("POST", `/${second.id}/end`, { reason: "archived" })).status).toBe(200);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("alice-env", "session-bob");
    expect(await db.query("SELECT * FROM share_connections")).toEqual([]);
    expect((await req("POST", `/${second.id}/end`, { reason: "deleted" })).status).toBe(200);
    expect((await ended(second.id)).end_reason).toBe("archived");
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it("shares with multiple recipients and uses the latest connection across their threads", async () => {
    const shares = await create({ recipients: [...input().recipients, { userId: carol.id, sessionId: "session-carol", sessionToken: "secret-carol" }] });
    expect(shares.map((s) => s.recipient.id)).toEqual([bob.id, carol.id]);
    expect(await db.query("SELECT * FROM share_connections")).toHaveLength(2);
    await create({ threadId: "thread-2", recipients: [{ userId: bob.id, sessionId: "fresh-bob", sessionToken: "fresh-token" }] });
    expect((await incoming()).map((s) => s.token)).toEqual(["fresh-token", "fresh-token"]);
    expect(await db.query("SELECT * FROM share_connections")).toHaveLength(2);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("rolls back a batch if any recipient is invalid", async () => {
    await create();
    expect((await post({ recipients: [...input().recipients, { userId: disabled.id, sessionId: "bad", sessionToken: "bad" }] })).status).toBe(400);
    expect(await outgoing()).toHaveLength(1);
    expect((await incoming())[0].token).toBe("secret-token-bob");
    expect(await db.query("SELECT * FROM thread_shares")).toHaveLength(1);
  });

  it("hides expired shares from all listings", async () => {
    const [share] = await create();
    now += 3600_000;
    expect(await outgoing()).toEqual([]);
    expect(await incoming()).toEqual([]);
    await db.query("UPDATE thread_shares SET expires_at = $1 WHERE id = $2", [Date.now() - 1, share.id]);
    expect(await (await cookieReq("GET", "/api/me/shares")).json()).toEqual({ outgoing: [], incoming: [] });
  });
});

describe("desktop share registration and environment ids", () => {
  it("lets only the environment's owner register its shares, admins included", async () => {
    expect((await post({}, "alice-env", bob.id)).status).toBe(403);
    expect((await post({}, "alice-env", admin.id)).status).toBe(403);
    expect((await post({}, "alice-env", alice.id)).status).toBe(200);
    const [row] = await db.query<{ detail: { via: string } }>("SELECT detail FROM audit_log WHERE action = 'share.create'");
    expect(row.detail.via).toBe("desktop");
  });

  it("refuses an environment id the environment doesn't report", async () => {
    expect((await post({ environmentId: "t3-env-2" })).status).toBe(409);
    expect(await db.query("SELECT * FROM thread_shares")).toEqual([]);
  });

  it("never lets a second environment claim a pinned id, and moves a pin when an id changes", async () => {
    await create();
    envIds["bob-env"] = "t3-env-1";
    try {
      const res = await post({ environmentId: "t3-env-1", recipients: [{ userId: carol.id, sessionId: "s", sessionToken: "t" }] }, "bob-env");
      expect(res.status).toBe(409);
      expect((await res.json() as { error: string }).error).toContain("same T3 environment id");
      expect(await db.query("SELECT env_name, environment_id FROM env_identities ORDER BY env_name")).toEqual([{ env_name: "alice-env", environment_id: "t3-env-1" }]);
    } finally { envIds["bob-env"] = "t3-env-2"; }
    envIds["alice-env"] = "t3-env-1b";
    try {
      await create({ environmentId: "t3-env-1b", threadId: "thread-2" });
      expect((await incoming()).map((s) => s.environmentId)).toEqual(["t3-env-1b", "t3-env-1b"]);
    } finally { envIds["alice-env"] = "t3-env-1"; }
    await S.forgetIdentity("alice-env", deps);
    expect(await db.query("SELECT * FROM env_identities")).toEqual([]);
  });

  it("gives incoming credentials only to the recipient's own sign-in", async () => {
    await create();
    expect(await incoming(carol.id)).toEqual([]);
    expect(await incoming(alice.id)).toEqual([]);
    expect((await incoming(bob.id)).map((s) => s.token)).toEqual(["secret-token-bob"]);
  });
});

describe("migration 11", () => {
  it("ends the shares created with proxy keys and drops their credentials", async () => {
    const D = await import("../server/db");
    const { MIGRATIONS } = await import("../server/migrations");
    const fresh = await D.pgliteDb();
    try {
      await fresh.exec("CREATE TABLE schema_migrations (id integer PRIMARY KEY, name text NOT NULL, applied_at bigint NOT NULL)");
      for (const m of MIGRATIONS.filter((m) => m.id < 11)) {
        await fresh.exec(m.sql);
        await fresh.query("INSERT INTO schema_migrations VALUES ($1, $2, 0)", [m.id, m.name]);
      }
      const u = "00000000-0000-4000-8000-000000000001";
      await fresh.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES ($1,'u','U','x','user',0)", [u]);
      await fresh.query(`INSERT INTO thread_shares (id, owner_user_id, owner_env, owner_environment_id, thread_id, thread_title, recipient_user_id, permission, created_at, expires_at)
        VALUES ('00000000-0000-4000-8000-000000000002',$1,'e','forged','t','T',$1,'read',0,$2)`, [u, Date.now() + 3600_000]);
      await fresh.query("INSERT INTO share_connections (owner_env, recipient_user_id, token, session_id, environment_id, updated_at) VALUES ('e',$1,'tok','s','forged',0)", [u]);
      expect(await D.migrate(fresh)).toBe(MIGRATIONS.length - 10);
      expect(await fresh.query("SELECT end_reason FROM thread_shares")).toEqual([{ end_reason: "security-update" }]);
      expect(await fresh.query("SELECT * FROM share_connections")).toEqual([]);
    } finally { await fresh.close(); }
  });
});

describe("dashboard stops and lifecycle cleanup", () => {
  it.each(["owner", "recipient", "admin"])("allows a stop by the %s", async (who) => {
    const [s] = await create();
    const userId = who === "owner" ? alice.id : who === "recipient" ? bob.id : admin.id;
    expect((await cookieReq("POST", `/api/me/shares/${s.id}/stop`, userId)).status).toBe(200);
    expect((await ended(s.id)).end_reason).toBe("stopped");
    expect(revoke).toHaveBeenCalledExactlyOnceWith("alice-env", "session-bob");
    expect(await incoming()).toEqual([]);
  });

  it("forbids a third user, requires sign-in, and validates missing ids", async () => {
    const [s] = await create();
    expect((await cookieReq("POST", `/api/me/shares/${s.id}/stop`, carol.id)).status).toBe(403);
    expect((await realApp.request("/api/me/shares")).status).toBe(401);
    expect((await cookieReq("POST", "/api/me/shares/bad/stop")).status).toBe(404);
    expect((await cookieReq("POST", "/api/me/shares/00000000-0000-4000-8000-000000000000/stop")).status).toBe(404);
    expect(await outgoing()).toHaveLength(1);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("keeps a connection when stopping only one of multiple threads", async () => {
    const [s] = await create();
    await create({ threadId: "another-thread" });
    expect((await cookieReq("POST", `/api/me/shares/${s.id}/stop`)).status).toBe(200);
    expect(await db.query("SELECT * FROM share_connections")).toHaveLength(1);
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each(["disabled", "password", "temporary", "removed"])("ends owned and received shares when a user is %s", async (action) => {
    const [received] = await create();
    const [owned] = await create({ recipients: [{ userId: carol.id, sessionId: "session-carol", sessionToken: "secret-carol" }] }, "bob-env");
    if (action === "disabled") await U.users.update(bob.id, { disabled: true }, admin.id);
    if (action === "password" || action === "temporary") await U.users.setPassword(bob.id, "new-password", { temporary: action === "temporary", actor: admin.id });
    if (action === "removed") {
      await U.owners.set("bob-env", null, admin.id);
      await U.users.remove(bob.id, admin.id);
    } else {
      expect((await ended(received.id)).ended_at).not.toBeNull();
      expect((await ended(owned.id)).ended_at).not.toBeNull();
    }
    expect(revoke).toHaveBeenCalledWith("alice-env", "session-bob");
    expect(revoke).toHaveBeenCalledWith("bob-env", "session-carol");
    expect(await db.query("SELECT * FROM share_connections")).toEqual([]);
  });

  it.each(["change", "remove"])("ends shares when owners.set performs an owner %s", async (action) => {
    const [s] = await create();
    await U.owners.set("alice-env", action === "change" ? carol.id : null, admin.id);
    expect((await ended(s.id)).ended_at).not.toBeNull();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("alice-env", "session-bob");
    expect(await incoming()).toEqual([]);
    // A stopped environment learns on its next start that its shares ended, owner or not.
    const res = await req("GET", "/outgoing");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ shares: [] });
  });

  it("answers outgoing for an environment whose owner is disabled", async () => {
    await create();
    await U.users.update(alice.id, { disabled: true }, admin.id);
    const res = await req("GET", "/outgoing");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ shares: [] });
    expect((await req("GET", "/received")).status).toBe(403);
  });

  it("rolls back share ends when an owner change fails", async () => {
    const [s] = await create();
    await expect(U.owners.set("alice-env", "00000000-0000-4000-8000-000000000000", admin.id)).rejects.toThrow("No such user");
    expect((await ended(s.id)).ended_at).toBeNull();
    expect(await db.query("SELECT * FROM share_connections")).toHaveLength(1);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("does not end shares when setting the same owner or changing a display name", async () => {
    const [s] = await create();
    await U.owners.set("alice-env", alice.id, admin.id);
    await U.users.update(bob.id, { displayName: "Bobby" }, admin.id);
    expect((await ended(s.id)).ended_at).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("revokes after commit and tolerates session revocation errors", async () => {
    const [s] = await create();
    let committedReason: string | null | undefined;
    let connections: unknown[] | undefined;
    revoke.mockImplementation(async () => {
      committedReason = (await ended(s.id)).end_reason;
      connections = await db.query("SELECT * FROM share_connections");
      throw new Error("unreachable secret-token-must-not-be-logged");
    });
    expect((await cookieReq("POST", `/api/me/shares/${s.id}/stop`)).status).toBe(200);
    expect(committedReason).toBe("stopped");
    expect(connections).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith("Thread share session cleanup failed for alice-env");
  });
});
