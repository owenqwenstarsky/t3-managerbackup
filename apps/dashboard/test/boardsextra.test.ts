/**
 * Card dependencies, archiving and thread transcripts (boards-extra.ts),
 * against a real board store on PGlite.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BoardDeps } from "../server/boards";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import type { ApiThreadPage } from "../server/shared/types";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boardsextra-"));

let db: Db;
let U: typeof import("../server/users");
let B: typeof import("../server/boards");
let X: typeof import("../server/boards-extra");
let store: import("../server/boards").BoardStore;
let app: Hono;
let alice: import("../server/users").UserRow;
let now = 1_000_000_000;
let pages: Record<string, ApiThreadPage | Error> = {};

const page = (texts: string[], over: Partial<ApiThreadPage["thread"]> = {}): ApiThreadPage =>
  ({
    thread: { id: "t", title: "Card thread", status: "idle", settled: false, ...over },
    runs: [],
    items: texts.map((t, i) => ({ position: i, id: `i${i}`, runId: null, type: i % 2 ? "assistant_message" : "user_message", status: "completed", title: null, text: t, textTruncated: false, updatedAt: "2026-11-21T00:00:00Z" })),
    nextPosition: null,
    hasMore: false,
  }) as unknown as ApiThreadPage;

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  B = await import("../server/boards");
  X = await import("../server/boards-extra");
}, 60_000);
afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM users;");
  const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  pages = {};
  const deps: BoardDeps = { db: () => db, directory: U.directory, streams: new BoardStreams(), giteaServers: () => [], now: () => now };
  store = B.createBoardStore(deps);
  await store.create({ key: "T3M", title: "T3 Manager" }, admin.id);
  const extra = X.boardExtraRoutes({
    db: () => db,
    now: () => now,
    threads: {
      read: async (env, id) => {
        const p = pages[`${env}/${id}`];
        if (!p) throw Object.assign(new Error(`Thread ${id} not found`), { status: 404 });
        if (p instanceof Error) throw p;
        return p;
      },
    },
  });
  const api = new Hono();
  api.use("*", async (c, next) => {
    c.set("user" as never, { id: alice.id, role: "user" } as never);
    await next();
  });
  extra(api as never, store);
  // As the dashboard does: HttpError becomes its status and message.
  const onError = (e: Error, c: import("hono").Context) => c.json({ error: e.message }, ((e as { status?: number }).status ?? 500) as 400);
  api.onError(onError);
  app = new Hono().route("/boards", api);
  app.onError(onError);
});

const card = async (title: string) => store.createItem("T3M", { title }, { kind: "user", userId: alice.id });
const post = (p: string, body: unknown = {}) => app.request(`/boards${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("dependencies", () => {
  it("adds and removes blockers, refuses cycles and self, and shows open blockers on the board", async () => {
    const a = await card("Schema");
    const b = await card("API");
    const c = await card("UI");
    expect((await post(`/items/${b.id}/deps`, { blockedBy: a.ref })).status).toBe(200);
    expect((await post(`/items/${c.id}/deps`, { blockedBy: b.ref.toLowerCase() })).status).toBe(200);
    // c → b → a: a waiting for c would make a cycle.
    const cyc = await post(`/items/${a.id}/deps`, { blockedBy: c.ref });
    expect(cyc.status).toBe(400);
    expect(await cyc.json()).toMatchObject({ error: expect.stringMatching(/already waits for this card/) });
    expect((await post(`/items/${a.id}/deps`, { blockedBy: a.ref })).status).toBe(400);
    expect((await post(`/items/${a.id}/deps`, { blockedBy: "T3M-99" })).status).toBe(404);

    const detail = await store.getItem(b.id);
    expect(detail.deps.blockedBy.map((d) => d.ref)).toEqual([a.ref]);
    expect(detail.deps.blocks.map((d) => d.ref)).toEqual([c.ref]);
    expect(detail.activity.some((x) => x.kind === "dependency")).toBe(true);
    const board = await store.get("T3M");
    expect(board.items.find((i) => i.id === b.id)?.blockedBy).toEqual([a.ref]);
    expect(board.items.find((i) => i.id === a.id)?.blockedBy).toBeUndefined();

    await expect(X.assertUnblocked(db, b.id, false)).rejects.toThrow(/blocked by T3M-1/);
    await X.assertUnblocked(db, b.id, true);

    const del = await app.request(`/boards/items/${b.id}/deps/${a.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    await X.assertUnblocked(db, b.id, false);
  });

  it("tells waiting cards when a blocker is done", async () => {
    const a = await card("Schema");
    const b = await card("API");
    const z = await card("Other");
    await post(`/items/${b.id}/deps`, { blockedBy: a.ref });
    await post(`/items/${b.id}/deps`, { blockedBy: z.ref });
    const board = await store.get("T3M");
    const done = board.statuses.find((s) => s.category === "done")!;
    await store.updateItem(a.id, { statusId: done.id }, { kind: "user", userId: alice.id });
    await X.notifyUnblocked(store, db, { id: a.id, ref: a.ref });
    const comments = (await store.getItem(b.id)).activity.filter((x) => x.kind === "comment").map((x) => String(x.data.body));
    expect(comments).toEqual([`${a.ref} is done. This card still waits for ${z.ref}.`]);
    expect((await store.get("T3M")).items.find((i) => i.id === b.id)?.blockedBy).toEqual([z.ref]);
  });
});

describe("archiving", () => {
  it("archives and restores by hand, and lists archived cards", async () => {
    const a = await card("Old thing");
    expect((await post(`/items/${a.id}/archive`)).status).toBe(200);
    expect((await store.get("T3M")).items.map((i) => i.id)).not.toContain(a.id);
    expect((await store.getItem(a.id)).archivedAt).toBeTruthy();
    const list = await (await app.request("/boards/T3M/archived?q=old")).json();
    expect(list).toMatchObject({ items: [{ ref: a.ref, title: "Old thing" }] });
    await post(`/items/${a.id}/unarchive`);
    expect((await store.get("T3M")).items.map((i) => i.id)).toContain(a.id);
  });

  it("archives done cards after the board's days, only for admins to set", async () => {
    const a = await card("Shipped");
    const b = await card("Still open");
    const done = (await store.get("T3M")).statuses.find((s) => s.category === "done")!;
    await store.updateItem(a.id, { statusId: done.id }, { kind: "user", userId: alice.id });
    const put = await app.request("/boards/T3M/archive-policy", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ days: 7 }) });
    expect(put.status).toBe(403);
    await db.query("UPDATE boards SET archive_after_days = 7 WHERE key = 'T3M'");
    expect(await X.archiveSweep({ db: () => db, now: () => now, threads: { read: async () => page([]) } }, store)).toBe(0);
    now += 8 * 86_400_000;
    expect(await X.archiveSweep({ db: () => db, now: () => now, threads: { read: async () => page([]) } }, store)).toBe(1);
    const ids = (await store.get("T3M")).items.map((i) => i.id);
    expect(ids).toEqual([b.id]);
    expect((await store.get("T3M")).archiveAfterDays).toBe(7);
  });
});

describe("transcripts", () => {
  it("masks secrets", () => {
    const out = X.redact(
      "token t3mk_abcdefghijklmnop1234 and ghp_ABCDEFGHIJKLMNOPQRSTUV and password=hunter2hunter2 and Bearer abcdefghijklmnopqrstuvwx and AKIAABCDEFGHIJKLMNOP plain text",
    );
    expect(out).not.toMatch(/t3mk_abc|ghp_ABC|hunter2|abcdefghijklmnopqrstuvwx|AKIAABC/);
    expect(out).toContain("plain text");
    expect(out).toContain("password=[masked]");
  });

  it("reads a card thread live, and from its snapshot once the environment can't", async () => {
    const a = await card("Feature");
    await store.attachThread(a.id, "bob", "t-1", "Feature", { kind: "user", userId: alice.id });
    const link = (await store.getItem(a.id)).links.find((l) => l.kind === "thread")!;
    pages["bob/t-1"] = page(["Do it", "Done, the key is t3mk_abcdefghijklmnop1234"]);
    const live = await (await app.request(`/boards/items/${a.id}/links/${link.id}/transcript`)).json();
    expect(live).toMatchObject({ live: true, title: "Card thread", entries: [{ text: "Do it" }, { text: "Done, the key is [masked]" }] });

    await db.query("UPDATE board_item_links SET state = 'settled' WHERE id = $1", [link.id]);
    expect(await X.snapshotSettled({ db: () => db, now: () => now, threads: { read: async (env, id) => pages[`${env}/${id}`] as ApiThreadPage } })).toBe(1);
    expect(await X.snapshotSettled({ db: () => db, now: () => now, threads: { read: async (env, id) => pages[`${env}/${id}`] as ApiThreadPage } })).toBe(0);
    delete pages["bob/t-1"];
    const kept = await (await app.request(`/boards/items/${a.id}/links/${link.id}/transcript`)).json();
    expect(kept).toMatchObject({ live: false, entries: [{ text: "Do it" }, { text: "Done, the key is [masked]" }] });
    expect(kept.takenAt).toBeTruthy();
    expect((await app.request(`/boards/items/${a.id}/links/nope/transcript`)).status).toBe(404);
  });
});
