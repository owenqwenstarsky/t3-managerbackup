/**
 * Refine a card's description (boards-refine.ts) against a real board store on
 * PGlite, through the cookie API's and the desktop app's board routes.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BoardDeps } from "../server/boards";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import type { DesktopApiDeps } from "../server/desktopauth";
import { BOARD_LIMITS } from "../server/shared/boards";
import type { SmallModel, SmallRequest } from "../server/smallmodel";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boards-refine-"));

let db: Db;
let U: typeof import("../server/users");
let store: import("../server/boards").BoardStore;
let deps: BoardDeps;
let app: Hono;
let desktopApp: Hono;
let alice: import("../server/users").UserRow;
let aliceToken: string;
let calls: SmallRequest[];
let answer: string | Error;

const small: SmallModel = {
  enabled: () => true,
  complete: async (req) => {
    calls.push(req);
    if (answer instanceof Error) throw answer;
    return { text: answer, model: "claude-haiku-5-5" };
  },
};

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
}, 60_000);
afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM desktop_grants; DELETE FROM users;");
  const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  calls = [];
  answer = "## Goal\n\nFix the thing.";
  deps = { db: () => db, directory: U.directory, streams: new BoardStreams(), giteaServers: () => [], now: () => Date.now(), smallModel: () => "claude-haiku-5-5" };
  const B = await import("../server/boards");
  const R = await import("../server/boards-refine");
  store = B.createBoardStore(deps);
  await store.create({ key: "T3M", title: "T3 Manager" }, admin.id);

  // The cookie API, signed in as Alice (not an admin).
  const api = new Hono();
  api.use("*", async (c, next) => {
    c.set("user" as never, { id: alice.id, role: "user" } as never);
    await next();
  });
  R.refineRoutes(() => small)(api as never, store);
  const onError = (e: Error, c: import("hono").Context) => c.json({ error: e.message }, ((e as { status?: number }).status ?? 500) as 400);
  api.onError(onError);
  app = new Hono().route("/boards", api);
  app.onError(onError);

  // The desktop app, with Alice's own sign-in.
  const token = `t3md_${randomBytes(32).toString("base64url")}`;
  const now = Date.now();
  await db.query(
    "INSERT INTO desktop_grants (id, user_id, token_hash, device_name, platform, app_version, created_at, last_used_at, expires_at) VALUES ($1,$2,$3,'laptop','linux','1',$4,$4,$5)",
    [randomUUID(), alice.id, U.hashToken(token), now, now + 3600_000],
  );
  aliceToken = token;
  const UI = await import("../server/boards-ui");
  const DA = await import("../server/desktopauth");
  const desktopDeps = { listEnvs: async () => [], sessions: async () => [], revokeSession: async () => {}, pair: async () => { throw new Error("unused"); }, start: async () => {} } as unknown as DesktopApiDeps;
  desktopApp = new Hono();
  desktopApp.onError(onError);
  desktopApp.route("/api/desktop/v1", DA.createDesktopApi(desktopDeps, [UI.desktopBoardRoutes(deps, undefined, [R.refineRoutes(() => small)])]));
});

const card = (title: string, body: string) => store.createItem("T3M", { title, body }, { kind: "user", userId: alice.id });

async function refine(id: string, body?: unknown) {
  const r = await app.request(`/boards/items/${id}/refine`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, body: (await r.json()) as { body?: string; model?: string; error?: string } };
}

describe("refine a card's description", () => {
  it("answers with the refined text and leaves the card alone", async () => {
    const item = await card("Fix it", "the thing is broke, fix pls");
    const before = await store.getItem(item.id);
    const r = await refine(item.id);
    expect(r).toEqual({ status: 200, body: { body: "## Goal\n\nFix the thing.", model: "claude-haiku-5-5" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.userId).toBe(alice.id);
    expect(calls[0]!.user).toContain(`Card ${item.ref}: Fix it`);
    expect(calls[0]!.user).toContain("the thing is broke, fix pls");
    expect(calls[0]!.system).toMatch(/Don't add requirements/);
    const after = await store.getItem(item.id);
    expect(after.body).toBe(before.body);
    expect(after.contentVersion).toBe(before.contentVersion);
    expect(after.activity).toHaveLength(before.activity.length);
  });

  it("refines a draft being edited instead of the saved text", async () => {
    const item = await card("Fix it", "saved text");
    await refine(item.id, { body: "draft text" });
    expect(calls[0]!.user).toContain("draft text");
    expect(calls[0]!.user).not.toContain("saved text");
  });

  it("strips a wrapping fence and keeps within the card limit", async () => {
    const item = await card("Fix it", "text");
    answer = "```markdown\nClean text\n```";
    expect((await refine(item.id)).body.body).toBe("Clean text");
    answer = "x".repeat(BOARD_LIMITS.body + 50);
    expect((await refine(item.id)).body.body).toHaveLength(BOARD_LIMITS.body);
  });

  it("refuses an empty description, a missing card and an oversized draft", async () => {
    const item = await card("Empty", "");
    expect((await refine(item.id)).status).toBe(400);
    expect((await refine(randomUUID())).status).toBe(404);
    expect((await refine("not-a-card")).status).toBe(404);
    expect((await refine(item.id, { body: "x".repeat(BOARD_LIMITS.body + 1) })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("passes on the small model's errors (off, over a limit)", async () => {
    const item = await card("Fix it", "text");
    answer = Object.assign(new Error("No small model is set up."), { status: 503 });
    expect(await refine(item.id)).toEqual({ status: 503, body: { error: "No small model is set up." } });
    answer = Object.assign(new Error("Weekly limit reached"), { status: 429 });
    expect((await refine(item.id)).status).toBe(429);
  });

  it("works from the desktop app with the person's own sign-in", async () => {
    const item = await card("Fix it", "desktop text");
    const r = await desktopApp.request(`/api/desktop/v1/boards/items/${item.id}/refine`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { body: string }).body).toBe("## Goal\n\nFix the thing.");
    expect(calls[0]!.userId).toBe(alice.id);
    const anon = await desktopApp.request(`/api/desktop/v1/boards/items/${item.id}/refine`, { method: "POST", body: "{}" });
    expect(anon.status).toBe(401);
  });

  it("tells the UI whether Refine is available", async () => {
    expect((await store.get("T3M")).refine).toBe(true);
    const off = (await import("../server/boards")).createBoardStore({ ...deps, smallModel: () => "" });
    expect((await off.get("T3M")).refine).toBe(false);
  });
});
