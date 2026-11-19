/**
 * Boards inside T3 Code.
 *
 * - Reading (`/api/env/boards/view/*`): T3 Code's server, with the environment's
 *   proxy key. Agents in the environment can read that key, so these routes only
 *   read, and show nothing the agent board tools don't.
 * - Changing (`/api/desktop/v1/boards/*`): the T3 Manager desktop app, with the
 *   person's own desktop sign-in, which never enters an environment. Changes are
 *   theirs, with the same rules as the dashboard's Boards page.
 *
 * Nothing that authenticates with an environment's key acts as its owner.
 */
import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import { assertEnvAccess } from "./auth.js";
import { defaultPlanDeps, feedbackSchema, planActions, startSchema, type PlanDeps, type PlanUser } from "./boardplan.js";
import { parseBody, readJson, type EnvBoardRoutes } from "./boards-env.js";
import { createBoardStore, defaultBoardDeps, itemCreateSchema, itemPatchSchema, commentSchema, type BoardDeps, type BoardStore } from "./boards.js";
import type { Queryable } from "./db.js";
import type { DesktopAuthEnv } from "./desktopauth.js";
import { HttpError } from "./httperror.js";
import { itemRef } from "./shared/boards.js";

const envName = z.string().min(1).max(100);
const createSchema = itemCreateSchema.extend({ env: envName.optional(), threadId: z.string().min(1).max(200).optional(), threadTitle: z.string().max(300).optional() });
const linkThreadSchema = z.object({ env: envName, threadId: z.string().min(1).max(200), title: z.string().max(300).optional() });

/** What a thread row or header shows about its card. */
export interface ThreadCard {
  itemId: string;
  ref: string;
  title: string;
  boardKey: string;
  status: string;
  category: string;
  color: string;
  planState: string;
  primary: boolean;
}

/** The card a thread in `env` is already linked to, if any. */
async function linkedCard(q: Queryable, env: string, threadId: string): Promise<{ item_id: string; ref: string } | undefined> {
  const [other] = await q.query<{ item_id: string; ref: string }>(
    `SELECT l.item_id, b.key || '-' || i.number AS ref FROM board_item_links l JOIN board_items i ON i.id = l.item_id JOIN boards b ON b.id = i.board_id
     WHERE l.kind = 'thread' AND l.env = $1 AND l.thread_id = $2`,
    [env, threadId],
  );
  return other;
}

/** Plan states that belong to the card's previous thread, which a newly linked thread never saw. */
const THREAD_PLAN_STATES = new Set(["planning", "ready", "revising"]);

/** Links a thread in `env` to a card as its one thread. */
export async function linkThread(store: BoardStore, env: string, userId: string, itemId: string, threadId: string, title: string): Promise<void> {
  await store.withItem(itemId, { kind: "user", userId }, async (q, row) => {
    const other = await linkedCard(q, env, threadId);
    if (other && other.item_id !== row.id) throw new HttpError(409, `This thread is already linked to ${other.ref}`);
    if (other) return null;
    const [active] = await q.query<{ id: string }>(
      "SELECT id FROM board_item_links WHERE item_id = $1 AND is_primary AND state NOT IN ('settled', 'archived', 'deleted')",
      [row.id],
    );
    if (active) throw new HttpError(409, `${itemRef((await q.query<{ key: string }>("SELECT key FROM boards WHERE id = $1", [row.board_id]))[0].key, row.number)} already has a thread. One card has one thread.`);
    const now = Date.now();
    await q.query("UPDATE board_item_links SET is_primary = false WHERE item_id = $1 AND is_primary", [row.id]);
    await q.query(
      "INSERT INTO board_item_links (id, item_id, kind, is_primary, env, thread_id, title, state, mode, created_at, updated_at) VALUES ($1,$2,'thread',true,$3,$4,$5,'idle','default',$6,$6)",
      [randomUUID(), row.id, env, threadId, title, now],
    );
    // A plan in progress or waiting for Implement lives in the old thread; this one starts without it.
    const set = THREAD_PLAN_STATES.has(row.plan_state) ? { plan_state: "none", plan_md: null, plan_version: 0, plan_source_id: null, plan_body_hash: null } : {};
    return { set, activity: [{ kind: "link", data: { action: "added", kind: "thread", title, threadId } }] };
  });
}

/** Read-only routes for T3 Code's server (proxy key). `env` tells T3 Code which environment it is. */
export const viewRoutes: EnvBoardRoutes = (api, { store, deps }) => {
  const env = (c: { get(key: "env"): string }) => c.get("env");
  api.get("/view/boards", async (c) => c.json(await store.list()));
  api.get("/view/boards/:key", async (c) => c.json(await store.get(c.req.param("key"))));
  api.get("/view/items/:id", async (c) => c.json({ ...(await store.getItem(c.req.param("id"))), viewerEnv: env(c) }));
  /** Every thread here that's linked to a card, for header chips and sidebar badges. */
  api.get("/view/threads", async (c) => {
    const rows = await deps.board.db().query<{ thread_id: string; item_id: string; number: number; title: string; key: string; status: string; category: string; color: string; plan_state: string; is_primary: boolean }>(
      `SELECT l.thread_id, l.item_id, l.is_primary, i.number, i.title, i.plan_state, b.key, s.name AS status, s.category, s.color
       FROM board_item_links l JOIN board_items i ON i.id = l.item_id JOIN boards b ON b.id = i.board_id JOIN board_statuses s ON s.id = i.status_id
       WHERE l.kind = 'thread' AND l.env = $1 AND l.state <> 'deleted'`,
      [env(c)],
    );
    const cards: Record<string, ThreadCard> = {};
    for (const r of rows)
      cards[r.thread_id] = { itemId: r.item_id, ref: itemRef(r.key, r.number), title: r.title, boardKey: r.key, status: r.status, category: r.category, color: r.color, planState: r.plan_state, primary: r.is_primary };
    return c.json({ env: env(c), cards });
  });
};

/**
 * Changes from T3 Code, as the person signed in to the desktop app (mounted into
 * /api/desktop/v1, so only a desktop grant reaches them). Environment-bound
 * actions (a thread, Plan, Run) check the person may use that environment.
 */
export function desktopBoardRoutes(boardDeps: BoardDeps = defaultBoardDeps, planDeps: PlanDeps = defaultPlanDeps) {
  return (api: Hono<DesktopAuthEnv>) => {
    const store = createBoardStore(boardDeps);
    const actions = planActions(planDeps, store);
    const person = (c: { get(key: "desktop"): DesktopAuthEnv["Variables"]["desktop"] }): PlanUser => {
      const u = c.get("desktop").user;
      return { id: u.id, role: u.role };
    };
    const actor = (user: PlanUser) => ({ kind: "user" as const, userId: user.id });

    api.patch("/boards/items/:id", async (c) => {
      const user = person(c);
      return c.json(await store.updateItem(c.req.param("id"), parseBody(itemPatchSchema, await readJson(c, 128 * 1024)), actor(user)));
    });
    api.post("/boards/items/:id/comments", async (c) => {
      const user = person(c);
      return c.json(await store.comment(c.req.param("id"), parseBody(commentSchema, await readJson(c, 64 * 1024)).body, actor(user)));
    });
    /** New card; with `env` and `threadId` it's "Create card from thread", and the thread becomes its one thread. */
    api.post("/boards/:key/items", async (c) => {
      const user = person(c);
      const { env, threadId, threadTitle, ...card } = parseBody(createSchema, await readJson(c, 128 * 1024));
      if (threadId) {
        if (!env) throw new HttpError(400, "env: say which environment the thread is in");
        assertEnvAccess(user, env);
        const other = await linkedCard(boardDeps.db(), env, threadId);
        if (other) throw new HttpError(409, `This thread is already linked to ${other.ref}`);
      }
      const item = await store.createItem(c.req.param("key"), card, actor(user));
      if (threadId && env)
        await linkThread(store, env, user.id, item.id, threadId, threadTitle ?? card.title).catch(async (error: unknown) => {
          // Don't leave a card behind for a thread that couldn't be linked.
          await store.deleteItem(item.id, user).catch(() => undefined);
          throw error;
        });
      return c.json(await store.itemById(boardDeps.db(), item.id), 201);
    });
    api.post("/boards/items/:id/thread", async (c) => {
      const user = person(c);
      const input = parseBody(linkThreadSchema, await readJson(c));
      assertEnvAccess(user, input.env);
      await linkThread(store, input.env, user.id, c.req.param("id"), input.threadId, input.title ?? "Thread");
      return c.json(await store.itemById(boardDeps.db(), c.req.param("id")));
    });
    api.get("/boards/items/:id/projects", async (c) => c.json(await actions.projects(person(c), c.req.query("env") ?? "", c.req.param("id"))));
    api.post("/boards/items/:id/plan", async (c) => c.json(await actions.start("plan", person(c), c.req.param("id"), parseBody(startSchema, await readJson(c)))));
    api.post("/boards/items/:id/run", async (c) => c.json(await actions.start("run", person(c), c.req.param("id"), parseBody(startSchema, await readJson(c)))));
    api.post("/boards/items/:id/plan/feedback", async (c) => c.json(await actions.feedback(person(c), c.req.param("id"), parseBody(feedbackSchema, await readJson(c)).text)));
    api.post("/boards/items/:id/implement", async (c) => c.json(await actions.implement(person(c), c.req.param("id"))));
  };
}
