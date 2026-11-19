/**
 * The board view inside T3 Code (/api/env/boards/ui/*). T3 Code forwards its
 * `t3m.boards.call` RPC here with the environment's proxy key; everything is
 * done as the environment's owner, with the same rules as the dashboard's
 * Boards page (planActions for Plan / Implement / Request changes).
 */
import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { defaultPlanDeps, feedbackSchema, planActions, startSchema, type PlanDeps, type PlanUser } from "./boardplan.js";
import { parseBody, readJson, type EnvBoardRoutes } from "./boards-env.js";
import { itemCreateSchema, itemPatchSchema, commentSchema, type BoardStore } from "./boards.js";
import type { Queryable } from "./db.js";
import { HttpError } from "./httperror.js";
import { itemRef } from "./shared/boards.js";

const createSchema = itemCreateSchema.extend({ threadId: z.string().min(1).max(200).optional(), threadTitle: z.string().max(300).optional() });
const linkThreadSchema = z.object({ threadId: z.string().min(1).max(200), title: z.string().max(300).optional() });
const startFromT3 = startSchema.omit({ env: true });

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

export function uiRoutes(planDeps: PlanDeps = defaultPlanDeps): EnvBoardRoutes {
  return (api, { store, deps }) => {
    const actions = planActions(planDeps, store);
    /** The environment's owner: the person using T3 Code here. */
    const owner = (c: Context): PlanUser => {
      const id = c.get("ownerId") as string | null;
      if (!id) throw new HttpError(409, "This environment has no owner in T3 Manager, so it can't use boards");
      return { id, role: "user" };
    };
    const env = (c: Context) => c.get("env") as string;

    api.get("/ui/boards", async (c) => {
      owner(c);
      return c.json(await store.list());
    });
    api.get("/ui/boards/:key", async (c) => {
      owner(c);
      return c.json(await store.get(c.req.param("key")));
    });
    /** `viewerEnv` lets T3 Code tell whether the card's thread is in this environment. */
    api.get("/ui/items/:id", async (c) => {
      owner(c);
      return c.json({ ...(await store.getItem(c.req.param("id"))), viewerEnv: env(c) });
    });
    api.patch("/ui/items/:id", async (c) => {
      const user = owner(c);
      return c.json(await store.updateItem(c.req.param("id"), parseBody(itemPatchSchema, await readJson(c, 128 * 1024)), { kind: "user", userId: user.id }));
    });
    api.post("/ui/items/:id/comments", async (c) => {
      const user = owner(c);
      return c.json(await store.comment(c.req.param("id"), parseBody(commentSchema, await readJson(c, 64 * 1024)).body, { kind: "user", userId: user.id }));
    });
    /** New card; with `threadId` it's "Create card from thread" and the thread becomes its one thread. */
    api.post("/ui/boards/:key/items", async (c) => {
      const user = owner(c);
      const input = parseBody(createSchema, await readJson(c, 128 * 1024));
      const { threadId, threadTitle, ...card } = input;
      if (threadId) {
        const other = await linkedCard(deps.board.db(), env(c), threadId);
        if (other) throw new HttpError(409, `This thread is already linked to ${other.ref}`);
      }
      const item = await store.createItem(c.req.param("key"), card, { kind: "user", userId: user.id });
      if (threadId)
        await linkThread(store, env(c), user.id, item.id, threadId, threadTitle ?? card.title).catch(async (error: unknown) => {
          // Don't leave a card behind for a thread that couldn't be linked.
          await store.deleteItem(item.id, user).catch(() => undefined);
          throw error;
        });
      return c.json(await store.itemById(deps.board.db(), item.id), 201);
    });
    api.post("/ui/items/:id/thread", async (c) => {
      const user = owner(c);
      const input = parseBody(linkThreadSchema, await readJson(c));
      await linkThread(store, env(c), user.id, c.req.param("id"), input.threadId, input.title ?? "Thread");
      return c.json(await store.itemById(deps.board.db(), c.req.param("id")));
    });
    /** Every thread here that's linked to a card, for header chips and sidebar badges. */
    api.get("/ui/threads", async (c) => {
      owner(c);
      const rows = await deps.board.db().query<{ thread_id: string; item_id: string; number: number; title: string; key: string; status: string; category: string; color: string; plan_state: string; is_primary: boolean }>(
        `SELECT l.thread_id, l.item_id, l.is_primary, i.number, i.title, i.plan_state, b.key, s.name AS status, s.category, s.color
         FROM board_item_links l JOIN board_items i ON i.id = l.item_id JOIN boards b ON b.id = i.board_id JOIN board_statuses s ON s.id = i.status_id
         WHERE l.kind = 'thread' AND l.env = $1 AND l.state <> 'deleted'`,
        [env(c)],
      );
      const cards: Record<string, ThreadCard> = {};
      for (const r of rows)
        cards[r.thread_id] = { itemId: r.item_id, ref: itemRef(r.key, r.number), title: r.title, boardKey: r.key, status: r.status, category: r.category, color: r.color, planState: r.plan_state, primary: r.is_primary };
      return c.json({ cards });
    });
    api.get("/ui/items/:id/projects", async (c) => c.json(await actions.projects(owner(c), env(c), c.req.param("id"))));
    api.post("/ui/items/:id/plan", async (c) => c.json(await actions.start("plan", owner(c), c.req.param("id"), { ...parseBody(startFromT3, await readJson(c)), env: env(c) })));
    api.post("/ui/items/:id/run", async (c) => c.json(await actions.start("run", owner(c), c.req.param("id"), { ...parseBody(startFromT3, await readJson(c)), env: env(c) })));
    api.post("/ui/items/:id/plan/feedback", async (c) => c.json(await actions.feedback(owner(c), c.req.param("id"), parseBody(feedbackSchema, await readJson(c)).text)));
    api.post("/ui/items/:id/implement", async (c) => c.json(await actions.implement(owner(c), c.req.param("id"))));
  };
}
