import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanDeps } from "../server/boardplan";
import type { BoardDeps } from "../server/boards";
import type { ThreadCard } from "../server/boards-ui";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import type { BoardDetail, BoardItem, BoardItemDetail } from "../server/shared/boards";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boards-ui-"));
let db: Db;
let U: typeof import("../server/users");
let app: Hono;
let admin: import("../server/users").UserRow;
let alice: typeof admin;
let created: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db);
  U = await import("../server/users");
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
  const deps: BoardDeps = { db: () => db, directory: U.directory, streams: new BoardStreams(), giteaServers: () => [], now: () => Date.now() };
  created = vi.fn(async () => ({ threadId: "thread-new", projectId: "p1", runId: "r1" }));
  const planDeps: PlanDeps = {
    threads: { projects: async () => [{ id: "p1", title: "t3-manager", workspaceRoot: "/w/t3-manager" }], create: created as never, send: vi.fn(async () => ({})) },
    repoInfo: async () => ({ "/w/t3-manager": { remote: "https://git.example.com/o/t3-manager.git", defaultRef: "origin/master", head: "master" } }),
    envOwners: () => U.directory.owners(),
    userName: () => undefined,
    defaultGiteaServer: () => undefined,
  };
  const B = await import("../server/boards");
  await B.createBoardStore(deps).create({ key: "T3M", title: "T3 Manager" }, admin.id);
  const E = await import("../server/boards-env");
  const UI = await import("../server/boards-ui");
  app = E.createEnvBoardsApi(
    { board: deps, directory: U.directory, envKeys: () => [{ env: "alice-env", key: "key-a" }, { env: "orphan-env", key: "key-o" }] },
    [UI.uiRoutes(planDeps)],
  ) as unknown as Hono;
});

async function req<T = unknown>(method: string, url: string, body?: unknown, key = "key-a"): Promise<{ status: number; body: T }> {
  const r = await app.request(url, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as T };
}

describe("T3 Code's board view", () => {
  it("reads and edits boards as the environment's owner", async () => {
    expect((await req<{ key: string }[]>("GET", "/ui/boards")).body.map((b) => b.key)).toEqual(["T3M"]);
    const item = (await req<BoardItem>("POST", "/ui/boards/T3M/items", { title: "From T3 Code" })).body;
    const b = (await req<BoardDetail>("GET", "/ui/boards/T3M")).body;
    await req("PATCH", `/ui/items/${item.id}`, { statusId: b.statuses[1].id });
    await req("POST", `/ui/items/${item.id}/comments`, { body: "hi" });
    const d = (await req<BoardItemDetail>("GET", `/ui/items/${item.id}`)).body;
    expect(d.statusId).toBe(b.statuses[1].id);
    expect(d.activity.map((a) => [a.kind, a.actor.name])).toEqual([["created", "Alice"], ["status_change", "Alice"], ["comment", "Alice"]]);
    expect((await req("GET", "/ui/boards", undefined, "key-o")).status).toBe(409);
  });

  it("creates a card from a thread and shows it on that thread", async () => {
    const item = (await req<BoardItem>("POST", "/ui/boards/T3M/items", { title: "Fix the thing", threadId: "thread-1", threadTitle: "Fix the thing" })).body;
    expect(item.links).toEqual([expect.objectContaining({ kind: "thread", primary: true, threadId: "thread-1", env: "alice-env" })]);
    const cards = (await req<{ cards: Record<string, ThreadCard> }>("GET", "/ui/threads")).body.cards;
    expect(cards["thread-1"]).toMatchObject({ ref: "T3M-1", status: "Todo", category: "todo", primary: true });
    // One thread per card, one card per thread.
    const other = (await req<BoardItem>("POST", "/ui/boards/T3M/items", { title: "Other" })).body;
    expect((await req<{ error: string }>("POST", `/ui/items/${other.id}/thread`, { threadId: "thread-1" })).body.error).toContain("already linked to T3M-1");
    expect((await req("POST", `/ui/items/${item.id}/thread`, { threadId: "thread-2" })).status).toBe(409);
    expect((await req("POST", `/ui/items/${other.id}/thread`, { threadId: "thread-2", title: "Two" })).status).toBe(200);
    // Creating a card for a thread that's already on one makes no card.
    const before = (await req<BoardDetail>("GET", "/ui/boards/T3M")).body.items.length;
    const dup = await req<{ error: string }>("POST", "/ui/boards/T3M/items", { title: "Again", threadId: "thread-1" });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toContain("already linked to T3M-1");
    expect((await req<BoardDetail>("GET", "/ui/boards/T3M")).body.items).toHaveLength(before);
  });

  it("tells T3 Code which environment it's looking from", async () => {
    const item = (await req<BoardItem>("POST", "/ui/boards/T3M/items", { title: "Here", threadId: "thread-h" })).body;
    const d = (await req<BoardItemDetail & { viewerEnv: string }>("GET", `/ui/items/${item.id}`)).body;
    expect(d.viewerEnv).toBe("alice-env");
    expect(d.links[0].env).toBe("alice-env");
  });

  it("drops a plan that belongs to the card's previous thread when a new thread is linked", async () => {
    const item = (await req<BoardItem>("POST", "/ui/boards/T3M/items", { title: "Replan" })).body;
    await req("POST", `/ui/items/${item.id}/plan`, { projectId: "p1" });
    await db.query("UPDATE board_item_links SET state = 'archived' WHERE item_id = $1", [item.id]);
    const linked = await req<BoardItem>("POST", `/ui/items/${item.id}/thread`, { threadId: "thread-3" });
    expect(linked.status).toBe(200);
    expect(linked.body.plan).toMatchObject({ state: "none", version: 0 });
  });

  it("plans a card in this environment", async () => {
    const item = (await req<BoardItem>("POST", "/ui/boards/T3M/items", { title: "Plan me" })).body;
    const projects = await req<{ projects: { id: string }[] }>("GET", `/ui/items/${item.id}/projects`);
    expect(projects.body.projects.map((p) => p.id)).toEqual(["p1"]);
    const r = await req<BoardItem>("POST", `/ui/items/${item.id}/plan`, { projectId: "p1" });
    expect(r.status).toBe(200);
    expect(r.body.plan.state).toBe("planning");
    expect(created).toHaveBeenCalledWith("alice-env", expect.objectContaining({ interactionMode: "plan" }));
  });
});
