import { Hono } from "hono";
import { type AuthEnv } from "../auth.js";
import { db } from "../db.js";
import { directory } from "../users.js";
import { agentActivity } from "../hubaudit.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {

  const r = defineRoutes(api);
  r.get("/agent-activity", allow("admin"), async (c) => {
    const q = c.req.query();
    const before = q.before ? Number(q.before) : undefined;
    const limit = q.limit ? Number(q.limit) : undefined;
    const rows = await agentActivity(db(), {
      env: q.env && /^[a-z0-9][a-z0-9-]{0,62}$/.test(q.env) ? q.env : undefined,
      module: q.module && /^[a-z][a-z0-9-]{0,31}$/.test(q.module) ? q.module : undefined,
      outcome: q.outcome === "ok" || q.outcome === "error" ? q.outcome : undefined,
      before: before && Number.isFinite(before) ? before : undefined,
      limit: limit && Number.isFinite(limit) ? limit : undefined,
    });
    const names = new Map(directory.users().map((u) => [u.id, u.username]));
    return c.json({ rows: rows.map((r) => ({ ...r, actorName: r.actor ? names.get(r.actor) : undefined })) });
  });

}
