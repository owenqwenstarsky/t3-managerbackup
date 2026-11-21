import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../server/db";

// Keep disk-backed skills and other test data outside the checkout.
const dataDir = mkdtempSync(path.join(tmpdir(), "t3m-users-"));
process.env.DATA_DIR = dataDir;
process.env.ADMIN_PASSWORD = "old-shared-password";

let db: Db;
let U: typeof import("../server/users");
let S: typeof import("../server/setup");
let A: typeof import("../server/auth");
let app: import("hono").Hono;

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  S = await import("../server/setup");
  A = await import("../server/auth");
  app = (await import("../server/index")).app as unknown as import("hono").Hono;
  // Migrating PGlite and importing the whole server takes over 10 s when every test file runs at once.
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec("DELETE FROM sessions; DELETE FROM environments; DELETE FROM audit_log; DELETE FROM users;");
  await U.directory.refresh();
});

function cookieFrom(res: Response, name: string): string {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  if (!raw) throw new Error(`no ${name} cookie`);
  return raw.split(";")[0];
}

async function req(method: string, url: string, opts: { cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return app.request(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

async function signIn(username: string, password: string): Promise<string> {
  const res = await req("POST", "/api/login", { body: { username, password } });
  expect(res.status).toBe(200);
  return cookieFrom(res, A.SESSION_COOKIE);
}

describe("passwords", () => {
  it("hashes with scrypt and verifies", async () => {
    const h = await U.hashPassword("correct horse");
    expect(h.startsWith("scrypt$")).toBe(true);
    expect(await U.verifyPassword("correct horse", h)).toBe(true);
    expect(await U.verifyPassword("wrong horse", h)).toBe(false);
    expect(await U.verifyPassword("x", "garbage")).toBe(false);
  });

  it("validates usernames and derives them from free text", () => {
    expect(U.validateUsername("alice")).toBeNull();
    expect(U.validateUsername("A")).not.toBeNull();
    expect(U.validateUsername("-bad")).not.toBeNull();
    expect(U.usernameFrom("Alice B.")).toBe("alice-b");
    expect(U.usernameFrom("bob@example.com")).toBe("bob");
    expect(U.usernameFrom("Zoë")).toBe("zoe");
    expect(U.usernameFrom("!")).toBe("user-x");
  });

  it("makes readable temporary passwords", () => {
    expect(U.temporaryPassword()).toMatch(/^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/);
  });
});

describe("users and sessions", () => {
  it("creates, authenticates and resolves sessions", async () => {
    const u = await U.users.create({ username: "Alice", displayName: "Alice", password: "password-1", role: "user" }, null);
    expect(u.username).toBe("alice");
    await expect(U.users.create({ username: "alice", displayName: "A2", password: "password-1", role: "user" }, null)).rejects.toThrow(/taken/);
    expect(await U.users.authenticate("ALICE", "password-1")).not.toBeNull();
    expect(await U.users.authenticate("alice", "nope-nope")).toBeNull();
    expect(await U.users.authenticate("nobody", "password-1")).toBeNull();

    const { token } = await U.sessions.create(u.id);
    expect((await U.sessions.resolve(token))?.user.id).toBe(u.id);
    await U.sessions.remove(token);
    expect(await U.sessions.resolve(token)).toBeNull();
  });

  it("ends sessions when a user is disabled or their password changes", async () => {
    const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    const u = await U.users.create({ username: "bob", displayName: "Bob", password: "password-1", role: "user" }, null);
    const a = await U.sessions.create(u.id);
    const b = await U.sessions.create(u.id);
    await U.users.setPassword(u.id, "password-2", { temporary: false, actor: u.id, keepSession: U.hashToken(a.token) });
    expect(await U.sessions.resolve(a.token)).not.toBeNull();
    expect(await U.sessions.resolve(b.token)).toBeNull();

    await U.users.update(u.id, { disabled: true }, admin.id);
    expect(await U.sessions.resolve(a.token)).toBeNull();
    expect(await U.users.authenticate("bob", "password-2")).toBeNull();
  });

  it("won't start a session if the password changed while it was being checked", async () => {
    const u = await U.users.create({ username: "erin", displayName: "Erin", password: "password-1", role: "user" }, null);
    const checked = await U.users.authenticate("erin", "password-1");
    expect(checked).not.toBeNull();
    await U.users.setPassword(u.id, "temporary-2", { temporary: true, actor: null });
    await expect(U.sessions.create(u.id, undefined, checked!.password_hash)).rejects.toThrow(/Wrong username/);
    const fresh = (await U.users.authenticate("erin", "temporary-2"))!;
    await expect(U.sessions.create(u.id, undefined, fresh.password_hash)).resolves.toMatchObject({ token: expect.any(String) });
  });

  it("keeps an admin reset when a password change was validated against an older hash", async () => {
    const user = await U.users.create({ username: "erin", displayName: "Erin", password: "password-1", role: "user" }, null);
    await U.users.setPassword(user.id, "temporary-2", { temporary: true, actor: null });
    await expect(U.users.setPassword(user.id, "new-password", {
      temporary: false, actor: user.id, expectedHash: user.password_hash,
    })).rejects.toMatchObject({ status: 401 });
    expect(await U.users.authenticate("erin", "temporary-2")).toMatchObject({ must_change_password: true });
  });

  it("rolls back an admin recovery if revoking old sessions fails", async () => {
    const user = await U.users.create({ username: "erin", displayName: "Erin", password: "password-1", role: "user" }, null);
    const { token } = await U.sessions.create(user.id);
    await db.exec(`
      CREATE FUNCTION fail_revoke() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'revocation failed'; END;
      $$;
      CREATE TRIGGER fail_revoke BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION fail_revoke();
    `);
    try {
      await expect(U.users.setPassword(user.id, "temporary-2", { temporary: true, actor: null, restoreAdmin: true }))
        .rejects.toThrow("revocation failed");
    } finally {
      await db.exec("DROP TRIGGER fail_revoke ON sessions; DROP FUNCTION fail_revoke();");
    }
    expect((await U.sessions.resolve(token))?.user).toMatchObject({ role: "user", password_hash: user.password_hash });
    await U.users.setPassword(user.id, "temporary-2", { temporary: true, actor: null, restoreAdmin: true });
    expect(await U.sessions.resolve(token)).toBeNull();
    expect(await U.users.authenticate("erin", "temporary-2")).toMatchObject({ role: "admin", must_change_password: true });
  });

  it("makes a forced password change pick a new password", async () => {
    await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    await U.users.create({ username: "fay", displayName: "Fay", password: "temporary-1", role: "user", mustChangePassword: true }, null);
    const cookie = await signIn("fay", "temporary-1");
    expect((await req("GET", "/api/envs", { cookie })).status).toBe(403);
    const same = await req("POST", "/api/me/password", { cookie, body: { password: "temporary-1" } });
    expect(same.status).toBe(400);
    expect((await req("POST", "/api/me/password", { cookie, body: { password: "brand-new-1" } })).status).toBe(200);
    expect(await (await req("GET", "/api/me", { cookie })).json()).toMatchObject({ mustChangePassword: false });

    // Users see their limits as percentages only: no dollar amounts about themselves either.
    const fay = (await U.users.list()).find((x) => x.username === "fay")!;
    await U.users.update(fay.id, { limits: { unlimited: false, fiveHourMicros: 5_000_000, weeklyMicros: 20_000_000 } }, fay.id);
    expect(await (await req("GET", "/api/me", { cookie })).json()).toMatchObject({ limits: { unlimited: false, fiveHourMicros: null, weeklyMicros: null } });
    expect(await (await req("GET", "/api/session", { cookie })).json()).toMatchObject({ user: { limits: { fiveHourMicros: null, weeklyMicros: null } } });
  });

  it("keeps at least one active admin", async () => {
    const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    await expect(U.users.update(admin.id, { role: "user" }, admin.id)).rejects.toThrow(/last admin/);
    await expect(U.users.update(admin.id, { disabled: true }, admin.id)).rejects.toThrow(/last admin/);
    await expect(U.users.remove(admin.id, admin.id)).rejects.toThrow(/last admin/);
    const second = await U.users.create({ username: "root2", displayName: "Root 2", password: "password-1", role: "admin" }, null);
    await U.users.update(admin.id, { role: "user" }, second.id);
    expect((await U.users.get(admin.id)).role).toBe("user");
  });

  it("won't delete a user who owns environments", async () => {
    const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    const u = await U.users.create({ username: "carol", displayName: "Carol", password: "password-1", role: "user" }, null);
    await U.owners.set("dev1", u.id, admin.id);
    expect(U.directory.ownerOf("dev1")?.displayName).toBe("Carol");
    await expect(U.users.remove(u.id, admin.id)).rejects.toThrow(/dev1/);
    await U.owners.set("dev1", null, admin.id);
    await U.users.remove(u.id, admin.id);
    expect(U.directory.user(u.id)).toBeUndefined();
  });

  it("answers 404 for ids that aren't uuids instead of failing the query", async () => {
    for (const id of ["nope", "-".repeat(36)]) {
      await expect(U.users.update(id, { displayName: "X" }, null)).rejects.toMatchObject({ status: 404 });
      await expect(U.users.remove(id, null)).rejects.toMatchObject({ status: 404 });
      await expect(U.users.setPassword(id, "password-1", { temporary: true, actor: null })).rejects.toMatchObject({ status: 404 });
    }
  });
});

describe("login throttle", () => {
  it("backs off per username after three failures", () => {
    let t = 0;
    const th = new A.LoginThrottle(() => t);
    const k = { user: "alice", ip: "1.2.3.4" };
    th.fail(k);
    th.fail(k);
    th.fail(k);
    expect(th.wait(k)).toBe(0);
    th.fail(k);
    expect(th.wait(k)).toBe(1000);
    th.fail(k);
    expect(th.wait(k)).toBe(2000);
    expect(th.wait({ user: "bob", ip: "1.2.3.4" })).toBe(0);
    t += 2000;
    expect(th.wait(k)).toBe(0);
    th.succeed(k);
    th.fail(k);
    expect(th.wait(k)).toBe(0);
  });

  it("allows one attempt at a time per username", () => {
    const th = new A.LoginThrottle();
    const k = { user: "alice", ip: "1.2.3.4" };
    expect(th.begin(k)).toBe(true);
    expect(th.begin(k)).toBe(false);
    expect(th.begin({ user: "bob", ip: "1.2.3.4" })).toBe(true);
    th.end(k);
    expect(th.begin(k)).toBe(true);
  });
});

describe("setup", () => {
  it("is an upgrade when the old password is set, and accepts it or the code", () => {
    expect(S.setupKind()).toBe("upgrade");
    expect(S.checkSetupSecret("old-shared-password")).toBe(true);
    expect(S.checkSetupSecret(S.setupCodeForLog().toLowerCase().replace(/-/g, " "))).toBe(true);
    expect(S.checkSetupSecret("guess")).toBe(false);
  });

  it("lists environments from records and containers", () => {
    const info = S.setupInfo([{ name: "zed", owner: "Zed", createdAt: 5 }]);
    expect(info.envs.map((e) => e.name)).toContain("zed");
    expect(info.legacyPassword).toBe(true);
  });

  it("walks the wizard over HTTP: verify, create the admin and users, assign environments", async () => {
    let res = await req("GET", "/api/session");
    expect(await res.json()).toMatchObject({ state: "setup", kind: "upgrade", verified: false });

    // Everything else waits for setup.
    expect((await req("GET", "/api/envs")).status).toBe(409);
    expect((await req("GET", "/api/setup/info")).status).toBe(401);
    expect((await req("POST", "/api/setup/verify", { body: { secret: "nope" } })).status).toBe(401);

    res = await req("POST", "/api/setup/verify", { body: { secret: "old-shared-password" } });
    expect(res.status).toBe(200);
    const setup = cookieFrom(res, "t3m_setup");
    expect(await (await req("GET", "/api/session", { cookie: setup })).json()).toMatchObject({ verified: true });

    // An unknown environment fails the whole thing.
    res = await req("POST", "/api/setup/complete", {
      cookie: setup,
      body: { admin: { username: "owen", displayName: "Owen", password: "password-1" }, assignments: [{ env: "ghost", to: { kind: "admin" } }] },
    });
    expect(res.status).toBe(400);

    // Environments come from container labels when Docker is reachable; here, from a record.
    const { settings } = await import("../server/settings");
    await settings.setEnv("alpha", { owner: "Dana", createdAt: 1 });
    await settings.setEnv("beta", { owner: "Dana", createdAt: 2 });
    await settings.setEnv("gamma", { createdAt: 3 });

    // A bad new user rolls everything back, including the admin.
    res = await req("POST", "/api/setup/complete", {
      cookie: setup,
      body: {
        admin: { username: "owen", displayName: "Owen", password: "password-1" },
        assignments: [{ env: "alpha", to: { kind: "new", username: "!!", displayName: "Dana" } }],
      },
    });
    expect(res.status).toBe(400);
    expect((await db.query("SELECT * FROM users")).length).toBe(0);

    res = await req("POST", "/api/setup/complete", {
      cookie: setup,
      body: {
        admin: { username: "owen", displayName: "Owen", password: "password-1" },
        assignments: [
          { env: "alpha", to: { kind: "new", username: "dana", displayName: "Dana" } },
          { env: "beta", to: { kind: "new", username: "dana", displayName: "Dana" } },
          { env: "gamma", to: { kind: "admin" } },
        ],
      },
    });
    expect(res.status).toBe(200);
    const done = (await res.json()) as { session: { state: string }; created: { user: { username: string; envs: string[] }; temporaryPassword: string }[] };
    expect(done.session.state).toBe("signed-in");
    expect(done.created).toHaveLength(1);
    expect(done.created[0].user).toMatchObject({ username: "dana", envs: ["alpha", "beta"] });
    const adminCookie = cookieFrom(res, A.SESSION_COOKIE);
    expect(U.directory.ownerOf("gamma")?.username).toBe("owen");

    // Setup is closed now.
    expect((await req("POST", "/api/setup/verify", { body: { secret: "old-shared-password" } })).status).toBe(409);
    expect(await (await req("GET", "/api/session", { cookie: adminCookie })).json()).toMatchObject({ state: "signed-in", user: { role: "admin" } });

    // Dana must change the temporary password before anything else.
    const dana = await signIn("dana", done.created[0].temporaryPassword);
    res = await req("GET", "/api/envs/alpha", { cookie: dana });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "password_change_required" });
    res = await req("POST", "/api/me/password", { cookie: dana, body: { password: "dana-password" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: { mustChangePassword: false } });

    // Role gating: users can't reach admin routes, and other people's environments don't exist for them.
    expect((await req("GET", "/api/users", { cookie: dana })).status).toBe(403);
    expect((await req("GET", "/api/settings", { cookie: dana })).status).toBe(403);
    expect((await req("POST", "/api/envs", { cookie: dana, body: { name: "mine" } })).status).toBe(403);
    expect((await req("DELETE", "/api/envs/alpha", { cookie: dana })).status).toBe(403);
    expect((await req("POST", "/api/envs/gamma/stop", { cookie: dana })).status).toBe(404);
    expect((await req("GET", "/api/envs/gamma/logs", { cookie: dana })).status).toBe(404);
    expect((await req("GET", "/api/users", { cookie: adminCookie })).status).toBe(200);

    // Changing your own password needs the current one.
    res = await req("POST", "/api/me/password", { cookie: dana, body: { current: "wrong", password: "another-one" } });
    expect(res.status).toBe(400);

    // Admin creates a user; the temporary password is shown once.
    res = await req("POST", "/api/users", { cookie: adminCookie, body: { username: "erin", displayName: "Erin", role: "user" } });
    expect(res.status).toBe(201);
    const erin = (await res.json()) as { user: { id: string }; temporaryPassword: string };
    expect(erin.temporaryPassword).toMatch(/-/);
    // The admin can't demote themselves.
    const me = (await (await req("GET", "/api/me", { cookie: adminCookie })).json()) as { id: string };
    expect((await req("PATCH", `/api/users/${me.id}`, { cookie: adminCookie, body: { role: "user" } })).status).toBe(400);

    // Sign out ends the session.
    await req("POST", "/api/logout", { cookie: dana });
    expect((await req("GET", "/api/me", { cookie: dana })).status).toBe(401);
  });

  it("rejects cross-site and form posts", async () => {
    await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    const res = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "5" }, body: "a=b&c" });
    expect(res.status).toBe(415);
    const cross = await app.request("/api/login", { method: "POST", headers: { "sec-fetch-site": "cross-site", "content-type": "application/json" }, body: "{}" });
    expect(cross.status).toBe(403);
    const plain = await app.request("/api/login", {
      method: "POST", headers: { "content-type": "text/plain; charset=application/json" }, body: "{}",
    });
    expect(plain.status).toBe(415);
  });

  it("rejects oversized sign-in JSON and malformed optional bodies", async () => {
    const user = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    const login = await req("POST", "/api/login", { body: { username: "root", password: "x".repeat(16 * 1024) } });
    expect(login.status).toBe(413);
    const cookie = await signIn("root", "password-1");
    const malformed = await app.request(`/api/users/${user.id}`, {
      method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: "{",
    });
    expect(malformed.status).toBe(400);
    expect((await req("PATCH", `/api/users/${user.id}`, { cookie })).status).toBe(200);
  });

  it("keeps the session after a same-site or foreign-origin logout request", async () => {
    await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    const cookie = await signIn("root", "password-1");
    for (const headers of [{ "sec-fetch-site": "same-site" }, { origin: "https://other.example" }]) {
      const logout = await app.request("/api/logout", { method: "POST", headers: { cookie, ...headers } });
      expect(logout.status).toBe(403);
    }
    expect((await req("GET", "/api/me", { cookie })).status).toBe(200);
    const logout = await app.request("http://dashboard.example/api/logout", {
      method: "POST", headers: { cookie, origin: "https://dashboard.example", "x-forwarded-proto": "https" },
    });
    expect(logout.status).toBe(200);
    expect((await req("GET", "/api/me", { cookie })).status).toBe(401);
  });

  it("allows retrying sign-out if session revocation fails", async () => {
    await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
    const cookie = await signIn("root", "password-1");
    const remove = vi.spyOn(U.sessions, "remove").mockRejectedValueOnce(new Error("database unavailable"));
    try {
      const logout = await req("POST", "/api/logout", { cookie });
      expect(logout.status).toBe(503);
      expect(logout.headers.getSetCookie()).toEqual([]);
      expect((await req("GET", "/api/me", { cookie })).status).toBe(200);
      expect((await req("POST", "/api/logout", { cookie })).status).toBe(200);
      expect((await req("GET", "/api/me", { cookie })).status).toBe(401);
    } finally {
      remove.mockRestore();
    }
  });
});
