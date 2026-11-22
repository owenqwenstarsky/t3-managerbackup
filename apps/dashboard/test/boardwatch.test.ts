import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BoardDeps } from "../server/boards";
import { BoardStreams } from "../server/boardstream";
import type { BoardWatcher, WatchNotification } from "../server/boardwatch";
import type { Db } from "../server/db";
import { HttpError } from "../server/httperror";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boardwatch-"));
let db: Db;
let U: typeof import("../server/users");
let B: typeof import("../server/boards");
let W: typeof import("../server/boardwatch");
let store: import("../server/boards").BoardStore;
let watcher: BoardWatcher;
let alice: import("../server/users").UserRow;
let cardId: string;
let sent: { env: string; threadId: string; message: string; notification?: WatchNotification }[];
let failNext: Error[];

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  B = await import("../server/boards");
  W = await import("../server/boardwatch");
}, 60_000);
afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log;");
  const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  sent = [];
  failNext = [];
  watcher = W.createBoardWatcher({
    db: () => db,
    send: async (env, threadId, input) => {
      const e = failNext.shift();
      if (e) throw e;
      sent.push({ env, threadId, ...input });
    },
    userName: (id) => (id ? (U.directory.user(id)?.displayName ?? "Someone") : "Someone"),
    // Long enough that the test flushes by hand; the timer path has its own test.
    quietMs: 60_000,
    maxWaitMs: 120_000,
  });
  const deps: BoardDeps = {
    db: () => db,
    directory: U.directory,
    streams: new BoardStreams(),
    giteaServers: () => [],
    now: () => Date.now(),
    onItemChange: (item, actor, activity) => void watcher.changed(item, actor, activity),
    onThreadLinked: (env, threadId, info) => void watcher.linked(env, threadId, info),
  };
  store = B.createBoardStore(deps);
  await store.create({ key: "T3M", title: "T3 Manager" }, admin.id);
  cardId = (await store.createItem("T3M", { title: "Usage banner" }, { kind: "user", userId: alice.id })).id;
  await store.attachThread(cardId, "alice-env", "thread-1", "Banner thread", { kind: "user", userId: alice.id });
  await watcher.flush();
});

const agent = (threadId: string) => ({ kind: "agent" as const, userId: alice.id, env: "alice-env", threadId });

describe("card watches", () => {
  it("wake the card's thread once for a burst of changes by people", async () => {
    await store.comment(cardId, "Can it also show the reset time?", { kind: "user", userId: alice.id });
    const { contentVersion } = await store.itemById(db, cardId);
    await store.updateItem(cardId, { body: "Show it at 80%.", contentVersion }, { kind: "user", userId: alice.id });
    await watcher.idle();
    expect(sent).toEqual([]);
    await watcher.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ env: "alice-env", threadId: "thread-1", notification: { summary: "T3M-1: Alice commented, description changed", outcome: "updated" } });
    expect(sent[0].message).toContain('Update on board card T3M-1 "Usage banner", which T3 Code is watching for you:');
    expect(sent[0].message).toContain('- Alice commented: "Can it also show the reset time?"');
    expect(sent[0].message).toContain("- Alice changed the description.");
    expect(sent[0].message).toContain("board_item_unwatch");
  });

  it("tell watching threads when removing a status moves their card", async () => {
    const b = await store.get("T3M");
    const [todo, ...rest] = b.statuses;
    await store.setStatuses("T3M", { statuses: rest.map(({ id, name, color, category }) => ({ id, name, color, category })) }, alice.id);
    await watcher.flush();
    expect(sent.at(-1)?.message).toContain(`- Alice moved it to ${rest.find((s) => s.category === todo.category)?.name ?? rest[0].name}.`);
  });

  it("skip the thread's own writes, automation and unwatched threads", async () => {
    await store.comment(cardId, "Step 1 done", agent("thread-1"));
    await store.automate(cardId, { kind: "pr", state: "open" });
    await watcher.flush();
    expect(sent).toEqual([]);
    // Another agent's change does wake it.
    await store.comment(cardId, "FYI from the docs thread", agent("thread-2"));
    await watcher.flush();
    expect(sent[0].message).toContain("Alice's agent (another thread) commented");
    sent = [];
    await store.setWatching(cardId, "alice-env", "thread-1", false, { kind: "user", userId: alice.id });
    await store.comment(cardId, "Anyone?", { kind: "user", userId: alice.id });
    await watcher.flush();
    expect(sent).toEqual([]);
  });

  it("stop after ten wakes in a row that only came from agents", async () => {
    for (let i = 0; i < W.WATCH_AGENT_WAKE_LIMIT; i++) {
      await store.comment(cardId, `bot ${i}`, agent("thread-2"));
      await watcher.flush();
    }
    expect(sent).toHaveLength(W.WATCH_AGENT_WAKE_LIMIT);
    expect(sent.at(-1)!.message).toContain("T3 Code stopped watching T3M-1");
    expect((await store.itemById(db, cardId)).links.find((l) => l.kind === "thread")?.watching).toBe(false);
  });

  it("fall back to a plain message on images without notifications, and stop for a missing thread", async () => {
    failNext = [new Error("Invalid params: notification: unrecognized key")];
    await store.comment(cardId, "hello", { kind: "user", userId: alice.id });
    await watcher.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].notification).toBeUndefined();
    // An environment that's stopped (or a failed sign-in) keeps the watch; a gone thread ends it.
    failNext = [new HttpError(409, "archive-bot is not running")];
    await store.comment(cardId, "anyone?", { kind: "user", userId: alice.id });
    await watcher.flush();
    expect((await store.itemById(db, cardId)).links.find((l) => l.kind === "thread")?.watching).toBe(true);
    failNext = [new HttpError(404, "Thread thread-1 was not found")];
    await store.comment(cardId, "still there?", { kind: "user", userId: alice.id });
    await watcher.flush();
    expect((await store.itemById(db, cardId)).links.find((l) => l.kind === "thread")?.watching).toBe(false);
  });

  it("tell a thread when a person adds it to a card", async () => {
    const other = (await store.createItem("T3M", { title: "Docs" }, { kind: "user", userId: alice.id })).id;
    const { linked } = await store.attachThread(other, "alice-env", "thread-5", "Docs thread", { kind: "user", userId: alice.id });
    expect(linked).toBe(true);
    await store.notifyLinked(other, "alice-env", "thread-5", alice.id, true);
    await watcher.idle();
    expect(sent.at(-1)).toMatchObject({ threadId: "thread-5", notification: { summary: "Created T3M-2" } });
    expect(sent.at(-1)!.message).toContain('Alice created board card T3M-2 "Docs" (T3 Manager · Todo) for this thread.');
    expect(sent.at(-1)!.message).toContain("board_item_update");
  });

  it("name the review bot and ask the thread to pull its fixes", async () => {
    await db.query(
      "INSERT INTO board_item_links (id, item_id, kind, is_primary, watching, role, env, thread_id, state, created_at, updated_at) VALUES (gen_random_uuid(), $1, 'thread', false, false, 'reviewer', 'reviewer-env', 'review-1', 'running', 0, 0)",
      [cardId],
    );
    const bot = W.createBoardWatcher({
      db: () => db,
      send: async (env, threadId, input) => void sent.push({ env, threadId, ...input }),
      userName: () => "Alice",
      reviewBotName: () => "Auditor",
      quietMs: 60_000,
      maxWaitMs: 120_000,
    });
    const item = await store.itemById(db, cardId);
    await bot.changed(item, { kind: "agent", userId: alice.id, env: "reviewer-env", threadId: "review-1" }, [{ kind: "comment", data: { body: "Fixed: the null check (abc1234)" } }]);
    await bot.flush();
    const msg = sent.at(-1)!.message;
    expect(msg).toContain('- Auditor (review bot) commented: "Fixed: the null check (abc1234)"');
    expect(msg).toContain("run `git pull --rebase` before your next push");
    // Other agents' changes don't get the line.
    await bot.changed(item, agent("thread-9"), [{ kind: "comment", data: { body: "hello" } }]);
    await bot.flush();
    expect(sent.at(-1)!.message).toContain("Alice's agent (another thread) commented");
    expect(sent.at(-1)!.message).not.toContain("git pull --rebase");
  });

  it("tell a newly linked thread about the review bot when it covers the board", () => {
    const base = { who: "Alice", ref: "T3M-1", title: "Banner", board: "T3 Manager", status: "Todo", created: false };
    expect(W.linkedMessage(base)).not.toContain("audits it");
    expect(W.linkedMessage({ ...base, review: { name: "Auditor" } })).toContain("After you open the PR, Auditor audits it from another thread.");
  });

  it("send on its own after the quiet period", async () => {
    const quick = W.createBoardWatcher({ db: () => db, send: async (env, threadId, input) => void sent.push({ env, threadId, ...input }), userName: () => "Alice", quietMs: 20, maxWaitMs: 50 });
    const item = await store.itemById(db, cardId);
    await quick.changed(item, { kind: "user", userId: alice.id }, [{ kind: "status_change", data: { from: "Todo", to: "In review" } }]);
    await new Promise((r) => setTimeout(r, 80));
    await quick.idle();
    expect(sent.at(-1)?.message).toContain("- Alice moved it to In review.");
  });
});
