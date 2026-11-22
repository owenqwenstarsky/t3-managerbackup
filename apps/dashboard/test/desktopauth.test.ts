import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../server/db";
import type { DesktopApiDeps } from "../server/desktopauth";
import type { DesktopGrant, DesktopTokenResponse, EnvSummary } from "../server/shared/types";
import type { AuthEnv } from "../server/auth";

// settings writes on import; DATA_DIR must precede every server runtime import.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-desktop-"));
let db: Db;
let U: typeof import("../server/users");
let A: typeof import("../server/auth");
let D: typeof import("../server/desktopauth");
let realApp: Hono;
let app: Hono;
let now: number;
let deps: DesktopApiDeps;
let admin: import("../server/users").UserRow;
let alice: typeof admin;
let bob: typeof admin;
let cookie: string;
let adminCookie: string;
let unsubscribe: (() => void) | undefined;
/** What deps.sessions answers, keyed "*" for every environment. */
let sessionsByEnv: Map<string, import("../server/shared/types").PairedSession[]>;
const verifier = "a".repeat(43);
const redirectUri = "http://127.0.0.1:34789/t3m/callback";
const authorizeInput = {
  redirectUri, state: "state-123", codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
  codeChallengeMethod: "S256", deviceName: "  Alice\u0000 laptop  ", platform: "linux", appVersion: "1.2.3",
};

beforeAll(async () => {
  const database = await import("../server/db");
  db = await database.pgliteDb();
  await database.migrate(db);
  database.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  A = await import("../server/auth");
  D = await import("../server/desktopauth");
  // index's user-revocation hook must never touch Docker or the cleanup queue in these tests.
  const { envs } = await import("../server/envs");
  vi.spyOn(envs, "list").mockRejectedValue(new Error("no Docker in tests"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  realApp = (await import("../server/index")).app as unknown as Hono;
  unsubscribe = U.onGrantsRevoked(() => D.sweepDesktopSessions(deps));
}, 60_000);
afterAll(async () => { unsubscribe?.(); vi.restoreAllMocks(); await db.close(); });

beforeEach(async () => {
  await db.exec("DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log; DELETE FROM desktop_session_cleanup;");
  now = Date.now();
  sessionsByEnv = new Map();
  admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  bob = await U.users.create({ username: "bob", displayName: "Bob", password: "password-1", role: "user" }, admin.id);
  await U.owners.set("alice-env", alice.id, admin.id);
  await U.owners.set("bob-env", bob.id, admin.id);
  await U.owners.set("root-env", admin.id, admin.id);
  cookie = `t3m_sid=${(await U.sessions.create(alice.id)).token}`;
  adminCookie = `t3m_sid=${(await U.sessions.create(admin.id)).token}`;
  deps = {
    now: () => now,
    listEnvs: vi.fn(async () => [
      { name: "bob-env", phase: "ready", dockerState: "running", tailnet: { url: "https://bob.ts.net/" } },
      { name: "alice-env", phase: "ready", dockerState: "running", tailnet: { url: "https://alice.ts.net/" } },
      { name: "unowned", phase: "stopped", dockerState: "exited" },
      { name: "root-env", phase: "stopped", dockerState: "exited" },
    ] as EnvSummary[]),
    pair: vi.fn(async (name) => {
      if (name === "root-env") throw new (await import("../server/httperror")).HttpError(409, "root-env is not running");
      return { pairUrl: `https://${name}.ts.net/pair?credential=one-time`, token: "one-time", expiresAt: "2030-01-01T00:05:00Z", hostedUrl: "", appLink: "", qrSvg: "" };
    }),
    start: vi.fn(async () => {}),
    sessions: vi.fn(async () => sessionsByEnv.get("*") ?? []),
    revokeSession: vi.fn(async () => {}),
  };
  const auth = D.createDesktopAuth(deps);
  app = new Hono();
  app.onError((e, c) => c.json({ error: e.message }, ((e as { status?: number }).status ?? 500) as 400));
  app.route("/api/desktop", auth.tokenApi);
  app.route("/api/desktop/v1", D.createDesktopApi(deps));
  const api = new Hono<AuthEnv>();
  api.use("*", A.requireAuth);
  api.route("/desktop", auth.cookieApi);
  api.get("/me", (c) => c.json({ id: c.get("user").id }));
  app.route("/api", api);
});

function req(method: string, url: string, opts: { cookie?: string; token?: string; body?: unknown; headers?: Record<string, string>; peer?: string; target?: Hono } = {}) {
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set("cookie", opts.cookie);
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  return (opts.target ?? app).request(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, opts.peer ? { incoming: { socket: { remoteAddress: opts.peer } } } : undefined);
}
async function authorize(over: Record<string, unknown> = {}, session = cookie) {
  const res = await req("POST", "/api/desktop/authorize", { cookie: session, body: { ...authorizeInput, ...over } });
  expect(res.status).toBe(200);
  const redirect = new URL((await res.json()).redirect);
  return { code: redirect.searchParams.get("code")!, redirect };
}
function exchange(code: string, over: Record<string, unknown> = {}) {
  return req("POST", "/api/desktop/token", { body: { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, ...over } });
}
async function signIn(session = cookie): Promise<DesktopTokenResponse> {
  const { code } = await authorize({}, session);
  const res = await exchange(code);
  expect(res.status).toBe(200);
  return res.json();
}
/** One T3 session per grant in every environment, labelled the way the pair route labels them. */
function sessionsFor(...grantIds: string[]) {
  sessionsByEnv.set("*", grantIds.map((id) => ({ sessionId: `s-${id}`, client: { label: `T3 Manager desktop · laptop · ${D.grantTag(id)}` } })));
}
async function cleanupRows() {
  return (await db.query<{ grant_id: string; env_name: string }>("SELECT grant_id, env_name FROM desktop_session_cleanup ORDER BY env_name, grant_id"))
    .map((r) => `${r.env_name}:${r.grant_id}`);
}
async function invalid(res: Response) {
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "invalid_grant" });
}

describe("desktop authorization and PKCE", () => {
  it("authorizes a user, exchanges a code and answers /me with a hash-only grant", async () => {
    const { code, redirect } = await authorize();
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(redirect.searchParams.get("state")).toBe(authorizeInput.state);
    const res = await exchange(code);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const signed = await res.json() as DesktopTokenResponse;
    expect(signed.token).toMatch(/^t3md_[A-Za-z0-9_-]{43}$/);
    expect(signed.expiresAt).toBe(now + D.DESKTOP_TTL_MS);
    expect(signed.me).toEqual({ user: { id: alice.id, username: "alice", displayName: "Alice", role: "user" }, dashboardUrl: "http://localhost", grantId: expect.any(String) });
    const rows = await db.query<{ token_hash: string; device_name: string }>("SELECT * FROM desktop_grants");
    expect(rows[0]).toMatchObject({ token_hash: U.hashToken(signed.token), device_name: "Alice laptop" });
    expect(JSON.stringify(rows)).not.toContain(signed.token);
    const me = await req("GET", "/api/desktop/v1/me", { token: signed.token });
    expect(await me.json()).toEqual(signed.me);
    expect((await db.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'desktop.%' ORDER BY id")).map((r) => r.action)).toEqual(["desktop.authorize", "desktop.grant"]);
  });

  it("consumes a code on PKCE mismatch, including an attempted replay", async () => {
    const { code } = await authorize();
    await invalid(await exchange(code, { code_verifier: "b".repeat(43) }));
    await invalid(await exchange(code));
  });
  it("rejects replay after a successful exchange", async () => {
    const { code } = await authorize();
    expect((await exchange(code)).status).toBe(200);
    await invalid(await exchange(code));
  });
  it("expires authorization codes after two minutes", async () => {
    const { code } = await authorize();
    now += 120_000;
    await invalid(await exchange(code));
  });
  it("consumes a code when the redirect URI differs", async () => {
    const { code } = await authorize();
    await invalid(await exchange(code, { redirect_uri: redirectUri.replace("34789", "34790") }));
    await invalid(await exchange(code));
  });
  it.each([
    "https://127.0.0.1:1234/t3m/callback", "http://localhost:1234/t3m/callback",
    "http://127.0.0.1:1234/other", `${redirectUri}?x=1`, `${redirectUri}#hash`,
    "http://user@127.0.0.1:1234/t3m/callback", "http://127.0.0.1:0/t3m/callback",
    "http://127.0.0.1:65536/t3m/callback", "http://127.0.0.1/t3m/callback",
  ])("rejects invalid redirect %s", async (value) => {
    const res = await req("POST", "/api/desktop/authorize", { cookie, body: { ...authorizeInput, redirectUri: value } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/redirectUri/);
  });
  it.each(["http://[::1]:65535/t3m/callback", "http://127.0.0.1:80/t3m/callback"])("accepts callback %s and preserves it exactly", async (uri) => {
    const { code, redirect } = await authorize({ redirectUri: uri });
    expect(redirect.searchParams.get("code")).toBe(code);
    expect((await exchange(code, { redirect_uri: uri })).status).toBe(200);
  });
  it.each([
    { state: "short" }, { state: "a".repeat(201) }, { state: "unsafe?state" },
    { codeChallenge: "bad" }, { codeChallengeMethod: "plain" }, { deviceName: " \u0001 " },
    { deviceName: "a".repeat(101) }, { platform: "a".repeat(41) }, { appVersion: "a".repeat(41) },
  ])("validates authorization fields %j", async (over) => {
    expect((await req("POST", "/api/desktop/authorize", { cookie, body: { ...authorizeInput, ...over } })).status).toBe(400);
  });
  it("returns access_denied with the state and no code", async () => {
    const { redirect } = await authorize({ deny: true });
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe(authorizeInput.state);
    expect(redirect.searchParams.has("code")).toBe(false);
    expect(await db.query("SELECT * FROM desktop_grants")).toEqual([]);
  });
  it("requires a cookie and allows regular users through the real USER_ROUTES", async () => {
    expect((await req("POST", "/api/desktop/authorize", { body: authorizeInput, target: realApp })).status).toBe(401);
    const res = await req("POST", "/api/desktop/authorize", { cookie, body: authorizeInput, target: realApp });
    expect(res.status).toBe(200);
    expect((await req("GET", "/api/desktop/grants", { cookie, target: realApp })).status).toBe(200);
    // A missing own id gives 404, proving the role gate allowed DELETE too.
    expect((await req("DELETE", `/api/desktop/grants/${alice.id}`, { cookie, target: realApp })).status).toBe(404);
  });
  it("requires JSON and rejects cross-site token posts", async () => {
    expect((await app.request("/api/desktop/token", { method: "POST", body: "a=b", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(415);
    expect((await req("POST", "/api/desktop/token", { body: {}, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    await invalid(await req("POST", "/api/desktop/token", { body: [] }));
  });
  it("refuses a large token body before reading it", async () => {
    const res = await req("POST", "/api/desktop/token", { body: { code: "x".repeat(32 * 1024) } });
    expect(res.status).toBe(413);
  });
  it("doesn't let anyone's failed exchanges hold up another sign-in", async () => {
    for (let i = 0; i < 20; i++) await invalid(await exchange("missing"));
    const { code } = await authorize();
    const other = await authorize({}, adminCookie);
    const [a, b] = await Promise.all([exchange(code), exchange(other.code)]);
    expect([a.status, b.status]).toEqual([200, 200]);
  });
  it("keeps only the newest pending codes per user", async () => {
    const first = await authorize();
    for (let i = 0; i < 10; i++) await authorize();
    const theirs = await authorize({}, adminCookie);
    await invalid(await exchange(first.code));
    expect((await exchange(theirs.code)).status).toBe(200);
  });
  it("rejects an account disabled or reset after authorization", async () => {
    const { code } = await authorize();
    await U.users.update(alice.id, { disabled: true }, admin.id);
    await invalid(await exchange(code));
    await U.users.update(alice.id, { disabled: false }, admin.id);
    const next = await authorize({}, `t3m_sid=${(await U.sessions.create(alice.id)).token}`);
    await U.users.setPassword(alice.id, "password-2", { temporary: false, actor: alice.id });
    await invalid(await exchange(next.code));
  });
});

describe("desktop bearer API", () => {
  it("returns the same user-scoped inbox as the cookie API", async () => {
    const { createBoardStore, defaultBoardDeps } = await import("../server/boards");
    const store = createBoardStore(defaultBoardDeps);
    await store.create({ key: "IN", title: "Inbox" }, admin.id);
    const mine = await store.createItem("IN", { title: "Alice card", assigneeId: alice.id }, { kind: "user", userId: alice.id });
    const theirs = await store.createItem("IN", { title: "Bob card", assigneeId: bob.id }, { kind: "user", userId: bob.id });
    const { token } = await signIn();
    const desktop = await req("GET", "/api/desktop/v1/me/inbox", { token });
    const browser = await req("GET", "/api/me/inbox", { cookie, target: realApp });
    expect(desktop.status).toBe(200);
    const data = await desktop.json();
    expect(data).toEqual(await browser.json());
    expect(JSON.stringify(data)).toContain(mine.id);
    expect(JSON.stringify(data)).not.toContain(theirs.id);
    expect((await req("GET", "/api/desktop/v1/me/inbox", { cookie })).status).toBe(401);
    await db.exec("DELETE FROM boards");
  });

  it("keeps cookies, desktop tokens and developer API keys separate", async () => {
    const { token } = await signIn();
    expect((await req("GET", "/api/desktop/v1/me", { cookie })).status).toBe(401);
    expect((await req("GET", "/api/desktop/v1/me", { token: "t3mk_" + "a".repeat(43) })).status).toBe(401);
    expect((await req("GET", "/api/me", { token, target: realApp })).status).toBe(401);
    expect((await req("GET", "/api/v1/me", { token, target: realApp })).status).toBe(401);
    expect((await req("GET", "/api/desktop/v1/me", { cookie, target: realApp })).status).toBe(401);
    // Share credentials and lock changes are served only to a desktop sign-in.
    for (const [method, url] of [["GET", "/api/desktop/v1/shares/incoming"], ["GET", "/api/desktop/v1/shares/users"], ["POST", "/api/desktop/v1/shares"], ["PUT", "/api/desktop/v1/locks/client/chatWidth"], ["DELETE", "/api/desktop/v1/locks/client/chatWidth"]] as const)
      expect((await req(method, url, { cookie: adminCookie, target: realApp, ...(method === "GET" ? {} : { body: {} }) })).status, url).toBe(401);
    expect((await req("GET", "/api/desktop/v1/shares/incoming", { token, target: realApp })).status).toBe(200);
  });
  it("returns a JSON 404 for unknown paths without falling through to cookie auth", async () => {
    const { token } = await signIn();
    const res = await req("GET", "/api/desktop/v1/no-such-route", { token, target: realApp });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });
  it("uses the request origin and ignores spoofed forwarding headers from a non-loopback peer", async () => {
    const { token } = await signIn();
    const res = await req("GET", "https://dashboard.example/api/desktop/v1/me", { token, peer: "100.64.0.2", headers: { "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" } });
    expect((await res.json()).dashboardUrl).toBe("https://dashboard.example");
  });
  it("uses forwarded origins from loopback only", async () => {
    const { token } = await signIn();
    const res = await req("GET", "http://internal/api/desktop/v1/me", { token, peer: "127.0.0.1", headers: { "x-forwarded-host": "dashboard.example:8443", "x-forwarded-proto": "https" } });
    expect((await res.json()).dashboardUrl).toBe("https://dashboard.example:8443");
    const malformed = await req("GET", "http://internal/api/desktop/v1/me", { token, peer: "::1", headers: { "x-forwarded-host": "user@evil.example", "x-forwarded-proto": "https" } });
    expect((await malformed.json()).dashboardUrl).toBe("http://internal");
  });
  it("blocks users who must change their password", async () => {
    const { token } = await signIn();
    // Directly set the flag to exercise middleware; the real reset also revokes tokens.
    await db.query("UPDATE users SET must_change_password = true WHERE id = $1", [alice.id]);
    const res = await req("GET", "/api/desktop/v1/me", { token });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Choose a new password in the T3 Manager dashboard first", code: "password_change_required" });
  });
  it("slides expiry and records use at most once per minute", async () => {
    const { token, me } = await signIn();
    const row = async () => (await db.query<{ last_used_at: number; expires_at: number }>("SELECT * FROM desktop_grants WHERE id = $1", [me.grantId]))[0];
    await req("GET", "/api/desktop/v1/me", { token });
    expect(Number((await row()).last_used_at)).toBe(now);
    now += 59_999;
    await req("GET", "/api/desktop/v1/me", { token });
    expect(Number((await row()).last_used_at)).toBe(now - 59_999);
    now++;
    await req("GET", "/api/desktop/v1/me", { token });
    expect(Number((await row()).last_used_at)).toBe(now);
    expect(Number((await row()).expires_at)).toBe(now + D.DESKTOP_TTL_MS);
  });
  it("rejects and purges expired grants", async () => {
    const signed = await signIn();
    sessionsFor(signed.me.grantId);
    now = signed.expiresAt;
    const res = await req("GET", "/api/desktop/v1/me", { token: signed.token });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Your T3 Manager sign-in has ended. Sign in again.", code: "desktop_token_invalid" });
    expect(await db.query("SELECT * FROM desktop_grants")).toEqual([]);
    await D.sweepDesktopSessions(deps);
    expect(deps.revokeSession).toHaveBeenCalledWith("alice-env", `s-${signed.me.grantId}`);
  });
  it("shows users only their own environments and admins all, with their own first", async () => {
    const user = await signIn();
    const all = await signIn(adminCookie);
    const userEnvs = await (await req("GET", "/api/desktop/v1/envs", { token: user.token })).json();
    expect(userEnvs).toEqual([{ name: "alice-env", owner: { username: "alice", displayName: "Alice" }, mine: true, phase: "ready", running: true, url: "https://alice.ts.net/", hidden: false }]);
    const adminEnvs = await (await req("GET", "/api/desktop/v1/envs", { token: all.token })).json();
    expect(adminEnvs.map((e: { name: string }) => e.name)).toEqual(["root-env", "alice-env", "bob-env", "unowned"]);
    expect(adminEnvs[3]).toMatchObject({ owner: null, mine: false, running: false });
  });
  it("hides other owners from pair, start and prefs, without invoking environment operations", async () => {
    const { token } = await signIn();
    for (const [method, action] of [["POST", "pair"], ["POST", "start"], ["PUT", "prefs"]]) {
      expect((await req(method, `/api/desktop/v1/envs/bob-env/${action}`, { token, body: action === "prefs" ? { hidden: true } : undefined })).status).toBe(404);
    }
    expect(deps.pair).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
    expect(await db.query("SELECT * FROM desktop_env_prefs")).toEqual([]);
  });
  it("stores preferences per user and reflects them in environment listings", async () => {
    const { token } = await signIn();
    expect((await req("PUT", "/api/desktop/v1/envs/alice-env/prefs", { token, body: { hidden: "yes" } })).status).toBe(400);
    expect((await req("PUT", "/api/desktop/v1/envs/alice-env/prefs", { token, body: { hidden: true } })).status).toBe(200);
    expect(await (await req("GET", "/api/desktop/v1/envs", { token })).json()).toMatchObject([{ hidden: true }]);
    const another = await signIn();
    expect(await (await req("GET", "/api/desktop/v1/envs", { token: another.token })).json()).toMatchObject([{ hidden: true }]);
    const root = await signIn(adminCookie);
    expect((await (await req("GET", "/api/desktop/v1/envs", { token: root.token })).json()).find((e: { name: string }) => e.name === "alice-env").hidden).toBe(false);
    await req("PUT", "/api/desktop/v1/envs/alice-env/prefs", { token, body: { hidden: false } });
    expect(await (await req("GET", "/api/desktop/v1/envs", { token })).json()).toMatchObject([{ hidden: false }]);
    await req("PUT", "/api/desktop/v1/envs/alice-env/prefs", { token, body: { hidden: true } });
    await D.forgetDesktopEnvPrefs("alice-env");
    expect(await (await req("GET", "/api/desktop/v1/envs", { token })).json()).toMatchObject([{ hidden: false }]);
  });
  it("pairs with a short-lived labelled credential and starts through the injected operation", async () => {
    const signed = await signIn();
    const res = await req("POST", "/api/desktop/v1/envs/alice-env/pair", { token: signed.token });
    expect(await res.json()).toEqual({ baseUrl: "https://alice-env.ts.net", credential: "one-time", expiresAt: "2030-01-01T00:05:00Z" });
    expect(deps.pair).toHaveBeenCalledWith("alice-env", { label: `T3 Manager desktop · Alice laptop · ${D.grantTag(signed.me.grantId)}`, ttl: "5m" });
    expect(D.grantTag(signed.me.grantId)).toBe(`g:${signed.me.grantId.replaceAll("-", "")}`);
    expect((await req("POST", "/api/desktop/v1/envs/alice-env/start", { token: signed.token })).status).toBe(200);
    expect(deps.start).toHaveBeenCalledWith("alice-env");
    const root = await signIn(adminCookie);
    expect((await req("POST", "/api/desktop/v1/envs/root-env/pair", { token: root.token })).status).toBe(409);
  });
  it("truncates long device names without losing the grant label", async () => {
    const { code } = await authorize({ deviceName: "x".repeat(100) });
    const signed = await (await exchange(code)).json() as DesktopTokenResponse;
    await req("POST", "/api/desktop/v1/envs/alice-env/pair", { token: signed.token });
    const label = vi.mocked(deps.pair).mock.calls[0][1].label;
    expect(label.length).toBe(100);
    expect(label.endsWith(D.grantTag(signed.me.grantId))).toBe(true);
  });
  it("revokes this grant's old session before pairing again, and still pairs if that fails", async () => {
    const signed = await signIn();
    const other = await signIn();
    sessionsFor(signed.me.grantId, other.me.grantId);
    expect((await req("POST", "/api/desktop/v1/envs/alice-env/pair", { token: signed.token })).status).toBe(200);
    expect(vi.mocked(deps.revokeSession).mock.calls).toEqual([["alice-env", `s-${signed.me.grantId}`]]);
    vi.mocked(deps.sessions).mockRejectedValueOnce(new Error("exec failed"));
    expect((await req("POST", "/api/desktop/v1/envs/alice-env/pair", { token: signed.token })).status).toBe(200);
    expect(deps.pair).toHaveBeenCalledTimes(2);
  });
  it("signs out immediately without waiting for best-effort environment cleanup", async () => {
    const signed = await signIn();
    vi.mocked(deps.sessions).mockImplementation(() => new Promise(() => {}));
    expect((await req("DELETE", "/api/desktop/v1/session", { token: signed.token })).status).toBe(200);
    expect((await req("GET", "/api/desktop/v1/me", { token: signed.token })).status).toBe(401);
    expect(await db.query("SELECT * FROM audit_log WHERE action = 'desktop.revoke'")).toHaveLength(1);
  });
});

describe("desktop revocation", () => {
  it.each(["disable", "password", "temporary", "delete"])("revokes every grant on user %s after committing", async (action) => {
    const first = await signIn();
    const second = await signIn();
    sessionsFor(first.me.grantId, second.me.grantId);
    if (action === "disable") await U.users.update(alice.id, { disabled: true }, admin.id);
    if (action === "password" || action === "temporary") await U.users.setPassword(alice.id, "password-2", { temporary: action === "temporary", actor: admin.id });
    if (action === "delete") {
      await U.owners.set("alice-env", null, admin.id);
      await U.users.remove(alice.id, admin.id);
    }
    await D.sweepDesktopSessions(deps);
    for (const signed of [first, second]) {
      expect((await req("GET", "/api/desktop/v1/me", { token: signed.token })).status).toBe(401);
      expect(deps.revokeSession).toHaveBeenCalledWith("alice-env", `s-${signed.me.grantId}`);
    }
    expect(await db.query("SELECT * FROM desktop_grants")).toEqual([]);
    expect(await db.query("SELECT * FROM audit_log WHERE action = 'desktop.revoke'")).toHaveLength(2);
  });
  it("lists newest first and revokes only the current user's grants", async () => {
    const first = await signIn();
    now++;
    const second = await signIn();
    const root = await signIn(adminCookie);
    const listed = await (await req("GET", "/api/desktop/grants", { cookie })).json() as DesktopGrant[];
    expect(listed.map((g) => g.id)).toEqual([second.me.grantId, first.me.grantId]);
    expect(listed[0]).toEqual({ id: second.me.grantId, deviceName: "Alice laptop", platform: "linux", appVersion: "1.2.3", createdAt: now, expiresAt: now + D.DESKTOP_TTL_MS, lastUsedAt: null });
    expect((await req("DELETE", `/api/desktop/grants/${root.me.grantId}`, { cookie })).status).toBe(404);
    expect((await req("DELETE", "/api/desktop/grants/not-an-id", { cookie })).status).toBe(404);
    expect((await req("DELETE", `/api/desktop/grants/${first.me.grantId}`, { cookie })).status).toBe(200);
    expect((await req("GET", "/api/desktop/v1/me", { token: first.token })).status).toBe(401);
    expect((await req("GET", "/api/desktop/v1/me", { token: second.token })).status).toBe(200);
    expect((await req("GET", "/api/desktop/v1/me", { token: root.token })).status).toBe(200);
  });
  it("cleans matching session labels in each running environment despite failures", async () => {
    const id = "01234567-89ab-cdef-0123-456789abcdef";
    const tag = D.grantTag(id);
    const sessions = vi.fn(async (env: string) => {
      if (env === "bad-env") throw new Error("unreachable");
      return [
        { sessionId: "matching", client: { label: `T3 Manager desktop · device · ${tag}` } },
        { sessionId: "also-matching", client: { label: `anything ${tag}` } },
        { sessionId: "short-tag", client: { label: "T3 Manager desktop · device · g:01234567" } },
        { sessionId: "other", client: { label: `${tag}-extra` } },
        { sessionId: "unlabelled" },
      ];
    });
    const revokeSession = vi.fn(async (env: string, session: string) => { if (env === "bob-env" && session === "matching") throw new Error("gone"); });
    const cleanupDeps = { ...deps, sessions, revokeSession,
      listEnvs: async () => [...await deps.listEnvs(), { name: "bad-env", dockerState: "running" } as EnvSummary] };
    await db.query("INSERT INTO desktop_session_cleanup (grant_id, env_name, created_at) VALUES ($1, '*', $2)", [id, now]);
    await D.sweepDesktopSessions(cleanupDeps);
    expect(sessions.mock.calls.map((c) => c[0]).sort()).toEqual(["alice-env", "bad-env", "bob-env"]);
    expect(revokeSession).toHaveBeenCalledTimes(4);
    expect(revokeSession).toHaveBeenCalledWith("alice-env", "also-matching");
    expect(revokeSession).not.toHaveBeenCalledWith(expect.anything(), "other");
    expect(revokeSession).not.toHaveBeenCalledWith(expect.anything(), "short-tag");
    // Stopped environments and failures stay queued; cleaned ones are done.
    expect(await cleanupRows()).toEqual([`bad-env:${id}`, `bob-env:${id}`, `root-env:${id}`, `unowned:${id}`]);
  });
  it("cleans a stopped environment once it runs, forgets deleted ones, and gives up after 31 days", async () => {
    const signed = await signIn();
    const id = signed.me.grantId;
    sessionsFor(id);
    expect((await req("DELETE", "/api/desktop/v1/session", { token: signed.token })).status).toBe(200);
    await D.sweepDesktopSessions(deps);
    expect(vi.mocked(deps.revokeSession).mock.calls.map((c) => c[0]).sort()).toEqual(["alice-env", "bob-env"]);
    expect(await cleanupRows()).toEqual([`root-env:${id}`, `unowned:${id}`]);

    vi.mocked(deps.revokeSession).mockClear();
    vi.mocked(deps.listEnvs).mockResolvedValue([
      { name: "root-env", phase: "ready", dockerState: "running" },
    ] as EnvSummary[]);
    await D.sweepDesktopSessions(deps);
    expect(vi.mocked(deps.revokeSession).mock.calls).toEqual([["root-env", `s-${id}`]]);
    expect(await cleanupRows()).toEqual([]);

    await db.query("INSERT INTO desktop_session_cleanup (grant_id, env_name, created_at) VALUES ($1, 'root-env', $2)", [id, now]);
    vi.mocked(deps.listEnvs).mockResolvedValue([{ name: "root-env", phase: "stopped", dockerState: "exited" }] as EnvSummary[]);
    now += 31 * 24 * 3600_000;
    await D.sweepDesktopSessions(deps);
    expect(await cleanupRows()).toEqual([]);
  });
  it("keeps the queue when Docker can't list environments", async () => {
    const signed = await signIn();
    vi.mocked(deps.listEnvs).mockRejectedValue(new Error("Docker isn't reachable"));
    await U.users.update(alice.id, { disabled: true }, admin.id);
    await expect(D.sweepDesktopSessions(deps)).rejects.toThrow("Docker");
    expect(await cleanupRows()).toEqual([`*:${signed.me.grantId}`]);
  });
});
