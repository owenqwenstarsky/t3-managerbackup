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
  D.useDb(db);
  U = await import("../server/users");
  B = await import("../server/boards");
}, 60_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM env_owners; DELETE FROM users; DELETE FROM audit_log;");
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

  it("comment and search, but never create or delete cards", async () => {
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
});
