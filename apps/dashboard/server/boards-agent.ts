/**
 * Board endpoints for agents (/api/env/boards/agent/*), behind T3 Code's
 * board_* MCP tools. They act for the environment's owner and record the
 * agent and its thread on every change.
 *
 * Agents read, search, update (including the title and description), comment
 * and link. An agent can create a card for its own thread (board_item_create),
 * which links the thread and watches the card, like T3 Code's link and watch of
 * a pull request; board_item_watch / board_item_unwatch attach or stop watching.
 * Agents never delete cards, and one card is still one thread and one PR. Plans
 * reach a card only through the thread's own plan (boards-env.ts).
 */
import type { Context } from "hono";
import { z } from "zod";
import { parseBody, readJson, type EnvBoardRoutes } from "./boards-env.js";
import { ConflictError, type BoardStore, type ItemRow, type LinkRow } from "./boards.js";
import { HttpError } from "./httperror.js";
import { BOARD_LIMITS, CATEGORY_LABELS, PRIORITIES, STATUS_CATEGORIES, itemRef, type BoardItemDetail, type CustomValue, type StatusCategory } from "./shared/boards.js";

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
  /** The description was cut to keep the answer small; board_item_read with the ref returns it whole. */
  descriptionTruncated?: true;
  plan: { state: string; version: number; stale: boolean; markdown?: string; markdownTruncated?: true };
  links: { kind: string; url: string | null; state: string; title: string; primary?: true; thisThread?: true; reviewer?: true }[];
  /** The review bot's review of the card's PR: it audits the PR from its own thread and pushes fixes to its branch. */
  review?: { state: string; bot: string; auditedSha: string | null; rounds: number };
  /** Whether T3 Code wakes the calling thread when someone else changes this card. */
  watching: boolean;
  version: number;
  /** Send this back as `contentVersion` to make sure a title or description edit doesn't overwrite someone else's. */
  contentVersion: number;
  updatedAt: string;
  warnings: string[];
  comments?: { by: string; at: string; body: string }[];
}

const REF = /^([A-Z][A-Z0-9]{1,9})-(\d{1,9})$/;
const MAX_COMMENTS = 10;
/** Long texts in tool answers are cut here (full text: board_item_read). */
const MAX_TEXT = 16_000;

const threadIdSchema = z.string().min(1).max(200);
const editFields = {
  status: z.string().trim().min(1).max(60).optional(),
  assignee: z.string().trim().max(100).nullable().optional(),
  priority: z.enum(PRIORITIES).optional(),
  labels: z.array(z.string().trim().min(1).max(BOARD_LIMITS.label)).max(BOARD_LIMITS.labels).optional(),
  fields: z.record(z.string(), z.union([z.string().max(BOARD_LIMITS.textValue), z.number().finite(), z.null()])).optional(),
  repo: z.string().trim().max(300).nullable().optional(),
};
const updateSchema = z.object({
  threadId: threadIdSchema.optional(),
  title: z.string().trim().min(1).max(BOARD_LIMITS.title).optional(),
  description: z.string().max(BOARD_LIMITS.body).optional(),
  /** The card's contentVersion this edit started from; without it a title/description edit applies on top of the current card. */
  contentVersion: z.number().int().nonnegative().optional(),
  ...editFields,
});
const createSchema = z.object({
  threadId: threadIdSchema,
  threadTitle: z.string().max(300).optional(),
  title: z.string().trim().min(1).max(BOARD_LIMITS.title),
  description: z.string().max(BOARD_LIMITS.body).optional(),
  ...editFields,
});
const watchSchema = z.object({ threadId: threadIdSchema, threadTitle: z.string().max(300).optional() });
const commentSchema = z.object({ threadId: z.string().max(200).optional(), body: z.string().trim().min(1, "Write something").max(BOARD_LIMITS.comment) });
const linkSchema = z.object({ threadId: z.string().max(200).optional(), url: z.string().trim().min(1).max(500) });

/** A status category from its key ("in_progress") or label ("In progress", "To do"). */
function categoryOf(text: string): StatusCategory | null {
  const t = text.trim().toLowerCase();
  const key = t.replace(/\s+/g, "_");
  if ((STATUS_CATEGORIES as readonly string[]).includes(key)) return key as StatusCategory;
  for (const c of STATUS_CATEGORIES) if (CATEGORY_LABELS[c].toLowerCase() === t) return c;
  return null;
}

export const agentRoutes: EnvBoardRoutes = (api, { store, deps, limit }) => {
  const db = () => deps.board.db();
  const actor = (c: Context, threadId?: string) => ({ kind: "agent" as const, userId: c.get("ownerId") as string | null, env: c.get("env") as string, threadId: threadId ?? null });

  /** The card linked to a thread in this environment (the thread's link, primary or not). */
  async function cardOfThread(env: string, threadId: string): Promise<string | null> {
    const [l] = await db().query<Pick<LinkRow, "item_id">>("SELECT item_id FROM board_item_links WHERE kind = 'thread' AND env = $1 AND thread_id = $2", [env, threadId]);
    return l?.item_id ?? null;
  }

  /** Whether a thread is a card's review-bot thread (it may read and comment, not edit). */
  async function isReviewer(env: string, threadId: string): Promise<boolean> {
    const rows = await db().query("SELECT 1 FROM board_item_links WHERE kind = 'thread' AND env = $1 AND thread_id = $2 AND role = 'reviewer'", [env, threadId]);
    return rows.length > 0;
  }

  /** "T3M-12", or "current" for the calling thread's card. */
  async function resolve(c: Context, ref: string, threadId?: string): Promise<string> {
    if (ref === "current") {
      if (!threadId) throw new HttpError(400, "This call has no calling thread, so pass the card's ref (like T3M-12)");
      const id = await cardOfThread(c.get("env") as string, threadId);
      if (!id) throw new HttpError(404, "This thread isn't linked to a board card. Pass a ref (like T3M-12), find one with board_item_search, or create one for this thread with board_item_create.");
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
    const mine = d.links.find((l) => l.kind === "thread" && l.threadId === opts.threadId && l.env === opts.env);
    const cut = (text: string) => (text.length > MAX_TEXT ? { text: `${text.slice(0, MAX_TEXT)}\n…`, truncated: true as const } : { text, truncated: undefined });
    const body = cut(d.body);
    const plan = d.planMd ? cut(d.planMd) : null;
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
      ...(opts.full ? { description: body.text, ...(body.truncated ? { descriptionTruncated: true as const } : {}) } : {}),
      plan: {
        state: d.plan.state,
        version: d.plan.version,
        stale: d.plan.stale,
        ...(opts.full && plan ? { markdown: plan.text, ...(plan.truncated ? { markdownTruncated: true as const } : {}) } : {}),
      },
      links: d.links.map((l) => ({
        kind: l.kind,
        url: l.url,
        state: l.state,
        title: l.title,
        ...(l.kind === "thread" && l.primary ? { primary: true as const } : {}),
        ...(l === mine ? { thisThread: true as const } : {}),
        ...(l.role === "reviewer" ? { reviewer: true as const } : {}),
      })),
      ...(d.review ? { review: { state: d.review.state, bot: d.review.bot, auditedSha: d.review.auditedSha, rounds: d.review.rounds } } : {}),
      watching: !!mine?.watching,
      version: d.version,
      contentVersion: d.contentVersion,
      updatedAt: d.updatedAt,
      warnings: d.warnings,
      ...(opts.full ? { comments: comments.map((a) => ({ by: a.actor.role === "reviewer" ? `${a.actor.name} (review bot)` : a.actor.kind === "agent" ? `${a.actor.name}'s agent` : a.actor.name, at: a.at, body: String(a.data.body ?? "") })) } : {}),
    };
  }

  api.get("/agent/boards", async (c) => {
    const boards = await db().query<{ id: string; key: string; title: string; description: string; default_repo: string | null }>(
      "SELECT id, key, title, description, default_repo FROM boards ORDER BY title",
    );
    const out = [];
    for (const b of boards) {
      const statuses = await store.statusesOf(db(), b.id);
      const fields = await db().query<{ name: string; kind: string; options: { name: string }[] }>("SELECT name, kind, options FROM board_fields WHERE board_id = $1 ORDER BY position", [b.id]);
      out.push({
        key: b.key,
        title: b.title,
        description: b.description,
        /** New cards on this board get this repository unless they name another. */
        repo: b.default_repo,
        statuses: statuses.map((s) => ({ name: s.name, category: s.category })),
        fields: fields.map((f) => ({ name: f.name, kind: f.kind, ...(f.kind === "select" ? { options: f.options.map((o) => o.name) } : {}) })),
      });
    }
    await deps.board.directory.ensureLoaded();
    const users = deps.board.directory
      .users()
      .filter((u) => !u.disabled)
      .map((u) => ({ username: u.username, name: u.displayName }))
      .sort((a, b) => a.username.localeCompare(b.username));
    return c.json({ boards: out, users });
  });

  api.get("/agent/current", async (c) => {
    const threadId = c.req.query("threadId");
    if (!threadId) throw new HttpError(400, "This call has no calling thread, so there's no current card. Pass the card's ref to board_item_read instead.");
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
    if (board) {
      const [b] = await db().query<{ id: string }>("SELECT id FROM boards WHERE key = $1", [board]);
      if (!b) throw new HttpError(400, `No board "${board}". Boards: ${(await db().query<{ key: string }>("SELECT key FROM boards ORDER BY key")).map((r) => r.key).join(", ") || "none yet"}`);
    }
    if (status) {
      const cat = categoryOf(status);
      const names = (await db().query<{ name: string }>(`SELECT DISTINCT name FROM board_statuses${board ? " WHERE board_id = (SELECT id FROM boards WHERE key = $1)" : ""}`, board ? [board] : [])).map((r) => r.name);
      if (!cat && !names.some((n) => n.toLowerCase() === status)) throw new HttpError(400, `No status "${status}". Use a status name (${names.join(", ")}) or a category (todo, in_progress, review, done).`);
    }
    const rows = await db().query<ItemRow & { status_name: string; category: string; username: string | null }>(
      `SELECT i.id, i.number, i.title, i.labels, i.repo, i.priority, b.key AS board_key, s.name AS status_name, s.category, u.username
       FROM board_items i JOIN boards b ON b.id = i.board_id JOIN board_statuses s ON s.id = i.status_id LEFT JOIN users u ON u.id = i.assignee_user_id
       WHERE ($1 = '' OR b.key = $1)
         AND ($2 = '' OR lower(s.name) = $2 OR s.category = $5)
         AND ($3 = '' OR lower(u.username) = $3 OR ($3 = 'none' AND u.username IS NULL))
         AND ($4 = '' OR lower(i.title) LIKE '%' || $4 || '%' OR lower(i.body) LIKE '%' || $4 || '%' OR lower(array_to_string(i.labels, ' ')) LIKE '%' || $4 || '%' OR lower(b.key || '-' || i.number) = $4)
       ORDER BY (s.category = 'done'), i.updated_at DESC LIMIT ${limitN}`,
      [board ?? "", status ?? "", assignee ?? "", q.replace(/[\\%_]/g, (m) => `\\${m}`), status ? (categoryOf(status) ?? "") : ""],
    );
    return c.json({
      cards: rows.map((r) => ({ ref: itemRef(r.board_key, r.number), title: r.title, status: r.status_name, category: r.category, assignee: r.username, priority: r.priority, labels: r.labels, repo: r.repo })),
    });
  });

  /** Turns names (status, assignee, field and option names) into a card patch; errors list what's valid. */
  async function editsToPatch(boardId: string, input: z.infer<typeof updateSchema> | z.infer<typeof createSchema>): Promise<Parameters<BoardStore["updateItem"]>[1]> {
    const patch: Parameters<BoardStore["updateItem"]>[1] = {};
    if (input.status !== undefined) {
      const statuses = await store.statusesOf(db(), boardId);
      const want = input.status.toLowerCase();
      const cat = categoryOf(want);
      const s = statuses.find((x) => x.name.toLowerCase() === want) ?? (cat ? statuses.find((x) => x.category === cat) : undefined);
      if (!s) throw new HttpError(400, `No status "${input.status}". This board has: ${statuses.map((x) => x.name).join(", ")} (or a category: todo, in_progress, review, done).`);
      patch.statusId = s.id;
    }
    if (input.assignee !== undefined) {
      if (input.assignee === null || input.assignee === "") patch.assigneeId = null;
      else {
        const want = input.assignee.replace(/^@/, "");
        const [u] = await db().query<{ id: string }>("SELECT id FROM users WHERE lower(username) = lower($1) AND NOT disabled", [want]);
        if (!u) {
          const names = (await db().query<{ username: string }>("SELECT username FROM users WHERE NOT disabled ORDER BY username")).map((r) => r.username);
          throw new HttpError(400, `No active user "${want}". Usernames: ${names.join(", ")}`);
        }
        patch.assigneeId = u.id;
      }
    }
    if (input.priority !== undefined) patch.priority = input.priority;
    if (input.labels !== undefined) patch.labels = [...new Set(input.labels)];
    if (input.repo !== undefined) patch.repo = input.repo || null;
    if (input.title !== undefined) patch.title = input.title;
    if (input.description !== undefined) patch.body = input.description;
    if (input.fields !== undefined) {
      const fields = await db().query<{ id: string; name: string; kind: string; options: { id: string; name: string }[] }>("SELECT id, name, kind, options FROM board_fields WHERE board_id = $1", [boardId]);
      const custom: Record<string, CustomValue> = {};
      for (const [name, value] of Object.entries(input.fields)) {
        const f = fields.find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (!f) throw new HttpError(400, `No field "${name}". This board has: ${fields.map((x) => `${x.name} (${x.kind})`).join(", ") || "no custom fields"}`);
        if (f.kind === "select" && value !== null) {
          const o = f.options.find((x) => x.name.toLowerCase() === String(value).toLowerCase() || x.id === value);
          if (!o) throw new HttpError(400, `"${value}" isn't an option of ${f.name}. Options: ${f.options.map((x) => x.name).join(", ")}`);
          custom[f.id] = o.id;
        } else if (f.kind === "number" && value !== null && !Number.isFinite(Number(value))) {
          throw new HttpError(400, `${f.name} is a number field; "${value}" isn't a number.`);
        } else if (f.kind === "date" && value !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
          throw new HttpError(400, `${f.name} is a date field; dates look like 2026-12-31.`);
        } else custom[f.id] = value;
      }
      patch.custom = custom;
    }
    return patch;
  }

  /**
   * Applies an agent's edit. A content edit (title, description, repo, fields) without a
   * contentVersion applies on top of the current card, retrying once if a person saved in between.
   */
  async function applyEdit(id: string, patch: Parameters<BoardStore["updateItem"]>[1], contentVersion: number | undefined, c: Context, threadId?: string): Promise<void> {
    const content = patch.title !== undefined || patch.body !== undefined || patch.custom !== undefined || patch.repo !== undefined;
    if (!content) {
      await store.updateItem(id, patch, actor(c, threadId));
      return;
    }
    if (contentVersion !== undefined) {
      await store.updateItem(id, { ...patch, contentVersion }, actor(c, threadId));
      return;
    }
    for (let attempt = 0; ; attempt++) {
      const row = await store.itemRow(db(), id);
      try {
        await store.updateItem(id, { ...patch, contentVersion: row.content_version ?? 0 }, actor(c, threadId));
        return;
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt > 0) throw e;
      }
    }
  }

  api.post("/agent/items/:ref/update", async (c) => {
    const input = parseBody(updateSchema, await readJson(c, 160 * 1024));
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    if (input.threadId && (await isReviewer(c.get("env") as string, input.threadId)))
      throw new HttpError(403, "The review bot doesn't change cards. Post what you found with board_comment instead.");
    const row = await store.itemRow(db(), id);
    const patch = await editsToPatch(row.board_id, input);
    if (!Object.keys(patch).length) throw new HttpError(400, "Nothing to change: pass at least one of title, description, status, assignee, priority, labels, repo or fields.");
    limit(c);
    await applyEdit(id, patch, input.contentVersion, c, input.threadId);
    return c.json({ card: await agentCard(store, id, { full: false, threadId: input.threadId, env: c.get("env") }) });
  });

  /** A new card for the calling thread: the thread becomes its one thread and watches it. */
  api.post("/agent/boards/:key/items", async (c) => {
    const input = parseBody(createSchema, await readJson(c, 160 * 1024));
    const env = c.get("env") as string;
    const key = c.req.param("key").trim().toUpperCase();
    const [board] = await db().query<{ id: string }>("SELECT id FROM boards WHERE key = $1", [key]);
    if (!board) throw new HttpError(400, `No board "${key}". Boards: ${(await db().query<{ key: string }>("SELECT key FROM boards ORDER BY key")).map((r) => r.key).join(", ") || "none yet (an admin creates boards in the dashboard)"}`);
    const existing = await cardOfThread(env, input.threadId);
    if (existing) {
      const card = await agentCard(store, existing, { full: false, threadId: input.threadId, env });
      throw new HttpError(409, `This thread is already on ${card.ref} ("${card.title}"). One thread works on one card: update that card instead, or mention follow-up work in a comment or the PR.`);
    }
    const { title, description, threadId, threadTitle, ...rest } = input;
    const patch = await editsToPatch(board.id, rest);
    limit(c);
    const item = await store.createItem(
      key,
      { title, body: description ?? "", statusId: patch.statusId, assigneeId: patch.assigneeId, priority: patch.priority, labels: patch.labels, repo: patch.repo, custom: patch.custom, top: true },
      actor(c, threadId),
    );
    try {
      await store.attachThread(item.id, env, threadId, threadTitle || title, actor(c, threadId));
    } catch (e) {
      // Don't leave a card behind for a thread that couldn't be linked.
      await db().query("DELETE FROM board_items WHERE id = $1", [item.id]).catch(() => undefined);
      deps.board.streams.publish(item.boardId, { type: "item.deleted", id: item.id });
      throw e;
    }
    return c.json({ card: await agentCard(store, item.id, { full: false, threadId, env }) }, 201);
  });

  /** Puts the calling thread on a card (when the card has no running thread) and watches it. */
  api.post("/agent/items/:ref/watch", async (c) => {
    const input = parseBody(watchSchema, await readJson(c, 16 * 1024));
    const env = c.get("env") as string;
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    limit(c);
    const row = await store.itemRow(db(), id);
    await store.attachThread(id, env, input.threadId, input.threadTitle || row.title, actor(c, input.threadId));
    return c.json({ card: await agentCard(store, id, { full: false, threadId: input.threadId, env }) });
  });

  /** Stops waking the calling thread about its card. It stays linked. */
  api.post("/agent/items/:ref/unwatch", async (c) => {
    const input = parseBody(watchSchema, await readJson(c, 16 * 1024));
    const env = c.get("env") as string;
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    await store.setWatching(id, env, input.threadId, false, actor(c, input.threadId));
    return c.json({ card: await agentCard(store, id, { full: false, threadId: input.threadId, env }) });
  });

  api.post("/agent/items/:ref/comments", async (c) => {
    const input = parseBody(commentSchema, await readJson(c, 64 * 1024));
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    limit(c);
    await store.comment(id, input.body, actor(c, input.threadId));
    const [r] = await db().query<{ key: string; number: number }>("SELECT b.key, i.number FROM board_items i JOIN boards b ON b.id = i.board_id WHERE i.id = $1", [id]);
    return c.json({ ok: true, ref: itemRef(r.key, r.number) });
  });

  api.post("/agent/items/:ref/links", async (c) => {
    const input = parseBody(linkSchema, await readJson(c, 16 * 1024));
    const id = await resolve(c, c.req.param("ref"), input.threadId);
    limit(c);
    await store.addLink(id, input.url, actor(c, input.threadId));
    return c.json({ card: await agentCard(store, id, { full: false, threadId: input.threadId, env: c.get("env") }) });
  });
};
