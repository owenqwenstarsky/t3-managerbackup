import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCard } from "../server/boards-agent";
import type { BoardDeps } from "../server/boards";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import type { BoardDetail, BoardItemDetail } from "../server/shared/boards";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boards-agent-"));
let db: Db;
let U: typeof import("../server/users");
let B: typeof import("../server/boards");
let envApp: Hono;
let deps: BoardDeps;
let store: import("../server/boards").BoardStore;
let admin: import("../server/users").UserRow;
let alice: typeof admin;
let cardId: string;
let fieldIds: { effort: string; area: string };

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  B = await import("../server/boards");
}, 60_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log;");
  admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  await U.owners.set("alice-env", alice.id, admin.id);
  deps = { db: () => db, directory: U.directory, streams: new BoardStreams(), giteaServers: () => [], now: () => Date.now() };
  store = B.createBoardStore(deps);
  const E = await import("../server/boards-env");
  const A = await import("../server/boards-agent");
  envApp = E.createEnvBoardsApi(
    { board: deps, directory: U.directory, envKeys: () => [{ env: "alice-env", key: "key-alice" }], writesPerMinute: 5 },
    [A.agentRoutes],
  ) as unknown as Hono;
  await store.create({ key: "T3M", title: "T3 Manager" }, admin.id);
  await store.setFields("T3M", { fields: [{ name: "Effort", kind: "number" }, { name: "Area", kind: "select", options: [{ id: "dash", name: "Dashboard", color: "blue" }] }] }, admin.id);
  const b: BoardDetail = await store.get("T3M");
  fieldIds = { effort: b.fields[0].id, area: b.fields[1].id };
  const item = await store.createItem("T3M", { title: "Usage banner", body: "Show it at 80%.", repo: "BloxBlast/t3-manager" }, { kind: "user", userId: alice.id });
  cardId = item.id;
  await db.query(
    "INSERT INTO board_item_links (id, item_id, kind, is_primary, env, thread_id, state, mode, created_at, updated_at) VALUES (gen_random_uuid(), $1, 'thread', true, 'alice-env', 'thread-1', 'running', 'default', 0, 0)",
    [cardId],
  );
  await db.query("UPDATE board_items SET plan_state = 'approved', plan_version = 1, plan_md = '# The plan' WHERE id = $1", [cardId]);
});

async function req<T = unknown>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const r = await envApp.request(url, { method, headers: { Authorization: "Bearer key-alice", "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as T };
}

describe("agent board endpoints", () => {
  it("show the review bot's thread and review, and label its comments", async () => {
    await db.query(
      "INSERT INTO board_item_links (id, item_id, kind, is_primary, watching, role, env, thread_id, state, mode, created_at, updated_at) VALUES (gen_random_uuid(), $1, 'thread', false, false, 'reviewer', 'alice-env', 'review-1', 'running', 'default', 1, 1)",
      [cardId],
    );
    await db.query(
      "INSERT INTO board_reviews (id, item_id, pr_url, env, thread_id, state, audited_sha, rounds, created_at, updated_at) VALUES (gen_random_uuid(), $1, 'https://git.example.com/a/b/pulls/1', 'alice-env', 'review-1', 'idle', $2, 2, 1, 1)",
      [cardId, "a".repeat(40)],
    );
    const posted = await req("POST", "/agent/items/current/comments", { threadId: "review-1", body: "Fixed: the null check (abc1234)" });
    expect(posted.status).toBe(200);
    const r = await req<{ card: AgentCard }>("GET", "/agent/current?threadId=thread-1");
    expect(r.body.card.links.find((l) => l.reviewer)).toMatchObject({ kind: "thread", state: "running" });
    expect(r.body.card.review).toEqual({ state: "idle", bot: "Review bot", auditedSha: "a".repeat(40), rounds: 2 });
    const full = await req<{ card: AgentCard }>("GET", "/agent/items/current?threadId=thread-1");
    expect(full.body.card.comments?.at(-1)).toMatchObject({ by: "Review bot (review bot)", body: "Fixed: the null check (abc1234)" });
    const edit = await req<{ error: string }>("POST", "/agent/items/current/update", { threadId: "review-1", status: "done" });
    expect(edit.status).toBe(403);
    expect(edit.body.error).toMatch(/doesn't change cards/);
  });

  it("find the calling thread's card, with its plan and description", async () => {
    const r = await req<{ card: AgentCard }>("GET", "/agent/current?threadId=thread-1");
    expect(r.body.card).toMatchObject({
      ref: "T3M-1", board: "T3M", status: "Todo", category: "todo", description: "Show it at 80%.",
      plan: { state: "approved", version: 1, markdown: "# The plan" },
      links: [{ kind: "thread", thisThread: true }],
    });
    expect((await req<{ card: null }>("GET", "/agent/current?threadId=other")).body.card).toBeNull();
    expect((await req<{ card: AgentCard }>("GET", "/agent/items/t3m-1")).body.card.ref).toBe("T3M-1");
    expect((await req("GET", "/agent/items/nope")).status).toBe(400);
    expect((await req("GET", "/agent/items/T3M-99")).status).toBe(404);
  });

  it("update by names: status, assignee and custom fields", async () => {
    const r = await req<{ card: AgentCard }>("POST", "/agent/items/current/update", {
      threadId: "thread-1", status: "review", assignee: "alice", fields: { effort: 3, Area: "dashboard" }, labels: ["ui", "ui"],
    });
    expect(r.status).toBe(200);
    expect(r.body.card).toMatchObject({ status: "In review", assignee: "alice", fields: { Effort: 3, Area: "Dashboard" }, labels: ["ui"] });
    const bad = await req<{ error: string }>("POST", "/agent/items/T3M-1/update", { status: "Shipped" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("Todo, In progress, In review, Done");
    expect((await req<{ error: string }>("POST", "/agent/items/T3M-1/update", { fields: { Area: "Proxy" } })).body.error).toContain("Dashboard");
    expect((await req("POST", "/agent/items/current/update", { status: "done" })).status).toBe(400);
    const d: BoardItemDetail = await store.getItem(cardId);
    expect(d.custom).toEqual({ [fieldIds.effort]: 3, [fieldIds.area]: "dash" });
    expect(d.activity.find((a) => a.kind === "status_change")?.actor).toMatchObject({ kind: "agent", env: "alice-env", threadId: "thread-1", name: "Alice" });
  });

  it("comment and search, but never delete cards", async () => {
    expect((await req("POST", "/agent/items/current/comments", { threadId: "thread-1", body: "Step 1 done" })).status).toBe(200);
    expect((await store.getItem(cardId)).activity.at(-1)).toMatchObject({ kind: "comment", data: { body: "Step 1 done" }, actor: { kind: "agent" } });
    const found = await req<{ cards: AgentCard[] }>("GET", "/agent/search?query=banner");
    expect(found.body.cards.map((c) => c.ref)).toEqual(["T3M-1"]);
    expect((await req<{ cards: AgentCard[] }>("GET", "/agent/search?status=in%20progress")).body.cards).toEqual([]);
    expect((await req<{ cards: AgentCard[] }>("GET", "/agent/search?status=todo&assignee=none")).body.cards).toHaveLength(1);
    const boards = await req<{ boards: { key: string; fields: { name: string; options?: string[] }[] }[] }>("GET", "/agent/boards");
    expect(boards.body.boards[0]).toMatchObject({ key: "T3M", fields: [{ name: "Effort" }, { name: "Area", options: ["Dashboard"] }] });
    expect((await req("POST", "/agent/items", { title: "x" })).status).toBe(404);
    expect((await req("POST", "/T3M/items", { title: "x" })).status).toBe(404);
  });

  it("limit how fast one environment writes", async () => {
    for (let i = 0; i < 5; i++) expect((await req("POST", "/agent/items/T3M-1/comments", { body: `c${i}` })).status).toBe(200);
    expect((await req("POST", "/agent/items/T3M-1/comments", { body: "too many" })).status).toBe(429);
    expect((await req("GET", "/agent/items/T3M-1")).status).toBe(200);
  });

  it("edit the title and description on top of the current card", async () => {
    // A person's comment and move in between don't make the agent's edit conflict.
    await store.comment(cardId, "Also the dark theme", { kind: "user", userId: alice.id });
    const r = await req<{ card: AgentCard }>("POST", "/agent/items/current/update", { threadId: "thread-1", title: "Usage banner at 80%", description: "Show it at 80%, in both themes." });
    expect(r.status).toBe(200);
    expect(r.body.card).toMatchObject({ title: "Usage banner at 80%", contentVersion: 1, watching: false });
    expect((await store.getItem(cardId)).body).toBe("Show it at 80%, in both themes.");
    // With a stale contentVersion it's refused with a message the agent can act on.
    const stale = await req<{ error: string }>("POST", "/agent/items/current/update", { threadId: "thread-1", description: "old", contentVersion: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain("Read the card again");
    expect((await req<{ error: string }>("POST", "/agent/items/T3M-1/update", {})).body.error).toContain("Nothing to change");
  });

  it("create a card for the calling thread, which links and watches it", async () => {
    const r = await req<{ card: AgentCard }>("POST", "/agent/boards/t3m/items", {
      threadId: "thread-2", title: "Dark theme banner", description: "Follow-up", status: "In progress", assignee: "@alice", priority: "high", labels: ["ui"],
    });
    expect(r.status).toBe(201);
    expect(r.body.card).toMatchObject({ ref: "T3M-2", status: "In progress", assignee: "alice", priority: "high", watching: true, links: [{ kind: "thread", primary: true, thisThread: true }] });
    const again = await req<{ error: string }>("POST", "/agent/boards/T3M/items", { threadId: "thread-2", title: "Another" });
    expect(again.status).toBe(409);
    expect(again.body.error).toContain("already on T3M-2");
    expect((await req<{ error: string }>("POST", "/agent/boards/NOPE/items", { threadId: "thread-3", title: "x" })).body.error).toContain("Boards: T3M");
    expect(r.body.card.repo).toBeNull();
    expect((await req<{ error: string }>("POST", "/agent/boards/T3M/items", { threadId: "thread-3", title: "x", assignee: "bob" })).body.error).toContain("Usernames: alice, root");
    // Nothing was left behind by the refused calls.
    expect((await store.get("T3M")).items).toHaveLength(2);
  });

  it("give new cards the board's repository, and show it in the boards list", async () => {
    await store.update("T3M", { defaultRepo: "BloxBlast/t3-manager" }, admin.id);
    expect((await req<{ boards: { repo: string | null }[] }>("GET", "/agent/boards")).body.boards[0].repo).toBe("BloxBlast/t3-manager");
    const r = await req<{ card: AgentCard }>("POST", "/agent/boards/T3M/items", { threadId: "thread-4", title: "Uses the default" });
    expect(r.body.card.repo).toBe("BloxBlast/t3-manager");
    const other = await req<{ card: AgentCard }>("POST", "/agent/boards/T3M/items", { threadId: "thread-5", title: "Elsewhere", repo: "BloxBlast/proxy" });
    expect(other.body.card.repo).toBe("BloxBlast/proxy");
  });

  it("watch and unwatch a card", async () => {
    // thread-1 is the card's running thread, so another thread can't take it over.
    expect((await req<{ error: string }>("POST", "/agent/items/T3M-1/watch", { threadId: "thread-9" })).status).toBe(409);
    expect((await req<{ card: AgentCard }>("POST", "/agent/items/current/watch", { threadId: "thread-1" })).body.card.watching).toBe(true);
    expect((await req<{ card: AgentCard }>("POST", "/agent/items/current/unwatch", { threadId: "thread-1" })).body.card).toMatchObject({ watching: false, links: [{ thisThread: true }] });
    // Once the thread settled, a new thread can attach itself and watch.
    await db.query("UPDATE board_item_links SET state = 'settled' WHERE thread_id = 'thread-1'");
    const r = await req<{ card: AgentCard }>("POST", "/agent/items/T3M-1/watch", { threadId: "thread-9" });
    expect(r.body.card).toMatchObject({ watching: true, plan: { state: "approved" } });
    expect(r.body.card.links.find((l) => l.thisThread)).toMatchObject({ primary: true });
  });

  it("let automation move a card right after the agent moved it", async () => {
    expect((await req("POST", "/agent/items/current/update", { threadId: "thread-1", status: "in progress" })).status).toBe(200);
    await store.automate(cardId, { kind: "pr", state: "open" });
    const b = await store.get("T3M");
    expect(b.statuses.find((s) => s.id === b.items[0].statusId)?.category).toBe("review");
  });

  it("search errors name what exists", async () => {
    expect((await req<{ error: string }>("GET", "/agent/search?board=NOPE")).body.error).toContain("Boards: T3M");
    expect((await req<{ error: string }>("GET", "/agent/search?status=shipped")).body.error).toContain("Todo");
    expect((await req<{ cards: AgentCard[] }>("GET", "/agent/search?status=To%20do")).body.cards).toHaveLength(1);
    expect((await req<{ cards: AgentCard[] }>("GET", "/agent/search?query=%25zz")).body.cards).toHaveLength(0);
    expect((await req<{ cards: AgentCard[] }>("GET", "/agent/search?query=80%25")).body.cards).toHaveLength(1);
    const boards = await req<{ users: { username: string }[] }>("GET", "/agent/boards");
    expect(boards.body.users.map((u) => u.username)).toEqual(["alice", "root"]);
  });
});
