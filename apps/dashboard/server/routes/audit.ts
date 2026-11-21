import type { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth.js";
import { readAudit } from "../audit.js";
import { db } from "../db.js";
import { allow, defineRoutes } from "../http/policy.js";
import { settings } from "../settings.js";
import type { AppRuntime } from "../runtime/context.js";

export function registerRoutes(api:Hono<AuthEnv>,deps:AppRuntime):void {
  const r=defineRoutes(api);
  r.get("/audit",allow("admin"),async(c)=>{
    const query=c.req.query();
    const number=(key:string)=>query[key]===undefined ? undefined : Number(query[key]);
    return c.json(await readAudit(db(),{before:number("before"),limit:number("limit"),action:query.action,actor:query.actor,target:query.target,from:number("from"),to:number("to")}));
  });
  r.get("/audit/settings",allow("admin"),(c)=>c.json(settings.raw.audit));
  r.put("/audit/settings",allow("admin"),async(c)=>{
    const value=await deps.body(c,z.object({retentionDays:z.number().int().min(0).max(3650)}));
    await settings.update("audit",{audit:value},{actor:c.get("user").id});
    return c.json(settings.raw.audit);
  });
}
