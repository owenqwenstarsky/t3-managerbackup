import { Hono, type Context } from "hono";
import { type AuthEnv } from "../auth.js";
import { HttpError } from "../httperror.js";
import { BoardDeps, defaultBoardDeps, ActorInput } from "./rows.js";
import { boardCreateSchema, boardPatchSchema, statusesSchema, fieldsSchema, itemCreateSchema, itemPatchSchema, commentSchema, linkSchema, parse } from "./schemas.js";
import { ConflictError, createBoardStore, BoardStore } from "./store.js";
import { allow, defineRoutes } from "../http/policy.js";
import { registerBoardStream } from "./stream-route.js";

// --- cookie API (/api/boards) -----------------------------------------------------------

async function json(c: Context): Promise<unknown> {
  try {
    const text = await c.req.text();
    return text === "" ? {} : JSON.parse(text);
  } catch {
    throw new HttpError(400, "Send a valid JSON body");
  }
}

function requireAdmin(c: Context<AuthEnv>): void {
  if (c.get("user").role !== "admin") throw new HttpError(403, "Only admins can change a board's settings");
}

export interface BoardsApiOptions {
  /** How long one SSE connection stays open before the client reconnects (and is re-authenticated). */
  streamMs?: number;
  pingMs?: number;
}

/** Extra routes mounted by later features (planning, runs). */
export type BoardRoutes = (api: Hono<AuthEnv>, store: BoardStore) => void;

export function createBoardsApi(deps: BoardDeps = defaultBoardDeps, opts: BoardsApiOptions = {}, extra: BoardRoutes[] = []): { api: Hono<AuthEnv>; store: BoardStore } {
  const store = createBoardStore(deps);
  const api = new Hono<AuthEnv>();
  const userActor = (c: Context<AuthEnv>): ActorInput => ({ kind: "user", userId: c.get("user").id });
  api.onError((e, c) => {
    if (e instanceof ConflictError) return c.json({ error: e.message, item: e.item }, 409);
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
    throw e;
  });

  defineRoutes(api).get("/", allow("user"), async (c) => c.json(await store.list()));
  defineRoutes(api).post("/", allow("admin"), async (c) => {
    requireAdmin(c);
    return c.json(await store.create(parse(boardCreateSchema, await json(c)), c.get("user").id), 201);
  });

  // Card routes come before /:key/... (keys are capitals, so "items" never is one).
  defineRoutes(api).get("/items/:id", allow("user"), async (c) => c.json(await store.getItem(c.req.param("id"))));
  defineRoutes(api).patch("/items/:id", allow("user"), async (c) => c.json(await store.updateItem(c.req.param("id"), parse(itemPatchSchema, await json(c)), userActor(c))));
  defineRoutes(api).delete("/items/:id", allow("user"), async (c) => {
    await store.deleteItem(c.req.param("id"), c.get("user"));
    return c.json({ ok: true });
  });
  defineRoutes(api).post("/items/:id/comments", allow("user"), async (c) => c.json(await store.comment(c.req.param("id"), parse(commentSchema, await json(c)).body, userActor(c))));
  defineRoutes(api).post("/items/:id/links", allow("user"), async (c) => c.json(await store.addLink(c.req.param("id"), parse(linkSchema, await json(c)).url, userActor(c))));
  defineRoutes(api).delete("/items/:id/links/:linkId", allow("user"), async (c) => c.json(await store.removeLink(c.req.param("id"), c.req.param("linkId"), userActor(c))));
  for (const add of extra) add(api, store);

  defineRoutes(api).get("/:key", allow("user"), async (c) => c.json(await store.get(c.req.param("key"))));
  defineRoutes(api).patch("/:key", allow("admin"), async (c) => {
    requireAdmin(c);
    const { filled } = await store.update(c.req.param("key"), parse(boardPatchSchema, await json(c)), c.get("user").id);
    return c.json({ ...(await store.get(c.req.param("key"))), filled });
  });
  defineRoutes(api).delete("/:key", allow("admin"), async (c) => {
    requireAdmin(c);
    await store.remove(c.req.param("key"), c.get("user").id);
    return c.json({ ok: true });
  });
  defineRoutes(api).put("/:key/statuses", allow("admin"), async (c) => {
    requireAdmin(c);
    await store.setStatuses(c.req.param("key"), parse(statusesSchema, await json(c)), c.get("user").id);
    return c.json(await store.get(c.req.param("key")));
  });
  defineRoutes(api).put("/:key/fields", allow("admin"), async (c) => {
    requireAdmin(c);
    await store.setFields(c.req.param("key"), parse(fieldsSchema, await json(c)), c.get("user").id);
    return c.json(await store.get(c.req.param("key")));
  });
  defineRoutes(api).post("/:key/items", allow("user"), async (c) => c.json(await store.createItem(c.req.param("key"), parse(itemCreateSchema, await json(c)), userActor(c)), 201));

  registerBoardStream(api, store, deps, opts);

  return { api, store };
}

