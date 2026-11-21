import { allow, defineRoutes } from "./http/policy.js";
/**
 * More of what teams need from Boards (mounted into /api/boards):
 *
 * - **Dependencies**: "blocked by" between cards. Plan and Run on a card that
 *   waits for unfinished cards are refused unless forced, and when a blocker
 *   is done its dependents get a comment (which wakes their watching threads).
 * - **Archiving**: archived cards leave the board's views but keep their
 *   history; a board can archive done cards after N days.
 * - **Transcripts**: anyone who can see a card can read its threads, live
 *   while the thread exists and from a snapshot taken when it settles, read
 *   only and with secrets masked. That covers teammates' and the review
 *   bot's threads in other environments, which T3 Code can't open.
 * - **Inbox** (/api/me/inbox, in index.ts): what's waiting for someone.
 */
import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "./auth.js";
import { openBlockers, type BoardRoutes, type BoardStore } from "./boards.js";
import type { Queryable } from "./db.js";
import { HttpError } from "./httperror.js";
import type { ApiThreadPage } from "./shared/types.js";

export const ARCHIVE_SWEEP_MS = 60 * 60_000;
export const SNAPSHOT_SWEEP_MS = 10 * 60_000;
export const MAX_TRANSCRIPT_ITEMS = 400;
const MAX_ITEM_CHARS = 8_000;

export interface BoardExtraDeps {
  db(): Queryable;
  threads: { read(env: string, threadId: string, opts: { view?: "messages" | "activity"; after?: number; limit?: number; maxCharsPerItem?: number }): Promise<ApiThreadPage> };
  now?(): number;
  log?(msg: string): void;
}

// --- transcripts ---------------------------------------------------------------

// Tokens and keys that agents may have printed: masked before anyone else reads the transcript.
const SECRETS: RegExp[] = [
  /\b(t3mk|t3mh|t3md|cmr|ptlc|ptla|boat|glpat|ghp|gho|ghu|ghs|ghr|github_pat|xox[abpr]|sk(?:-ant|-proj)?)[-_][A-Za-z0-9_-]{12,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(password|passwd|secret|token|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
];

export function redact(text: string): string {
  let out = text;
  for (const re of SECRETS) out = out.replace(re, (m, a?: string, b?: string) => (typeof a === "string" && typeof b === "string" && /pass|secret|token|key/i.test(a) ? `${a}${b}[masked]` : "[masked]"));
  return out;
}

export interface TranscriptEntry {
  type: string;
  title: string | null;
  text: string;
  at: string;
}

export interface Transcript {
  title: string;
  status: string;
  live: boolean;
  entries: TranscriptEntry[];
  truncated: boolean;
  takenAt?: string;
}

/** Reads a thread's messages from the start, masked. */
export async function readTranscript(deps: BoardExtraDeps, env: string, threadId: string): Promise<Transcript> {
  const entries: TranscriptEntry[] = [];
  let after = -1;
  let title = "";
  let status = "";
  let truncated = false;
  for (let page = 0; page < 20; page++) {
    const p = await deps.threads.read(env, threadId, { view: "messages", after, limit: 100, maxCharsPerItem: MAX_ITEM_CHARS });
    title = p.thread.title;
    status = p.thread.settled ? "settled" : p.thread.status;
    for (const it of p.items) {
      if (entries.length >= MAX_TRANSCRIPT_ITEMS) {
        truncated = true;
        break;
      }
      if (!/message|plan/.test(it.type)) continue;
      entries.push({ type: it.type, title: it.title, text: redact(it.text) + (it.textTruncated ? "\n…" : ""), at: it.updatedAt });
    }
    if (truncated || !p.hasMore || p.nextPosition === null) break;
    after = p.nextPosition;
  }
  return { title: redact(title), status, live: true, entries, truncated };
}

/**
 * Snapshots of settled card threads (once each): kept after the environment
 * deletes or archives the thread, or is itself deleted.
 */
export async function snapshotSettled(deps: BoardExtraDeps, limit = 5): Promise<number> {
  const rows = await deps.db().query<{ item_id: string; env: string; thread_id: string; title: string | null; role: string | null }>(
    `SELECT l.item_id, l.env, l.thread_id, l.title, l.role
     FROM board_item_links l
     LEFT JOIN board_thread_snapshots s ON s.env = l.env AND s.thread_id = l.thread_id
     WHERE l.kind = 'thread' AND l.state = 'settled' AND l.thread_id IS NOT NULL AND s.id IS NULL
     ORDER BY l.updated_at DESC LIMIT $1`,
    [limit],
  );
  let n = 0;
  for (const r of rows) {
    try {
      const t = await readTranscript(deps, r.env, r.thread_id);
      await deps.db().query(
        `INSERT INTO board_thread_snapshots (id, item_id, env, thread_id, title, role, transcript, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (env, thread_id) DO NOTHING`,
        [randomUUID(), r.item_id, r.env, r.thread_id, (t.title || r.title || "Thread").slice(0, 500), r.role, JSON.stringify({ ...t, live: false }), deps.now?.() ?? Date.now()],
      );
      n++;
    } catch (e) {
      deps.log?.(`couldn't snapshot ${r.env}/${r.thread_id}: ${(e as Error).message}`);
    }
  }
  return n;
}

// --- dependencies and archiving ---------------------------------------------------

/** Whether `blocker` already (transitively) waits for `item`: adding item → blocker would make a cycle. */
async function wouldCycle(q: Queryable, item: string, blocker: string): Promise<boolean> {
  const rows = await q.query<{ hit: boolean }>(
    `WITH RECURSIVE chain(id) AS (
       SELECT blocked_by FROM board_item_deps WHERE item_id = $1
       UNION SELECT d.blocked_by FROM board_item_deps d JOIN chain c ON d.item_id = c.id
     ) SELECT EXISTS (SELECT 1 FROM chain WHERE id = $2) AS hit`,
    [blocker, item],
  );
  return rows[0]?.hit === true;
}

async function idOfRef(q: Queryable, ref: string): Promise<string> {
  const m = /^([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,9})$/.exec(ref.trim());
  const [row] = m
    ? await q.query<{ id: string }>("SELECT i.id FROM board_items i JOIN boards b ON b.id = i.board_id WHERE b.key = $1 AND i.number = $2", [m[1]!.toUpperCase(), Number(m[2])])
    : [];
  if (!row) throw new HttpError(404, `No card ${ref}`);
  return row.id;
}

/** Refuses Plan and Run on a card that waits for unfinished cards (unless forced). */
export async function assertUnblocked(q: Queryable, itemId: string, force: boolean | undefined): Promise<void> {
  if (force) return;
  const open = (await openBlockers(q, [itemId])).get(itemId);
  if (open?.length) throw new HttpError(409, `This card is blocked by ${open.join(", ")}, which ${open.length === 1 ? "isn't" : "aren't"} done yet. Start it anyway with force.`);
}

/** Comments on the cards that waited for `item` once it's done. */
export async function notifyUnblocked(store: BoardStore, q: Queryable, item: { id: string; ref: string }): Promise<void> {
  const rows = await q.query<{ item_id: string }>("SELECT item_id FROM board_item_deps WHERE blocked_by = $1", [item.id]);
  for (const r of rows) {
    const still = (await openBlockers(q, [r.item_id])).get(r.item_id) ?? [];
    const body = still.length
      ? `${item.ref} is done. This card still waits for ${still.join(", ")}.`
      : `${item.ref} is done, so nothing blocks this card any more.`;
    await store.withItem(r.item_id, { kind: "system" }, async () => ({ set: {}, activity: [{ kind: "comment", data: { body } }] })).catch(() => undefined);
  }
}

/** Archives done cards of boards that archive after N days. Returns how many. */
export async function archiveSweep(deps: BoardExtraDeps, store: BoardStore): Promise<number> {
  const now = deps.now?.() ?? Date.now();
  const due = await deps.db().query<{ id: string }>(
    `SELECT i.id FROM board_items i
     JOIN boards b ON b.id = i.board_id
     JOIN board_statuses st ON st.id = i.status_id
     WHERE b.archive_after_days IS NOT NULL AND i.archived_at IS NULL AND st.category = 'done'
       AND COALESCE(i.closed_at, i.updated_at) < $1 - b.archive_after_days::bigint * 86400000
     LIMIT 500`,
    [now],
  );
  for (const r of due) {
    await store.withItem(r.id, { kind: "system" }, async () => ({ set: { archived_at: now }, activity: [{ kind: "archive", data: { archived: true, automatic: true } }] })).catch(() => undefined);
  }
  return due.length;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An id from the URL, or a 404 (ids are uuids; anything else would be a database error). */
function uuid(v: string, what: string): string {
  if (!UUID.test(v)) throw new HttpError(404, `No such ${what}`);
  return v;
}

async function input<T>(c: { req: { json(): Promise<unknown> } }, schema: z.ZodType<T>): Promise<T> {
  const r = schema.safeParse(await c.req.json().catch(() => ({})));
  if (!r.success) throw new HttpError(400, z.prettifyError(r.error));
  return r.data;
}

export function boardExtraRoutes(deps: BoardExtraDeps): BoardRoutes {
  return (api: Hono<AuthEnv>, store: BoardStore) => {
    const userActor = (c: { get(k: "user"): { id: string } }) => ({ kind: "user" as const, userId: c.get("user").id });

    defineRoutes(api).post("/items/:id/deps", allow("user"), async (c) => {
      const id = uuid(c.req.param("id"), "card");
      const body = await input(c, z.object({ blockedBy: z.string().trim().min(3).max(30) }));
      const q = deps.db();
      const blocker = await idOfRef(q, body.blockedBy);
      if (blocker === id) throw new HttpError(400, "A card can't block itself");
      if (await wouldCycle(q, id, blocker)) throw new HttpError(400, `${body.blockedBy.toUpperCase()} already waits for this card, so it can't block it too`);
      const item = await store.withItem(id, userActor(c), async (tq) => {
        const added = await tq.query("INSERT INTO board_item_deps (item_id, blocked_by, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING item_id", [id, blocker, deps.now?.() ?? Date.now()]);
        return added.length ? { set: {}, activity: [{ kind: "dependency", data: { added: body.blockedBy.toUpperCase() } }] } : null;
      });
      return c.json({ item: await store.getItem(item.id) });
    });

    defineRoutes(api).delete("/items/:id/deps/:blocker", allow("user"), async (c) => {
      const id = uuid(c.req.param("id"), "card");
      const blocker = uuid(c.req.param("blocker"), "card");
      const [ref] = await deps.db().query<{ ref: string }>("SELECT b.key || '-' || i.number AS ref FROM board_items i JOIN boards b ON b.id = i.board_id WHERE i.id = $1", [blocker]);
      await store.withItem(id, userActor(c), async (tq) => {
        const gone = await tq.query("DELETE FROM board_item_deps WHERE item_id = $1 AND blocked_by = $2 RETURNING item_id", [id, blocker]);
        return gone.length ? { set: {}, activity: [{ kind: "dependency", data: { removed: ref?.ref ?? blocker } }] } : null;
      });
      return c.json({ item: await store.getItem(id) });
    });

    for (const [path, archived] of [["archive", true], ["unarchive", false]] as const) {
      defineRoutes(api).post(`/items/:id/${path}`, allow("user"), async (c) => {
        const id = uuid(c.req.param("id"), "card");
        await store.withItem(id, userActor(c), async (_q, row) => {
          if (!!row.archived_at === archived) return null;
          return { set: { archived_at: archived ? (deps.now?.() ?? Date.now()) : null }, activity: [{ kind: "archive", data: { archived } }] };
        });
        return c.json({ item: await store.getItem(id) });
      });
    }

    /** A board's archived cards, newest first (search by title or ref). */
    defineRoutes(api).get("/:key{[A-Za-z][A-Za-z0-9]{1,9}}/archived", allow("user"), async (c) => {
      const key = c.req.param("key").toUpperCase();
      const search = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 100);
      const rows = await deps.db().query<{ id: string; number: number; title: string; archived_at: number }>(
        `SELECT i.id, i.number, i.title, i.archived_at FROM board_items i JOIN boards b ON b.id = i.board_id
         WHERE b.key = $1 AND i.archived_at IS NOT NULL AND ($2 = '' OR lower(i.title) LIKE '%' || $2 || '%' OR lower(b.key || '-' || i.number) = $2)
         ORDER BY i.archived_at DESC LIMIT 200`,
        [key, search],
      );
      return c.json({ items: rows.map((r) => ({ id: r.id, ref: `${key}-${r.number}`, title: r.title, archivedAt: new Date(Number(r.archived_at)).toISOString() })) });
    });

    /** Admins: archive done cards after N days (null: never). */
    defineRoutes(api).put("/:key{[A-Za-z][A-Za-z0-9]{1,9}}/archive-policy", allow("admin"), async (c) => {
      if ((c.get("user") as { role?: string }).role !== "admin") throw new HttpError(403, "Only admins change a board's settings");
      const body = await input(c, z.object({ days: z.number().int().min(1).max(3650).nullable() }));
      const rows = await deps.db().query("UPDATE boards SET archive_after_days = $2 WHERE key = $1 RETURNING id", [c.req.param("key").toUpperCase(), body.days]);
      if (!rows.length) throw new HttpError(404, "No such board");
      return c.json({ archiveAfterDays: body.days });
    });

    /** A card thread's transcript: live while it exists, else the snapshot taken when it settled. */
    defineRoutes(api).get("/items/:id/links/:linkId/transcript", allow("user"), async (c) => {
      const id = uuid(c.req.param("id"), "card");
      const [link] = await deps.db().query<{ env: string | null; thread_id: string | null; kind: string }>(
        "SELECT env, thread_id, kind FROM board_item_links WHERE id = $1 AND item_id = $2",
        [uuid(c.req.param("linkId"), "thread on this card"), id],
      );
      if (!link || link.kind !== "thread" || !link.env || !link.thread_id) throw new HttpError(404, "No such thread on this card");
      try {
        return c.json(await readTranscript(deps, link.env, link.thread_id));
      } catch (e) {
        const [snap] = await deps.db().query<{ transcript: unknown; created_at: number }>("SELECT transcript, created_at FROM board_thread_snapshots WHERE env = $1 AND thread_id = $2", [link.env, link.thread_id]);
        if (!snap) throw new HttpError(e instanceof HttpError && e.status === 404 ? 404 : 503, `The thread can't be read right now (${(e as Error).message}), and no copy was kept.`);
        const t = (typeof snap.transcript === "string" ? JSON.parse(snap.transcript) : snap.transcript) as Transcript;
        return c.json({ ...t, live: false, takenAt: new Date(Number(snap.created_at)).toISOString() });
      }
    });
  };
}
