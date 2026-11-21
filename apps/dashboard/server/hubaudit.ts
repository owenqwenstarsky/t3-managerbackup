/**
 * Copies the MCP hub's audit log (what agents did through Pterodactyl and
 * cloud sandbox tools, plus admin and cleanup actions there) into the
 * dashboard's audit_log, so it survives the hub and can be browsed (Settings
 * → Agent activity). Rows are `hub.<action>` (e.g. hub.ptero_power,
 * hub.sandbox.create); the actor is the environment's owner at the time.
 *
 * The hub numbers entries; hub_audit_cursor remembers the last one read and
 * the hub log's epoch, so a hub that lost its log starts over from 1 without
 * entries being skipped or copied twice.
 */
import type { Db, Queryable } from "./db.js";
import type { HubAuditEntry } from "./mcphub.js";

export const HUB_AUDIT_EVERY_MS = 30_000;
const PAGE = 500;

export interface HubAuditDeps {
  db: () => Db;
  fetch: (after: number, limit: number) => Promise<{ epoch: string; head: number; entries: HubAuditEntry[] }>;
  ownerOf: (env: string) => string | undefined;
  configured: () => boolean;
  now?: () => number;
}

async function cursor(q: Queryable): Promise<{ epoch: string; seq: number } | undefined> {
  const rows = await q.query<{ epoch: string; seq: number }>("SELECT epoch, seq FROM hub_audit_cursor WHERE id = 1");
  return rows[0] ? { epoch: rows[0].epoch, seq: Number(rows[0].seq) } : undefined;
}

/** One pull: copies every new entry. Returns how many were copied. */
export async function pullHubAudit(deps: HubAuditDeps): Promise<number> {
  if (!deps.configured()) return 0;
  let copied = 0;
  for (let page = 0; page < 100; page++) {
    const cur = await cursor(deps.db());
    let after = cur?.seq ?? 0;
    let r = await deps.fetch(after, PAGE);
    // A new log (the hub's data was reset): read it from the start.
    if (cur && (r.epoch !== cur.epoch || r.head < cur.seq)) {
      after = 0;
      r = await deps.fetch(0, PAGE);
    }
    const entries = r.entries.filter((e) => e.seq > after);
    await deps.db().tx(async (q) => {
      for (const e of entries) {
        const actor = e.env ? (deps.ownerOf(e.env) ?? null) : null;
        await q.query("INSERT INTO audit_log (at, actor, action, target, detail) VALUES ($1, $2, $3, $4, $5)", [
          e.at,
          actor,
          `hub.${e.action}`.slice(0, 200),
          e.target ?? null,
          JSON.stringify({ env: e.env, module: e.module, by: e.by ?? "agent", outcome: e.outcome, error: e.error, args: e.detail, seq: e.seq }),
        ]);
      }
      const last = entries.length ? entries[entries.length - 1]!.seq : after;
      await q.query(
        "INSERT INTO hub_audit_cursor (id, epoch, seq) VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET epoch = EXCLUDED.epoch, seq = EXCLUDED.seq",
        [r.epoch, last],
      );
    });
    copied += entries.length;
    if (r.entries.length < PAGE) break;
  }
  return copied;
}

/** Pulls every 30 s while the dashboard runs. */
export function startHubAudit(deps: HubAuditDeps): () => void {
  let running = false;
  let warned = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await pullHubAudit(deps);
      warned = false;
    } catch (e) {
      // The hub may be restarting; say so once until it works again.
      if (!warned) console.warn(`Couldn't read the MCP hub's audit log: ${(e as Error).message}`);
      warned = true;
    } finally {
      running = false;
    }
  };
  void tick();
  const t = setInterval(() => void tick(), HUB_AUDIT_EVERY_MS);
  t.unref();
  return () => clearInterval(t);
}

export interface AgentActivityRow {
  id: number;
  at: number;
  action: string;
  target: string | null;
  env?: string;
  module?: string;
  by?: string;
  outcome?: string;
  error?: string;
  args?: Record<string, unknown>;
  actor: string | null;
}

/** Newest first; `before` pages back by row id. */
export async function agentActivity(
  q: Queryable,
  filter: { env?: string; module?: string; outcome?: "ok" | "error"; before?: number; limit?: number },
): Promise<AgentActivityRow[]> {
  const where = ["action LIKE 'hub.%'"];
  const params: unknown[] = [];
  if (filter.env) where.push(`detail->>'env' = $${params.push(filter.env)}`);
  if (filter.module) where.push(`detail->>'module' = $${params.push(filter.module)}`);
  if (filter.outcome) where.push(`detail->>'outcome' = $${params.push(filter.outcome)}`);
  if (filter.before) where.push(`id < $${params.push(filter.before)}`);
  const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
  const rows = await q.query<{ id: number; at: number; action: string; target: string | null; actor: string | null; detail: unknown }>(
    `SELECT id, at, action, target, actor, detail FROM audit_log WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ${limit}`,
    params,
  );
  return rows.map((r) => {
    const d = (typeof r.detail === "string" ? JSON.parse(r.detail) : r.detail) as Record<string, unknown> | null;
    return {
      id: Number(r.id),
      at: Number(r.at),
      action: r.action.replace(/^hub\./, ""),
      target: r.target,
      actor: r.actor,
      env: typeof d?.env === "string" ? d.env : undefined,
      module: typeof d?.module === "string" ? d.module : undefined,
      by: typeof d?.by === "string" ? d.by : undefined,
      outcome: typeof d?.outcome === "string" ? d.outcome : undefined,
      error: typeof d?.error === "string" ? d.error : undefined,
      args: d?.args && typeof d.args === "object" ? (d.args as Record<string, unknown>) : undefined,
    };
  });
}
