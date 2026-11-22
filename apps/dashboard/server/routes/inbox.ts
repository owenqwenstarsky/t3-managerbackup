import { Hono } from "hono";
import type { AuthEnv } from "../auth.js";
import { allow, defineRoutes } from "../http/policy.js";
import { db } from "../db.js";
import { directory } from "../users.js";
import { groupInbox, type InboxRow } from "../inbox.js";

export async function readInbox(userId: string) {
  const me = { id: userId };
  const u = directory.user(me.id);
  const mine = await db().query<InboxRow>(
    `SELECT i.id, b.key || '-' || i.number AS ref, i.title, st.name AS status, st.category, i.plan_state, i.updated_at,
            r.verdict, r.state AS review_state,
            (SELECT count(*)::int FROM board_item_deps d JOIN board_items bi ON bi.id = d.blocked_by JOIN board_statuses bs ON bs.id = bi.status_id
              WHERE d.item_id = i.id AND bs.category <> 'done') AS blocked
     FROM board_items i JOIN boards b ON b.id = i.board_id JOIN board_statuses st ON st.id = i.status_id
     LEFT JOIN LATERAL (SELECT verdict, state FROM board_reviews WHERE item_id = i.id ORDER BY updated_at DESC LIMIT 1) r ON true
     WHERE i.archived_at IS NULL AND st.category <> 'done'
       AND (i.assignee_user_id = $1 OR (i.assignee_user_id IS NULL AND i.created_by = $1))
     ORDER BY i.updated_at DESC LIMIT 200`,
    [me.id],
  );
  const handle = u?.username?.toLowerCase();
  const mentions = handle
    ? await db().query<{ id: string; ref: string; title: string; body: string; at: number }>(
        `SELECT i.id, b.key || '-' || i.number AS ref, i.title, a.data->>'body' AS body, a.at
         FROM board_activity a JOIN board_items i ON i.id = a.item_id JOIN boards b ON b.id = i.board_id
         WHERE a.kind = 'comment' AND a.at > $1 AND lower(a.data->>'body') LIKE '%@' || $2 || '%' AND (a.actor_user_id IS NULL OR a.actor_user_id <> $3)
         ORDER BY a.at DESC LIMIT 50`,
        [Date.now() - 14 * 86_400_000, handle, me.id],
      )
    : [];
  return {
    ...groupInbox(mine),
    mentions: mentions.map((m) => ({ id: m.id, ref: m.ref, title: m.title, excerpt: (m.body ?? "").slice(0, 300), at: new Date(Number(m.at)).toISOString() })),
  };
}

export function registerRoutes(api: Hono<AuthEnv>): void {
  defineRoutes(api).get("/me/inbox", allow("user"), async (c) => c.json(await readInbox(c.get("user").id)));
}
