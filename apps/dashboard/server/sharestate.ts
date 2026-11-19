/** Transactional share cleanup, also used by user and ownership changes. */
import type { Queryable } from "./db.js";
import { audit } from "./users.js";

export interface ShareSession { ownerEnv: string; sessionId: string }

/** Serialize share mutations with user/owner changes, including creates with no rows yet. */
export async function lockShares(q: Queryable): Promise<void> {
  await q.query("SELECT pg_advisory_xact_lock(731403)");
}

/** `where` is SQL supplied by callers, with parameters starting at $1. Caller holds a transaction. */
export async function endShares(
  q: Queryable, where: string, params: unknown[], reason: string, now = Date.now(), actor: string | null = null,
): Promise<ShareSession[]> {
  await lockShares(q);
  const pairs = await q.query<{ owner_env: string; recipient_user_id: string }>(
    `SELECT DISTINCT owner_env, recipient_user_id FROM thread_shares WHERE ${where}`, params,
  );
  const ended = await q.query<{ id: string }>(
    `UPDATE thread_shares SET ended_at = $${params.length + 1}, end_reason = $${params.length + 2}
     WHERE (${where}) AND ended_at IS NULL RETURNING id`, [...params, now, reason],
  );
  for (const { id } of ended) await audit(q, actor, "share.end", id, { reason });
  const sessions: ShareSession[] = [];
  for (const pair of pairs) {
    const rows = await q.query<{ session_id: string }>(
      `DELETE FROM share_connections c WHERE owner_env = $1 AND recipient_user_id = $2
       AND NOT EXISTS (SELECT 1 FROM thread_shares s WHERE s.owner_env = c.owner_env
         AND s.recipient_user_id = c.recipient_user_id AND s.ended_at IS NULL AND s.expires_at > $3)
       RETURNING session_id`, [pair.owner_env, pair.recipient_user_id, now],
    );
    for (const r of rows) sessions.push({ ownerEnv: pair.owner_env, sessionId: r.session_id });
  }
  return sessions;
}

export async function revokeShareSessions(
  sessions: ShareSession[],
  revoke: (env: string, sessionId: string) => Promise<void> = async (env, id) => (await import("./envs.js")).envs.revokeSession(env, id),
): Promise<void> {
  await Promise.all(sessions.map(async (s) => {
    try { await revoke(s.ownerEnv, s.sessionId); }
    catch { console.warn(`Thread share session cleanup failed for ${s.ownerEnv}`); }
  }));
}
