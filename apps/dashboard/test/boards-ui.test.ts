import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanDeps } from "../server/boardplan";
import type { BoardDeps } from "../server/boards";
import type { ThreadCard } from "../server/boards-ui";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import type { DesktopApiDeps } from "../server/desktopauth";
import type { BoardDetail, BoardItem, BoardItemDetail } from "../server/shared/boards";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boards-ui-"));
let db: Db;
let U: typeof import("../server/users");
let envApp: Hono;
let desktopApp: Hono;
let admin: import("../server/users").UserRow;
let alice: typeof admin;
let bob: typeof admin;
let aliceToken: string;
let bobToken: string;
let adminToken: string;
let created: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
}, 60_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db.close();
});

/** A desktop sign-in for `userId`, as the authorize/token exchange would leave it. */
async function grant(userId: string): Promise<string> {
  const token = `t3md_${randomBytes(32).toString("base64url")}`;
  const now = Date.now();
  await db.query(
    "INSERT INTO desktop_grants (id, user_id, token_hash, device_name, platform, app_version, created_at, last_used_at, expires_at) VALUES ($1,$2,$3,'laptop','linux','1',$4,$4,$5)",
    [randomUUID(), userId, U.hashToken(token), now, now + 3600_000],
  );
  return token;
}

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM desktop_grants; DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log;");
  admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  bob = await U.users.create({ username: "bob", displayName: "Bob", password: "password-1", role: "user" }, admin.id);
  await U.owners.set("alice-env", alice.id, admin.id);
  await U.owners.set("bob-env", bob.id, admin.id);
  aliceToken = await grant(alice.id);
  bobToken = await grant(bob.id);
  adminToken = await grant(admin.id);
  const fetcher = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ title: "Add limits banner", state: "open", pull_request: { merged: false } }) }));
  const deps: BoardDeps = {
    db: () => db,
    directory: U.directory,
    streams: new BoardStreams(),
    giteaServers: () => [{ url: "https://git.example.com", token: "tok", updatedAt: 0 }],
    fetcher: fetcher as unknown as BoardDeps["fetcher"],
    now: () => Date.now(),
  };
  created = vi.fn(async () => ({ threadId: "thread-new", projectId: "p1", runId: "r1" }));
  const planDeps: PlanDeps = {
    threads: { projects: async () => [{ id: "p1", title: "t3-manager", workspaceRoot: "/w/t3-manager" }], create: created as never, send: vi.fn(async () => ({})) },
    catalogs: { get: async () => ({ providers: [{ id: "claudeAgent", driverKind: "claudeAgent", label: "Claude", models: [{ id: "claude-opus-5-5", label: "Opus", efforts: ["high"], fastMode: false }] }] }) },
    repoInfo: async () => ({ "/w/t3-manager": { remote: "https://git.example.com/o/t3-manager.git", defaultRef: "origin/master", head: "master" } }),
    envOwners: () => U.directory.owners(),
    userName: () => undefined,
    defaultGiteaServer: () => undefined,
  };
  const B = await import("../server/boards");
  await B.createBoardStore(deps).create({ key: "T3M", title: "T3 Manager" }, admin.id);
  const E = await import("../server/boards-env");
  const UI = await import("../server/boards-ui");
  const DA = await import("../server/desktopauth");
  envApp = E.createEnvBoardsApi(
    { board: deps, directory: U.directory, envKeys: () => [{ env: "alice-env", key: "key-a" }] },
    [UI.viewRoutes],
  ) as unknown as Hono;
  const desktopDeps = { listEnvs: async () => [], sessions: async () => [], revokeSession: async () => {}, pair: async () => { throw new Error("unused"); }, start: async () => {} } as unknown as DesktopApiDeps;
  desktopApp = new Hono();
  desktopApp.onError((e, c) => c.json({ error: e.message }, ((e as { status?: number }).status ?? 500) as 400));
  const X = await import("../server/boards-extra");
  const extra = X.boardExtraRoutes({ db: () => db, threads: { read: async () => { throw Object.assign(new Error("gone"), { status: 404 }); } } });
  desktopApp.route("/api/desktop/v1", DA.createDesktopApi(desktopDeps, [UI.desktopBoardRoutes(deps, planDeps, [extra])]));
});

async function call<T = unknown>(app: Hono, method: string, url: string, token: string, body?: unknown): Promise<{ status: number; body: T }> {
  const r = await app.request(url, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as T };
}
/** T3 Code's server, with the environment's proxy key (which agents there can read). */
const env = <T = unknown>(method: string, url: string, body?: unknown) => call<T>(envApp, method, url, "key-a", body);
/** The desktop app, with a person's own sign-in. */
const desk = <T = unknown>(method: string, url: string, body?: unknown, token = aliceToken) => call<T>(desktopApp, method, `/api/desktop/v1${url}`, token, body);

describe("boards inside T3 Code", () => {
  it("only reads with the environment's key, so its agents can't act as the owner", async () => {
    expect((await env<{ key: string }[]>("GET", "/view/boards")).body.map((b) => b.key)).toEqual(["T3M"]);
    const item = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Existing" })).body;
    expect((await env<BoardItemDetail & { viewerEnv: string }>("GET", `/view/items/${item.id}`)).body.viewerEnv).toBe("alice-env");
    // The routes that used to act as the owner are gone, and nothing under /view writes.
    for (const [method, url, body] of [
      ["POST", "/ui/boards/T3M/items", { title: "Forged" }],
      ["PATCH", `/ui/items/${item.id}`, { title: "Forged" }],
      ["POST", `/ui/items/${item.id}/plan`, { projectId: "p1" }],
      ["POST", "/view/boards/T3M/items", { title: "Forged" }],
      ["PATCH", `/view/items/${item.id}`, { title: "Forged" }],
    ] as const)
      expect((await env(method, url, body)).status).toBe(404);
    // Nor does the proxy key pass for a person's sign-in.
    expect((await desk("POST", "/boards/T3M/items", { title: "Forged" }, "key-a")).status).toBe(401);
    expect((await desk<BoardDetail>("GET", "/boards/T3M")).status).toBe(404);
    expect((await env<BoardDetail>("GET", "/view/boards/T3M")).body.items.map((i) => i.title)).toEqual(["Existing"]);
  });

  it("has the card extras (dependencies, archive) for the person signed in", async () => {
    const a = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Schema" })).body;
    const b = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "API" })).body;
    const r = await desk<{ item: BoardItemDetail }>("POST", `/boards/items/${b.id}/deps`, { blockedBy: a.ref });
    expect(r.status).toBe(200);
    expect(r.body.item.deps.blockedBy.map((d) => d.ref)).toEqual([a.ref]);
    expect(r.body.item.activity.at(-1)).toMatchObject({ kind: "dependency", actor: { kind: "user", name: "Alice" } });
    expect((await desk("POST", `/boards/items/${b.id}/archive`)).status).toBe(200);
    expect((await desk<{ items: { ref: string }[] }>("GET", "/boards/T3M/archived")).body.items.map((i) => i.ref)).toEqual([b.ref]);
    // Still only with a person's sign-in.
    expect((await desk("POST", `/boards/items/${a.id}/archive`, undefined, "key-a")).status).toBe(401);
  });

  it("changes cards as the person signed in to the desktop app", async () => {
    const item = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "From T3 Code" })).body;
    const b = (await env<BoardDetail>("GET", "/view/boards/T3M")).body;
    await desk("PATCH", `/boards/items/${item.id}`, { statusId: b.statuses[1].id });
    await desk("POST", `/boards/items/${item.id}/comments`, { body: "hi" }, bobToken);
    const d = (await env<BoardItemDetail>("GET", `/view/items/${item.id}`)).body;
    expect(d.statusId).toBe(b.statuses[1].id);
    expect(d.activity.map((a) => [a.kind, a.actor.kind, a.actor.name])).toEqual([["created", "user", "Alice"], ["status_change", "user", "Alice"], ["comment", "user", "Bob"]]);
  });

  it("creates a card from a thread only in an environment the person may use", async () => {
    const item = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Fix the thing", env: "alice-env", threadId: "thread-1", threadTitle: "Thread title" })).body;
    expect(item.links).toEqual([expect.objectContaining({ kind: "thread", primary: true, threadId: "thread-1", env: "alice-env", title: "Thread title" })]);
    const view = (await env<{ env: string; cards: Record<string, ThreadCard> }>("GET", "/view/threads")).body;
    expect(view.env).toBe("alice-env");
    expect(view.cards["thread-1"]).toMatchObject({ ref: "T3M-1", status: "Todo", category: "todo", primary: true });
    // Bob can't put Alice's threads on cards.
    const count = async () => (await env<BoardDetail>("GET", "/view/boards/T3M")).body.items.length;
    expect((await desk("POST", "/boards/T3M/items", { title: "Bob's", env: "alice-env", threadId: "thread-9" }, bobToken)).status).toBe(404);
    expect(await count()).toBe(1);
    // One thread per card, one card per thread; a refused thread leaves no card behind.
    const dup = await desk<{ error: string }>("POST", "/boards/T3M/items", { title: "Again", env: "alice-env", threadId: "thread-1" });
    expect([dup.status, dup.body.error]).toEqual([409, "This thread is already linked to T3M-1"]);
    expect(await count()).toBe(1);
    const other = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Other" })).body;
    expect((await desk("POST", `/boards/items/${other.id}/thread`, { env: "alice-env", threadId: "thread-2" }, bobToken)).status).toBe(404);
    expect((await desk("POST", `/boards/items/${item.id}/thread`, { env: "alice-env", threadId: "thread-2" })).status).toBe(409);
    expect((await desk("POST", `/boards/items/${other.id}/thread`, { env: "alice-env", threadId: "thread-2", title: "Two" })).status).toBe(200);
  });

  it("plans a card in the person's own environment", async () => {
    const item = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Plan me" })).body;
    expect((await desk("GET", `/boards/items/${item.id}/projects?env=alice-env`, undefined, bobToken)).status).toBe(404);
    expect((await desk("POST", `/boards/items/${item.id}/plan`, { env: "alice-env", projectId: "p1" }, bobToken)).status).toBe(404);
    const projects = await desk<{ projects: { id: string }[] }>("GET", `/boards/items/${item.id}/projects?env=alice-env`);
    expect(projects.body.projects.map((p) => p.id)).toEqual(["p1"]);
    const r = await desk<BoardItem>("POST", `/boards/items/${item.id}/plan`, { env: "alice-env", projectId: "p1" });
    expect(r.status).toBe(200);
    expect(r.body.plan.state).toBe("planning");
    expect(created).toHaveBeenCalledWith("alice-env", expect.objectContaining({ interactionMode: "plan" }));
  });

  it("lists models only for an environment the person may use", async () => {
    expect((await desk("GET", "/boards/T3M/models?env=alice-env", undefined, bobToken)).status).toBe(404);
    const r = await desk<{ providers: { id: string }[] }>("GET", "/boards/T3M/models?env=alice-env");
    expect(r.status).toBe(200);
    expect(r.body.providers.map((p) => p.id)).toEqual(["claudeAgent"]);
    expect((await desk("GET", "/boards/NOPE/models?env=alice-env")).status).toBe(404);
  });

  it("drops a plan that belongs to the card's previous thread when a new thread is linked", async () => {
    const item = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Replan" })).body;
    await desk("POST", `/boards/items/${item.id}/plan`, { env: "alice-env", projectId: "p1" });
    await db.query("UPDATE board_item_links SET state = 'archived' WHERE item_id = $1", [item.id]);
    const linked = await desk<BoardItem>("POST", `/boards/items/${item.id}/thread`, { env: "alice-env", threadId: "thread-3" });
    expect(linked.status).toBe(200);
    expect(linked.body.plan).toMatchObject({ state: "none", version: 0 });
  });

  it("watches, unwatches and removes a thread from its card", async () => {
    const card = await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Banner", env: "alice-env", threadId: "t-1", threadTitle: "Banner thread" });
    expect(card.status).toBe(201);
    expect(card.body.links[0]).toMatchObject({ kind: "thread", primary: true, watching: true });
    const threads = await env<{ cards: Record<string, { watching: boolean }> }>("GET", "/view/threads");
    expect(threads.body.cards["t-1"].watching).toBe(true);
    const off = await desk<BoardItem>("POST", `/boards/items/${card.body.id}/watch`, { env: "alice-env", threadId: "t-1", watching: false });
    expect(off.body.links[0].watching).toBe(false);
    expect((await desk("POST", `/boards/items/${card.body.id}/watch`, { env: "bob-env", threadId: "t-1", watching: true })).status).toBe(404);
    const gone = await desk<BoardItem>("DELETE", `/boards/items/${card.body.id}/thread`, { env: "alice-env", threadId: "t-1" });
    expect(gone.body.links).toEqual([]);
  });

  it("deletes a card only for its creator or an admin", async () => {
    const card = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Mine" })).body;
    expect((await desk("DELETE", `/boards/items/${card.id}`, undefined, bobToken)).status).toBe(403);
    expect((await desk("DELETE", `/boards/items/${card.id}`)).status).toBe(200);
    const other = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Bob's" }, bobToken)).body;
    expect((await desk("DELETE", `/boards/items/${other.id}`, undefined, adminToken)).status).toBe(200);
    expect((await env<BoardDetail>("GET", "/view/boards/T3M")).body.items).toEqual([]);
  });

  it("links and unlinks a pull request", async () => {
    const card = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Banner" })).body;
    const linked = await desk<BoardItem>("POST", `/boards/items/${card.id}/links`, { url: "https://git.example.com/BloxBlast/t3-manager/pulls/44" }, bobToken);
    expect(linked.body.links).toEqual([expect.objectContaining({ kind: "pull_request", title: "Add limits banner", state: "open" })]);
    expect((await desk("POST", `/boards/items/${card.id}/links`, { url: "not a link" })).status).toBe(400);
    const gone = await desk<BoardItem>("DELETE", `/boards/items/${card.id}/links/${linked.body.links[0].id}`);
    expect(gone.body.links).toEqual([]);
    const d = (await env<BoardItemDetail>("GET", `/view/items/${card.id}`)).body;
    expect(d.activity.filter((a) => a.kind === "link").map((a) => [a.actor.name, a.data.action])).toEqual([["Bob", "added"], ["Alice", "removed"]]);
  });

  it("lists the environments a person may start a card's thread in", async () => {
    const card = (await desk<BoardItem>("POST", "/boards/T3M/items", { title: "Banner" })).body;
    const mine = await desk<{ envs: { name: string; mine: boolean }[] }>("GET", `/boards/items/${card.id}/targets`);
    expect(mine.body.envs).toEqual([expect.objectContaining({ name: "alice-env", mine: true })]);
    const all = await desk<{ envs: { name: string }[] }>("GET", `/boards/items/${card.id}/targets`, undefined, adminToken);
    expect(all.body.envs.map((e) => e.name)).toEqual(expect.arrayContaining(["alice-env", "bob-env"]));
  });

  it("changes board settings only for an admin", async () => {
    expect((await desk("POST", "/boards", { key: "OPS", title: "Ops" })).status).toBe(403);
    expect((await desk("PATCH", "/boards/T3M", { title: "Renamed" })).status).toBe(403);
    expect((await desk("DELETE", "/boards/T3M")).status).toBe(403);
    expect((await desk("PUT", "/boards/T3M/fields", { fields: [] })).status).toBe(403);
    const created = await desk<{ key: string }>("POST", "/boards", { key: "OPS", title: "Ops" }, adminToken);
    expect(created.status).toBe(201);
    const renamed = await desk<BoardDetail & { filled: number }>("PATCH", "/boards/OPS", { title: "Operations", defaultRepo: "o/ops", fillEmptyRepos: true }, adminToken);
    expect(renamed.body).toMatchObject({ title: "Operations", defaultRepo: "o/ops", filled: 0 });
    const statuses = renamed.body.statuses.map((s) => ({ id: s.id, name: s.name, color: s.color, category: s.category }));
    const reordered = await desk<BoardDetail>("PUT", "/boards/OPS/statuses", { statuses: [...statuses].reverse() }, adminToken);
    expect(reordered.status).toBe(200);
    const models = { plan: { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", fastMode: false }, implement: null };
    expect((await desk("PATCH", "/boards/OPS", { threadModels: models })).status).toBe(403);
    expect((await desk<BoardDetail>("PATCH", "/boards/OPS", { threadModels: models }, adminToken)).body.threadModels).toEqual(models);
    expect((await env<{ key: string; threadModels: unknown }[]>("GET", "/view/boards")).body.find((b) => b.key === "OPS")?.threadModels).toEqual(models);
    expect((await desk("DELETE", "/boards/OPS", undefined, adminToken)).status).toBe(200);
    expect((await env<{ key: string }[]>("GET", "/view/boards")).body.map((b) => b.key)).toEqual(["T3M"]);
  });
});
