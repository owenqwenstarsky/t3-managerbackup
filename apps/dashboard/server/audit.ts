import type { Queryable } from "./db.js";
import { HttpError } from "./httperror.js";

export interface AuditFilters { before?: number; limit?: number; action?: string; actor?: string; target?: string; from?: number; to?: number }
export async function readAudit(q: Queryable, input: AuditFilters) {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400,"Limit must be between 1 and 200");
  const params: unknown[] = [];
  const where: string[] = [];
  const add=(sql:string,value:unknown)=>{ params.push(value); where.push(sql.replace("?",`$${params.length}`)); };
  for (const key of ["before","from","to"] as const) if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || input[key]! < 0)) throw new HttpError(400,`Invalid ${key}`);
  if (input.before !== undefined) add("a.id < ?",input.before);
  // LIKE metacharacters are literal user input, not a wildcard language.
  const escape=(v:string)=>v.replace(/[\\%_]/g,"\\$&");
  if (input.action) add("a.action LIKE ?",escape(input.action)+"%");
  if (input.actor === "system") where.push("a.actor IS NULL");
  else if (input.actor) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.actor)) throw new HttpError(400,"Invalid actor");
    add("a.actor = ?::uuid",input.actor);
  }
  if (input.target) add("a.target ILIKE ?","%"+escape(input.target)+"%");
  if (input.from !== undefined) add("a.at >= ?",input.from);
  if (input.to !== undefined) add("a.at <= ?",input.to);
  if (input.from !== undefined && input.to !== undefined && input.from > input.to) throw new HttpError(400,"From must be before to");
  params.push(limit+1);
  const rows=await q.query<{id:number; at:number; actor:string|null; username:string|null; action:string; target:string|null; detail:unknown}>(
    `SELECT a.*,u.username FROM audit_log a LEFT JOIN users u ON u.id=a.actor ${where.length ? "WHERE "+where.join(" AND ") : ""} ORDER BY a.id DESC LIMIT $${params.length}`,params);
  const more=rows.length>limit;
  const entries=rows.slice(0,limit).map((r)=>({id:Number(r.id),at:Number(r.at),actor:r.actor ? {id:r.actor,username:r.username ?? "Deleted user"}:null,action:r.action,target:r.target,detail:r.detail}));
  return {entries,next:more ? entries.at(-1)!.id : null};
}
export async function pruneAudit(q: Queryable, retentionDays: number, now=Date.now(), signal?:AbortSignal): Promise<number> {
  if (retentionDays===0) return 0;
  if (!Number.isInteger(retentionDays) || retentionDays<0 || retentionDays>3650) throw new Error("Invalid audit retention");
  let total=0;
  while (!signal?.aborted) {
    const rows=await q.query("DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE at < $1 ORDER BY id LIMIT 5000) RETURNING id",[now-retentionDays*86400_000]);
    total+=rows.length;
    if (rows.length<5000) break;
  }
  return total;
}
