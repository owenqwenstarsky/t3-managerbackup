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
import { Hono } from "hono";
import { z } from "zod";
import { assertEnvAccess, type AuthEnv } from "./auth.js";
import { defaultPlanDeps, feedbackSchema, implementSchema, planActions, startSchema, startTargets, type PlanDeps, type PlanUser } from "./boardplan.js";
import { parseBody, readJson, type EnvBoardRoutes } from "./boards-env.js";
import {
  boardCreateSchema,
  boardPatchSchema,
  commentSchema,
  createBoardStore,
  defaultBoardDeps,
  fieldsSchema,
  itemCreateSchema,
  itemPatchSchema,
  linkSchema,
  statusesSchema,
  type BoardDeps,
  type BoardRoutes,
  type BoardStore,
} from "./boards.js";
import type { Queryable } from "./db.js";
import type { DesktopAuthEnv } from "./desktopauth.js";
import { HttpError } from "./httperror.js";
import { itemRef } from "./shared/boards.js";

const envName = z.string().min(1).max(100);
const createSchema = itemCreateSchema.extend({ env: envName.optional(), threadId: z.string().min(1).max(200).optional(), threadTitle: z.string().max(300).optional() });
const linkThreadSchema = z.object({ env: envName, threadId: z.string().min(1).max(200), title: z.string().max(300).optional() });
const threadRefSchema = z.object({ env: envName, threadId: z.string().min(1).max(200) });
const watchSchema = threadRefSchema.extend({ watching: z.boolean() });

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
  /** T3 Code wakes the thread when someone else changes the card. */
  watching: boolean;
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

/** Links a thread in `env` to a card as its one thread, watching it, and tells the thread. */
export async function linkThread(store: BoardStore, env: string, userId: string, itemId: string, threadId: string, title: string, created = false): Promise<void> {
  const { linked } = await store.attachThread(itemId, env, threadId, title, { kind: "user", userId });
  if (linked) await store.notifyLinked(itemId, env, threadId, userId, created);
}

/** Read-only routes for T3 Code's server (proxy key). `env` tells T3 Code which environment it is. */
export const viewRoutes: EnvBoardRoutes = (api, { store, deps }) => {
  const env = (c: { get(key: "env"): string }) => c.get("env");
  api.get("/view/boards", async (c) => c.json(await store.list()));
  api.get("/view/boards/:key", async (c) => c.json(await store.get(c.req.param("key"))));
  api.get("/view/items/:id", async (c) => c.json({ ...(await store.getItem(c.req.param("id"))), viewerEnv: env(c) }));
  /** Every thread here that's linked to a card, for header chips and sidebar badges. */
  api.get("/view/threads", async (c) => {
    const rows = await deps.board.db().query<{ thread_id: string; item_id: string; number: number; title: string; key: string; status: string; category: string; color: string; plan_state: string; is_primary: boolean; watching: boolean }>(
      `SELECT l.thread_id, l.item_id, l.is_primary, l.watching, i.number, i.title, i.plan_state, b.key, s.name AS status, s.category, s.color
       FROM board_item_links l JOIN board_items i ON i.id = l.item_id JOIN boards b ON b.id = i.board_id JOIN board_statuses s ON s.id = i.status_id
       WHERE l.kind = 'thread' AND l.env = $1 AND l.state <> 'deleted'`,
      [env(c)],
    );
    const cards: Record<string, ThreadCard> = {};
    for (const r of rows)
      cards[r.thread_id] = { itemId: r.item_id, ref: itemRef(r.key, r.number), title: r.title, boardKey: r.key, status: r.status, category: r.category, color: r.color, planState: r.plan_state, primary: r.is_primary, watching: r.watching };
    return c.json({ env: env(c), cards });
  });
};

/**
 * Changes from T3 Code, as the person signed in to the desktop app (mounted into
 * /api/desktop/v1, so only a desktop grant reaches them). Environment-bound
 * actions (a thread, Plan, Run) check the person may use that environment.
 */
export function desktopBoardRoutes(boardDeps: BoardDeps = defaultBoardDeps, planDeps: PlanDeps = defaultPlanDeps, extra: BoardRoutes[] = []) {
  return (api: Hono<DesktopAuthEnv>) => {
    const store = createBoardStore(boardDeps);
    // The cookie API's extra card routes (review bot, dependencies, archive, transcripts), for the
    // desktop sign-in: they read c.get("user"), so it's set from the desktop grant's person.
    if (extra.length) {
      const sub = new Hono<AuthEnv>();
      sub.use("*", async (c, next) => {
        const u = (c as unknown as { get(k: "desktop"): DesktopAuthEnv["Variables"]["desktop"] }).get("desktop").user;
        c.set("user", u as never);
        await next();
      });
      for (const r of extra) r(sub, store);
      api.route("/boards", sub as never);
    }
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
        await linkThread(store, env, user.id, item.id, threadId, threadTitle ?? card.title, true).catch(async (error: unknown) => {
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
    /** The thread chip's Watch / Stop watching. */
    api.post("/boards/items/:id/watch", async (c) => {
      const user = person(c);
      const input = parseBody(watchSchema, await readJson(c));
      assertEnvAccess(user, input.env);
      return c.json(await store.setWatching(c.req.param("id"), input.env, input.threadId, input.watching, actor(user)));
    });
    /** The thread chip's Remove from card. */
    api.delete("/boards/items/:id/thread", async (c) => {
      const user = person(c);
      const input = parseBody(threadRefSchema, await readJson(c));
      assertEnvAccess(user, input.env);
      return c.json(await store.detachThread(c.req.param("id"), input.env, input.threadId, actor(user)));
    });
    /** Delete a card: its creator or an admin, as on the dashboard. */
    api.delete("/boards/items/:id", async (c) => {
      await store.deleteItem(c.req.param("id"), person(c));
      return c.json({ ok: true });
    });
    /** Link or unlink a Gitea issue or pull request. */
    api.post("/boards/items/:id/links", async (c) => {
      const user = person(c);
      return c.json(await store.addLink(c.req.param("id"), parseBody(linkSchema, await readJson(c)).url, actor(user)));
    });
    api.delete("/boards/items/:id/links/:linkId", async (c) => c.json(await store.removeLink(c.req.param("id"), c.req.param("linkId"), actor(person(c)))));
    /** Environments the person may start the card's thread in. */
    api.get("/boards/items/:id/targets", async (c) => {
      await store.getItem(c.req.param("id"));
      return c.json(startTargets(planDeps, person(c)));
    });

    // Board settings: admins only, the same calls as the dashboard's.
    const admin = (c: Parameters<typeof person>[0]): PlanUser => {
      const user = person(c);
      if (user.role !== "admin") throw new HttpError(403, "Only an admin can change boards");
      return user;
    };
    api.post("/boards", async (c) => {
      const user = admin(c);
      return c.json(await store.create(parseBody(boardCreateSchema, await readJson(c)), user.id), 201);
    });
    api.patch("/boards/:key", async (c) => {
      const user = admin(c);
      const { filled } = await store.update(c.req.param("key"), parseBody(boardPatchSchema, await readJson(c)), user.id);
      return c.json({ ...(await store.get(c.req.param("key"))), filled });
    });
    api.delete("/boards/:key", async (c) => {
      const user = admin(c);
      await store.remove(c.req.param("key"), user.id);
      return c.json({ ok: true });
    });
    api.put("/boards/:key/statuses", async (c) => {
      const user = admin(c);
      await store.setStatuses(c.req.param("key"), parseBody(statusesSchema, await readJson(c)), user.id);
      return c.json(await store.get(c.req.param("key")));
    });
    api.put("/boards/:key/fields", async (c) => {
      const user = admin(c);
      await store.setFields(c.req.param("key"), parseBody(fieldsSchema, await readJson(c)), user.id);
      return c.json(await store.get(c.req.param("key")));
    });
    api.get("/boards/items/:id/projects", async (c) => c.json(await actions.projects(person(c), c.req.query("env") ?? "", c.req.param("id"))));
    api.post("/boards/items/:id/plan", async (c) => c.json(await actions.start("plan", person(c), c.req.param("id"), parseBody(startSchema, await readJson(c)))));
    api.post("/boards/items/:id/run", async (c) => c.json(await actions.start("run", person(c), c.req.param("id"), parseBody(startSchema, await readJson(c)))));
    api.post("/boards/items/:id/plan/feedback", async (c) => c.json(await actions.feedback(person(c), c.req.param("id"), parseBody(feedbackSchema, await readJson(c)).text)));
    api.post("/boards/items/:id/implement", async (c) => c.json(await actions.implement(person(c), c.req.param("id"), parseBody(implementSchema, await readJson(c)))));
    /** The providers and models an environment offers, for the start dialog and board settings. */
    api.get("/boards/:key/models", async (c) => {
      await store.boardIdOf(c.req.param("key"));
      return c.json(await actions.models(person(c), c.req.query("env") ?? ""));
    });
  };
}
