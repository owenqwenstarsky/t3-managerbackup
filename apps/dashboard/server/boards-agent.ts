/**
 * Board endpoints for agents (/api/env/boards/agent/*), behind T3 Code's
 * board_* MCP tools. They act for the environment's owner and record the
 * agent and its thread on every change.
 *
 * Agents read, update, comment and link. They can't create or delete cards:
 * one card is one thread and one PR, so follow-up work is mentioned in the PR
 * or a comment, not filed as new cards. Plans reach a card only through the
 * thread's own plan (boards-env.ts), never through these endpoints.
 */
import type { Context } from "hono";
import { z } from "zod";
import { parseBody, readJson, type EnvBoardRoutes } from "./boards-env.js";
import type { BoardStore, ItemRow, LinkRow } from "./boards.js";
import { HttpError } from "./httperror.js";
import { PRIORITIES, STATUS_CATEGORIES, itemRef, type BoardItemDetail, type CustomValue, type StatusCategory } from "./shared/boards.js";

/** What an agent sees of a card. Names, not ids. */
export interface AgentCard {
  ref: string;
  title: string;
  board: string;
  status: string;
  category: StatusCategory;
  assignee: string | null;
  priority: string;
  labels: string[];
  repo: string | null;
  fields: Record<string, string | number>;
  description?: string;
  plan: { state: string; version: number; markdown?: string };
  links: { kind: string; url: string | null; state: string; title: string; thisThread?: true }[];
  warnings: string[];
  comments?: { by: string; at: string; body: string }[];
}

const REF = /^([A-Z][A-Z0-9]{1,9})-(\d{1,9})$/;
const MAX_COMMENTS = 10;

const updateSchema = z.object({
  threadId: z.string().max(200).optional(),
  status: z.string().trim().min(1).max(60).optional(),
  assignee: z.string().trim().max(100).nullable().optional(),
  priority: z.enum(PRIORITIES).optional(),
  labels: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  fields: z.record(z.string(), z.union([z.string().max(2000), z.number(), z.null()])).optional(),
});
const commentSchema = z.object({ threadId: z.string().max(200).optional(), body: z.string().trim().min(1).max(16_000) });
const linkSchema = z.object({ threadId: z.string().max(200).optional(), url: z.string().trim().min(1).max(500) });

export const agentRoutes: EnvBoardRoutes = (api, { store, deps, limit }) => {
  const db = () => deps.board.db();
  const actor = (c: Context, threadId?: string) => ({ kind: "agent" as const, userId: c.get("ownerId") as string | null, env: c.get("env") as string, threadId: threadId ?? null });

  /** The card linked to a thread in this environment. */
  async function cardOfThread(env: string, threadId: string): Promise<string | null> {
    const [l] = await db().query<Pick<LinkRow, "item_id">>("SELECT item_id FROM board_item_links WHERE kind = 'thread' AND env = $1 AND thread_id = $2", [env, threadId]);
    return l?.item_id ?? null;
  }

  /** "T3M-12", or "current" for the calling thread's card. */
  async function resolve(c: Context, ref: string, threadId?: string): Promise<string> {
    if (ref === "current") {
      if (!threadId) throw new HttpError(400, "This call has no calling thread, so pass the card's ref (like T3M-12)");
      const id = await cardOfThread(c.get("env") as string, threadId);
      if (!id) throw new HttpError(404, "This thread isn't linked to a board card. Pass a ref (like T3M-12), or find one with board_item_search.");
      return id;
    }
    const m = REF.exec(ref.trim().toUpperCase());
    if (!m) throw new HttpError(400, `"${ref}" isn't a card ref. Refs look like T3M-12.`);
    const [row] = await db().query<{ id: string }>("SELECT i.id FROM board_items i JOIN boards b ON b.id = i.board_id WHERE b.key = $1 AND i.number = $2", [m[1], Number(m[2])]);
    if (!row) throw new HttpError(404, `No card ${m[1]}-${m[2]}`);
    return row.id;
  }

  async function agentCard(store: BoardStore, id: string, opts: { full: boolean; threadId?: string; env?: string }): Promise<AgentCard> {
    const d: BoardItemDetail = await store.getItem(id);
    const [board] = await db().query<{ key: string }>("SELECT key FROM boards WHERE id = $1", [d.boardId]);
    const statuses = await store.statusesOf(db(), d.boardId);
    const fields = await db().query<{ id: string; name: string; kind: string; options: { id: string; name: string }[] }>("SELECT id, name, kind, options FROM board_fields WHERE board_id = $1 ORDER BY position", [d.boardId]);
    const status = statuses.find((s) => s.id === d.statusId);
    const custom: Record<string, string | number> = {};
    for (const f of fields) {
      const v = d.custom[f.id];
      if (v === null || v === undefined) continue;
      custom[f.name] = f.kind === "select" ? (f.options.find((o) => o.id === v)?.name ?? String(v)) : v;
    }
    const comments = d.activity.filter((a) => a.kind === "comment").slice(-MAX_COMMENTS);
    return {
      ref: d.ref,
      title: d.title,
      board: board?.key ?? "",
      status: status?.name ?? "",
      category: status?.category ?? "todo",
      assignee: d.assigneeId ? (deps.board.directory.user(d.assigneeId)?.username ?? null) : null,
      priority: d.priority,
      labels: d.labels,
      repo: d.repo,
      fields: custom,
      ...(opts.full ? { description: d.body } : {}),
      plan: { state: d.plan.state, version: d.plan.version, ...(opts.full && d.planMd ? { markdown: d.planMd } : {}) },
      links: d.links.map((l) => ({
        kind: l.kind,
        url: l.url,
        state: l.state,
        title: l.title,
        ...(l.kind === "thread" && l.threadId === opts.threadId && l.env === opts.env ? { thisThread: true as const } : {}),
      })),
      warnings: d.warnings,
      ...(opts.full ? { comments: comments.map((a) => ({ by: a.actor.kind === "agent" ? `${a.actor.name}'s agent` : a.actor.name, at: a.at, body: String(a.data.body ?? "") })) } : {}),
    };
  }

  api.get("/agent/boards", async (c) => {
    const boards = await db().query<{ id: string; key: string; title: string; description: string }>("SELECT id, key, title, description FROM boards ORDER BY title");
    const out = [];
    for (const b of boards) {
      const statuses = await store.statusesOf(db(), b.id);
      const fields = await db().query<{ name: string; kind: string; options: { name: string }[] }>("SELECT name, kind, options FROM board_fields WHERE board_id = $1 ORDER BY position", [b.id]);
      out.push({
        key: b.key,
        title: b.title,
        description: b.description,
        statuses: statuses.map((s) => ({ name: s.name, category: s.category })),
        fields: fields.map((f) => ({ name: f.name, kind: f.kind, ...(f.kind === "select" ? { options: f.options.map((o) => o.name) } : {}) })),
      });
    }
    return c.json({ boards: out });
  });

  api.get("/agent/current", async (c) => {
    const threadId = c.req.query("threadId");
    if (!threadId) throw new HttpError(400, "threadId is required");
    const id = await cardOfThread(c.get("env"), threadId);
    return c.json({ card: id ? await agentCard(store, id, { full: true, threadId, env: c.get("env") }) : null });
  });

  api.get("/agent/items/:ref", async (c) => {
    const threadId = c.req.query("threadId");
    const id = await resolve(c, c.req.param("ref"), threadId);
    return c.json({ card: await agentCard(store, id, { full: true, threadId, env: c.get("env") }) });
  });

  api.get("/agent/search", async (c) => {
    const q = (c.req.query("query") ?? "").trim().toLowerCase();
    const board = c.req.query("board")?.trim().toUpperCase();
    const status = c.req.query("status")?.trim().toLowerCase();
    const assignee = c.req.query("assignee")?.trim().toLowerCase();
    const limitN = Math.min(50, Math.max(1, Math.floor(Number(c.req.query("limit"))) || 20));
    const rows = await db().query<ItemRow & { status_name: string; category: string; username: string | null }>(
      `SELECT i.id, i.number, i.title, i.labels, i.repo, i.priority, b.key AS board_key, s.name AS status_name, s.category, u.username
       FROM board_items i JOIN boards b ON b.id = i.board_id JOIN board_statuses s ON s.id = i.status_id LEFT JOIN users u ON u.id = i.assignee_user_id
       WHERE ($1 = '' OR b.key = $1)
         AND ($2 = '' OR lower(s.name) = $2 OR s.category = replace($2, ' ', '_'))
         AND ($3 = '' OR lower(u.username) = $3 OR ($3 = 'none' AND u.username IS NULL))
         AND ($4 = '' OR lower(i.title) LIKE '%' || $4 || '%' OR lower(i.body) LIKE '%' || $4 || '%' OR lower(array_to_string(i.labels, ' ')) LIKE '%' || $4 || '%' OR lower(b.key || '-' || i.number) = $4)
       ORDER BY (s.category = 'done'), i.updated_at DESC LIMIT ${limitN}`,
      [board ?? "", status ?? "", assignee ?? "", q],
    );
    return c.json({
      cards: rows.map((r) => ({ ref: itemRef(r.board_key, r.number), title: r.title, status: r.status_name, category: r.category, assignee: r.username, priority: r.priority, labels: r.labels, repo: r.repo })),
    });
  });

  api.post("/agent/items/:ref/update", async (c) => {
    limit(c);
    const input = parseBody(updateSchema, await readJson(c, 64 * 1024));
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    const row = await store.itemRow(db(), id);
    const patch: Parameters<BoardStore["updateItem"]>[1] = {};
    if (input.status !== undefined) {
      const statuses = await store.statusesOf(db(), row.board_id);
      const want = input.status.toLowerCase();
      const cat = want.replace(/\s+/g, "_") as StatusCategory;
      const s = statuses.find((x) => x.name.toLowerCase() === want) ?? (STATUS_CATEGORIES.includes(cat) ? statuses.find((x) => x.category === cat) : undefined);
      if (!s) throw new HttpError(400, `No status "${input.status}". This board has: ${statuses.map((x) => x.name).join(", ")}`);
      patch.statusId = s.id;
    }
    if (input.assignee !== undefined) {
      if (input.assignee === null || input.assignee === "") patch.assigneeId = null;
      else {
        const [u] = await db().query<{ id: string }>("SELECT id FROM users WHERE lower(username) = lower($1) AND NOT disabled", [input.assignee]);
        if (!u) throw new HttpError(400, `No active user "${input.assignee}"`);
        patch.assigneeId = u.id;
      }
    }
    if (input.priority !== undefined) patch.priority = input.priority;
    if (input.labels !== undefined) patch.labels = [...new Set(input.labels)];
    if (input.fields !== undefined) {
      const fields = await db().query<{ id: string; name: string; kind: string; options: { id: string; name: string }[] }>("SELECT id, name, kind, options FROM board_fields WHERE board_id = $1", [row.board_id]);
      const custom: Record<string, CustomValue> = {};
      for (const [name, value] of Object.entries(input.fields)) {
        const f = fields.find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (!f) throw new HttpError(400, `No field "${name}". This board has: ${fields.map((x) => x.name).join(", ") || "no custom fields"}`);
        if (f.kind === "select" && typeof value === "string") {
          const o = f.options.find((x) => x.name.toLowerCase() === value.toLowerCase() || x.id === value);
          if (!o) throw new HttpError(400, `"${value}" isn't an option of ${f.name}: ${f.options.map((x) => x.name).join(", ")}`);
          custom[f.id] = o.id;
        } else custom[f.id] = value;
      }
      patch.custom = custom;
      patch.version = row.version;
    }
    await store.updateItem(id, patch, actor(c, input.threadId));
    return c.json({ card: await agentCard(store, id, { full: false, threadId: input.threadId, env: c.get("env") }) });
  });

  api.post("/agent/items/:ref/comments", async (c) => {
    limit(c);
    const input = parseBody(commentSchema, await readJson(c, 64 * 1024));
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    await store.comment(id, input.body, actor(c, input.threadId));
    return c.json({ ok: true, ref: (await agentCard(store, id, { full: false })).ref });
  });

  api.post("/agent/items/:ref/links", async (c) => {
    limit(c);
    const input = parseBody(linkSchema, await readJson(c, 16 * 1024));
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    await store.addLink(id, input.url, actor(c, input.threadId));
    return c.json({ card: await agentCard(store, id, { full: false, threadId: input.threadId, env: c.get("env") }) });
  });
};
