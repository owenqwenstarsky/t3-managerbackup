import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "../server/auth";
import type { BoardDeps } from "../server/boards";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import { byRank, rankBetween, type BoardDetail, type BoardItem, type BoardItemDetail } from "../server/shared/boards";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boards-"));
let db: Db;
let U: typeof import("../server/users");
let B: typeof import("../server/boards");
let realApp: Hono;
let app: Hono;
let deps: BoardDeps;
let streams: BoardStreams;
let admin: import("../server/users").UserRow;
let alice: typeof admin;
let bob: typeof admin;
let cookies: Record<string, string>;
let now: number;
let fetcher: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  B = await import("../server/boards");
  realApp = (await import("../server/index")).app as unknown as Hono;
}, 60_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log;");
  now = 1_800_000_000_000;
  admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  bob = await U.users.create({ username: "bob", displayName: "Bob", password: "password-1", role: "user" }, admin.id);
  cookies = {};
  for (const u of [admin, alice, bob]) cookies[u.id] = `t3m_sid=${(await U.sessions.create(u.id)).token}`;
  streams = new BoardStreams();
  fetcher = vi.fn();
  deps = {
    db: () => db,
    directory: U.directory,
    streams,
    giteaServers: () => [{ url: "https://git.example.com", token: "tok", updatedAt: 0 }],
    fetcher: fetcher as unknown as BoardDeps["fetcher"],
    now: () => now,
  };
  const { api } = B.createBoardsApi(deps, { pingMs: 10_000, streamMs: 200 });
  const wrap = new Hono<AuthEnv>();
  wrap.use("*", async (c, next) => {
    const id = c.req.header("x-user") ?? alice.id;
    const u = [admin, alice, bob].find((x) => x.id === id)!;
    c.set("user", { id: u.id, role: u.role } as AuthEnv["Variables"]["user"]);
    await next();
  });
  wrap.route("/", api);
  app = wrap as unknown as Hono;
});

function req<T = unknown>(method: string, url: string, body?: unknown, user = alice.id): Promise<{ status: number; body: T }> {
  return Promise.resolve(
    app.request(url, { method, headers: { "x-user": user, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  ).then(async (r) => ({ status: r.status, body: (await r.json()) as T }));
}

async function board(key = "T3M"): Promise<BoardDetail> {
  const r = await req<BoardDetail>("GET", `/${key}`);
  expect(r.status).toBe(200);
  return r.body;
}
async function newBoard(key = "T3M") {
  const r = await req("POST", "/", { key, title: "T3 Manager" }, admin.id);
  expect(r.status).toBe(201);
  return board(key);
}
async function newItem(title: string, extra: Record<string, unknown> = {}, key = "T3M"): Promise<BoardItem> {
  const r = await req<BoardItem>("POST", `/${key}/items`, { title, ...extra });
  expect(r.status).toBe(201);
  return r.body;
}

describe("rankBetween", () => {
  it("always sorts strictly between its neighbours", () => {
    let ranks: string[] = [rankBetween(null, null)];
    for (let i = 0; i < 400; i++) {
      const at = (i * 7919) % (ranks.length + 1);
      const r = rankBetween(ranks[at - 1] ?? null, ranks[at] ?? null);
      if (at > 0) expect(r > ranks[at - 1]).toBe(true);
      if (at < ranks.length) expect(r < ranks[at]).toBe(true);
      ranks = [...ranks.slice(0, at), r, ...ranks.slice(at)];
    }
    expect([...ranks].sort()).toEqual(ranks);
    expect(ranks.every((r) => !r.endsWith("0"))).toBe(true);
  });
  it("refuses neighbours in the wrong order", () => {
    expect(() => rankBetween("b", "a")).toThrow();
  });
});

describe("boards", () => {
  it("only admins create boards; new boards get the four default statuses", async () => {
    expect((await req("POST", "/", { key: "T3M", title: "x" })).status).toBe(403);
    const b = await newBoard();
    expect(b.statuses.map((s) => [s.name, s.category])).toEqual([
      ["Todo", "todo"], ["In progress", "in_progress"], ["In review", "review"], ["Done", "done"],
    ]);
    expect(b.automation.settledToDone).toBe(false);
    expect((await req("POST", "/", { key: "t3m", title: "again" }, admin.id)).status).toBe(409);
    expect((await req("POST", "/", { key: "1AB", title: "bad" }, admin.id)).status).toBe(400);
  });

  it("lists boards with open counts", async () => {
    await newBoard();
    const b = await board();
    await newItem("One");
    await newItem("Two", { statusId: b.statuses[3].id });
    const r = await req<{ key: string; itemCount: number; openCount: number }[]>("GET", "/");
    expect(r.body).toEqual([expect.objectContaining({ key: "T3M", itemCount: 2, openCount: 1 })]);
  });

  it("users can't change settings", async () => {
    const b = await newBoard();
    expect((await req("PATCH", "/T3M", { title: "x" })).status).toBe(403);
    expect((await req("PUT", "/T3M/statuses", { statuses: b.statuses })).status).toBe(403);
    expect((await req("PUT", "/T3M/fields", { fields: [] })).status).toBe(403);
    expect((await req("DELETE", "/T3M")).status).toBe(403);
  });

  it("replacing statuses moves cards out of removed ones", async () => {
    const b = await newBoard();
    const item = await newItem("Review me", { statusId: b.statuses[2].id });
    const kept = b.statuses.filter((s) => s.category !== "review");
    const r = await req<BoardDetail>("PUT", "/T3M/statuses", {
      statuses: [...kept.map((s) => ({ id: s.id, name: s.name, color: s.color, category: s.category })), { name: "Blocked", color: "red", category: "in_progress" }],
    }, admin.id);
    expect(r.status).toBe(200);
    expect(r.body.statuses.map((s) => s.name)).toEqual(["Todo", "In progress", "Done", "Blocked"]);
    // No other review status, so it lands in the first kept one.
    expect(r.body.items.find((i) => i.id === item.id)?.statusId).toBe(b.statuses[0].id);
  });

  it("custom fields validate values and drop removed options", async () => {
    await newBoard();
    let b = (await req<BoardDetail>("PUT", "/T3M/fields", {
      fields: [
        { name: "Effort", kind: "number" },
        { name: "Area", kind: "select", options: [{ id: "dash", name: "Dashboard", color: "blue" }, { id: "t3", name: "T3 Code", color: "green" }] },
        { name: "Due", kind: "date" },
      ],
    }, admin.id)).body;
    const [effort, area, due] = b.fields;
    const item = await newItem("Fielded", { custom: { [effort.id]: 3, [area.id]: "t3", [due.id]: "2026-12-31", bogus: "x" } });
    expect(item.custom).toEqual({ [effort.id]: 3, [area.id]: "t3", [due.id]: "2026-12-31" });
    expect((await req("PATCH", `/items/${item.id}`, { version: item.version, custom: { [area.id]: "nope" } })).status).toBe(400);
    expect((await req("PATCH", `/items/${item.id}`, { version: item.version, custom: { [due.id]: "tomorrow" } })).status).toBe(400);
    b = (await req<BoardDetail>("PUT", "/T3M/fields", {
      fields: [{ id: effort.id, name: "Effort", kind: "number" }, { id: area.id, name: "Area", kind: "select", options: [{ id: "dash", name: "Dashboard", color: "blue" }] }],
    }, admin.id)).body;
    expect(b.items[0].custom).toEqual({ [effort.id]: 3 });
    expect((await req("PUT", "/T3M/fields", { fields: [{ id: effort.id, name: "Effort", kind: "text" }] }, admin.id)).status).toBe(400);
  });

  it("deleting a board removes its cards", async () => {
    await newBoard();
    await newItem("Gone");
    expect((await req("DELETE", "/T3M", undefined, admin.id)).status).toBe(200);
    expect((await req("GET", "/T3M")).status).toBe(404);
    expect((await db.query("SELECT 1 FROM board_items")).length).toBe(0);
  });

  it("new cards start with the board's repository unless they name another or none", async () => {
    await newBoard();
    expect((await req("PATCH", "/T3M", { defaultRepo: "o/r" })).status).toBe(403);
    const saved = await req<BoardDetail & { filled: number }>("PATCH", "/T3M", { defaultRepo: "  o/r  " }, admin.id);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ defaultRepo: "o/r", filled: 0 });
    expect((await board()).defaultRepo).toBe("o/r");
    expect((await req<{ defaultRepo: string | null }[]>("GET", "/")).body[0].defaultRepo).toBe("o/r");
    expect((await newItem("Default")).repo).toBe("o/r");
    expect((await newItem("None", { repo: null })).repo).toBeNull();
    expect((await newItem("Blank", { repo: "" })).repo).toBeNull();
    expect((await newItem("Other", { repo: "o/other" })).repo).toBe("o/other");
    // Other settings leave it alone; an empty value clears it.
    await req("PATCH", "/T3M", { title: "Renamed" }, admin.id);
    expect((await board()).defaultRepo).toBe("o/r");
    await req("PATCH", "/T3M", { defaultRepo: "" }, admin.id);
    expect((await board()).defaultRepo).toBeNull();
    expect((await newItem("After clearing")).repo).toBeNull();
  });

  it("fills the repository in on cards that have none when asked", async () => {
    await newBoard();
    const blank = await newItem("Blank");
    const other = await newItem("Other", { repo: "o/other" });
    const r = await req<BoardDetail & { filled: number }>("PATCH", "/T3M", { defaultRepo: "o/r", fillEmptyRepos: true }, admin.id);
    expect(r.status).toBe(200);
    expect(r.body.filled).toBe(1);
    const items = new Map(r.body.items.map((i) => [i.id, i]));
    expect(items.get(blank.id)?.repo).toBe("o/r");
    expect(items.get(blank.id)?.contentVersion).toBe(blank.contentVersion + 1);
    expect(items.get(other.id)).toMatchObject({ repo: "o/other", contentVersion: other.contentVersion });
    const d = (await req<BoardItemDetail>("GET", `/items/${blank.id}`)).body;
    expect(d.activity.at(-1)).toMatchObject({
      kind: "field_change",
      actor: expect.objectContaining({ kind: "user", name: "Root" }),
      data: { field: "repo", from: null, to: "o/r" },
    });
    // Nothing left to fill, and clearing the default never fills.
    expect((await req<{ filled: number }>("PATCH", "/T3M", { fillEmptyRepos: true }, admin.id)).body.filled).toBe(0);
    await newItem("Blank again", { repo: null });
    expect((await req<{ filled: number }>("PATCH", "/T3M", { defaultRepo: "", fillEmptyRepos: true }, admin.id)).body.filled).toBe(0);
  });
});

describe("cards", () => {
  it("numbers cards per board and records who created them", async () => {
    await newBoard();
    const a = await newItem("First");
    const b = await newItem("Second");
    expect([a.ref, b.ref]).toEqual(["T3M-1", "T3M-2"]);
    const d = (await req<BoardItemDetail>("GET", `/items/${a.id}`)).body;
    expect(d.createdBy).toBe(alice.id);
    expect(d.activity).toEqual([expect.objectContaining({ kind: "created", actor: expect.objectContaining({ kind: "user", name: "Alice" }) })]);
  });

  it("content edits need the current version", async () => {
    await newBoard();
    const item = await newItem("Draft");
    expect((await req("PATCH", `/items/${item.id}`, { title: "No version" })).status).toBe(400);
    const ok = await req<BoardItem>("PATCH", `/items/${item.id}`, { version: item.version, title: "Edited", body: "Hello" });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(item.version + 1);
    const stale = await req<{ error: string; item: BoardItem }>("PATCH", `/items/${item.id}`, { version: item.version, title: "Stale" }, bob.id);
    expect(stale.status).toBe(409);
    expect(stale.body.item.title).toBe("Edited");
    const d = (await req<BoardItemDetail>("GET", `/items/${item.id}`)).body;
    expect(d.body).toBe("Hello");
    expect(d.activity.filter((a) => a.kind === "field_change").map((a) => a.data.field)).toEqual(["title", "description"]);
  });

  it("moves between and within columns without a version", async () => {
    const b = await newBoard();
    const [todo, doing, , done] = b.statuses;
    const one = await newItem("One");
    const two = await newItem("Two");
    const three = await newItem("Three");
    // Three to the top of Todo.
    await req("PATCH", `/items/${three.id}`, { move: { beforeId: one.id } });
    let col = (await board()).items.filter((i) => i.statusId === todo.id).sort(byRank).map((i) => i.title);
    expect(col).toEqual(["Three", "One", "Two"]);
    // Two between nothing in In progress.
    const moved = await req<BoardItem>("PATCH", `/items/${two.id}`, { statusId: doing.id });
    expect(moved.body.statusId).toBe(doing.id);
    // One after Two in In progress.
    await req("PATCH", `/items/${one.id}`, { statusId: doing.id, move: { afterId: two.id } });
    col = (await board()).items.filter((i) => i.statusId === doing.id).sort(byRank).map((i) => i.title);
    expect(col).toEqual(["Two", "One"]);
    const closed = await req<BoardItem>("PATCH", `/items/${one.id}`, { statusId: done.id });
    expect(closed.body.closedAt).not.toBeNull();
    const reopened = await req<BoardItem>("PATCH", `/items/${one.id}`, { statusId: todo.id });
    expect(reopened.body.closedAt).toBeNull();
    const row = (await db.query<{ manual_move_at: number }>("SELECT manual_move_at FROM board_items WHERE id = $1", [one.id]))[0];
    expect(Number(row.manual_move_at)).toBe(now);
  });

  it("assignees, labels and priority", async () => {
    await newBoard();
    const item = await newItem("Assign me", { labels: ["ui", "ui", " limits "], priority: "high" });
    expect(item.labels).toEqual(["ui", "limits"]);
    const r = await req<BoardItem>("PATCH", `/items/${item.id}`, { assigneeId: bob.id, priority: "urgent" });
    expect(r.body).toMatchObject({ assigneeId: bob.id, priority: "urgent" });
    expect((await req("PATCH", `/items/${item.id}`, { assigneeId: "00000000-0000-4000-8000-000000000000" })).status).toBe(400);
  });

  it("only the creator or an admin deletes a card", async () => {
    await newBoard();
    const item = await newItem("Mine");
    expect((await req("DELETE", `/items/${item.id}`, undefined, bob.id)).status).toBe(403);
    expect((await req("DELETE", `/items/${item.id}`, undefined, admin.id)).status).toBe(200);
    expect((await req("GET", `/items/${item.id}`)).status).toBe(404);
  });

  it("comments land in the activity", async () => {
    await newBoard();
    const item = await newItem("Talk");
    expect((await req("POST", `/items/${item.id}/comments`, { body: "  " })).status).toBe(400);
    await req("POST", `/items/${item.id}/comments`, { body: "Looks good" }, bob.id);
    const d = (await req<BoardItemDetail>("GET", `/items/${item.id}`)).body;
    expect(d.activity.at(-1)).toMatchObject({ kind: "comment", data: { body: "Looks good" }, actor: { name: "Bob" } });
  });
});

describe("links", () => {
  it("reads a Gitea PR's title and state, and warns about a second PR", async () => {
    await newBoard();
    const item = await newItem("Linked");
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ title: "Add limits banner", state: "open", pull_request: { merged: false } }) });
    let r = await req<BoardItem>("POST", `/items/${item.id}/links`, { url: "https://git.example.com/BloxBlast/t3-manager/pulls/44" });
    expect(r.status).toBe(200);
    expect(fetcher).toHaveBeenCalledWith("https://git.example.com/api/v1/repos/BloxBlast/t3-manager/issues/44", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "token tok" }) }));
    expect(r.body.links).toEqual([expect.objectContaining({ kind: "pull_request", title: "Add limits banner", state: "open" })]);
    expect(r.body.warnings).toEqual([]);
    // The same link again is a no-op.
    r = await req<BoardItem>("POST", `/items/${item.id}/links`, { url: "https://git.example.com/BloxBlast/t3-manager/pulls/44/" });
    expect(r.body.links).toHaveLength(1);
    // An /issues URL that's really a PR is stored as one.
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ title: "Second", state: "open", pull_request: { merged: false } }) });
    r = await req<BoardItem>("POST", `/items/${item.id}/links`, { url: "https://git.example.com/BloxBlast/t3-manager/issues/45" });
    expect(r.body.links.map((l) => l.url)).toContain("https://git.example.com/BloxBlast/t3-manager/pulls/45");
    expect(r.body.warnings).toEqual(["2 PRs linked, expected one"]);
    const second = r.body.links.find((l) => l.url?.endsWith("/45"))!;
    r = await req<BoardItem>("DELETE", `/items/${item.id}/links/${second.id}`);
    expect(r.body.warnings).toEqual([]);
  });

  it("re-linking a PR that's already linked doesn't move the card again", async () => {
    const b = await newBoard();
    const item = await newItem("Merged elsewhere");
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ title: "Done", state: "closed", pull_request: { merged: true } }) });
    const url = "https://git.example.com/BloxBlast/t3-manager/pulls/50";
    let r = await req<BoardItem>("POST", `/items/${item.id}/links`, { url });
    const done = b.statuses.find((s) => s.category === "done")!.id;
    const todo = b.statuses.find((s) => s.category === "todo")!.id;
    expect(r.body.statusId).toBe(done);
    // Someone moves it back on purpose, and long enough ago that automation could move it.
    await req("PATCH", `/items/${item.id}`, { statusId: todo });
    now += 60 * 60_000;
    r = await req<BoardItem>("POST", `/items/${item.id}/links`, { url });
    expect(r.status).toBe(200);
    expect(r.body.statusId).toBe(todo);
  });

  it("keeps a link it couldn't look up, and rejects addresses that aren't issues or PRs", async () => {
    await newBoard();
    const item = await newItem("Offline");
    fetcher.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const r = await req<BoardItem>("POST", `/items/${item.id}/links`, { url: "https://git.example.com/a/b/issues/3" });
    expect(r.body.links[0]).toMatchObject({ kind: "issue", state: "unknown", title: "a/b#3" });
    expect((await req("POST", `/items/${item.id}/links`, { url: "https://git.example.com/a/b" })).status).toBe(400);
  });
});

describe("stream", () => {
  it("publishes card changes and replays what a client missed", async () => {
    const b = await newBoard();
    const seen: string[] = [];
    const off = streams.subscribe(b.id, (e) => seen.push(e.event.type));
    const start = streams.seq(b.id);
    const item = await newItem("Live");
    await req("PATCH", `/items/${item.id}`, { priority: "low" });
    await req("DELETE", `/items/${item.id}`, undefined, admin.id);
    off();
    expect(seen).toEqual(["item", "item", "item.deleted"]);
    expect(streams.since(b.id, start)?.map((e) => e.event.type)).toEqual(["item", "item", "item.deleted"]);
    expect(streams.since(b.id, streams.seq(b.id))).toEqual([]);
    expect(streams.since(b.id, start - 10_000)).toBeNull();
    expect(streams.since(b.id, streams.seq(b.id) + 1)).toBeNull();
  });

  it("serves SSE with resume ids", async () => {
    const b = await newBoard();
    const start = streams.seq(b.id);
    await newItem("Before connect");
    const res = await app.request(`/T3M/stream`, { headers: { "x-user": alice.id, "Last-Event-ID": String(start) } });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: board");
    expect(text).toContain(`id: ${start + 1}`);
    expect(text).toContain("Before connect");
  });
});

describe("dashboard routes", () => {
  function cookieReq(method: string, url: string, userId: string, body?: unknown) {
    return realApp.request(url, { method, headers: { Cookie: cookies[userId], "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  it("lets users use cards and keeps settings admin-only", async () => {
    expect((await cookieReq("POST", "/api/boards", alice.id, { key: "T3M", title: "x" })).status).toBe(403);
    expect((await cookieReq("POST", "/api/boards", admin.id, { key: "T3M", title: "T3 Manager" })).status).toBe(201);
    expect((await cookieReq("GET", "/api/boards", alice.id)).status).toBe(200);
    expect((await cookieReq("GET", "/api/boards/T3M", alice.id)).status).toBe(200);
    const created = await cookieReq("POST", "/api/boards/T3M/items", alice.id, { title: "From a user" });
    expect(created.status).toBe(201);
    const item = (await created.json()) as BoardItem;
    expect((await cookieReq("PATCH", `/api/boards/items/${item.id}`, alice.id, { priority: "high" })).status).toBe(200);
    expect((await cookieReq("POST", `/api/boards/items/${item.id}/comments`, alice.id, { body: "hi" })).status).toBe(200);
    expect((await cookieReq("PUT", "/api/boards/T3M/fields", alice.id, { fields: [] })).status).toBe(403);
    expect((await cookieReq("PATCH", "/api/boards/T3M", alice.id, { title: "x" })).status).toBe(403);
    const conflict = await cookieReq("PATCH", `/api/boards/items/${item.id}`, alice.id, { version: 1, title: "stale" });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { item?: BoardItem }).item?.id).toBe(item.id);
  });
  it("lets users refine a description, and keeps the small model's settings admin-only", async () => {
    await cookieReq("POST", "/api/boards", admin.id, { key: "T3M", title: "T3 Manager" });
    const item = (await (await cookieReq("POST", "/api/boards/T3M/items", alice.id, { title: "Refine me", body: "some text" })).json()) as BoardItem;
    // No small model is set up here: the route is reachable and says so (not a 403).
    const r = await cookieReq("POST", `/api/boards/items/${item.id}/refine`, alice.id, {});
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: string }).error).toMatch(/small model/i);
    expect((await cookieReq("GET", "/api/small-model", alice.id)).status).toBe(403);
    expect((await cookieReq("PUT", "/api/small-model", alice.id, { model: "x" })).status).toBe(403);
    expect((await cookieReq("PUT", "/api/small-model", admin.id, { model: "has space" })).status).toBe(400);
  });
});
