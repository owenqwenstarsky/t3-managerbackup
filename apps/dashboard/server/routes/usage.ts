import { Hono, type Context } from "hono";
import { type AuthEnv } from "../auth.js";
import { HttpError } from "../envs.js";
import { proxy } from "../proxy.js";
import { DIMS, events, summary, timeseries, windows, type UsageQuery } from "../usage.js";
import { type UsageDim } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { usageQueryFrom } = deps;
  function usageQuery(c: Context): UsageQuery {
    return usageQueryFrom(c.req.query());
  }

  const r = defineRoutes(api);
  r.get("/usage/summary", allow("admin"), async (c) => c.json(await summary(usageQuery(c))));

  r.get("/usage/timeseries", allow("admin"), async (c) => c.json(await timeseries(usageQuery(c))));

  r.get("/usage/windows", allow("admin"), async (c) => {
    const dim = (c.req.query("dim") ?? "account") as UsageDim;
    if (!DIMS.includes(dim)) throw new HttpError(400, "Unknown dimension");
    return c.json(await windows(dim));
  });

  r.get("/usage/events", allow("admin"), async (c) => c.json(await events(c.req.query())));

  r.get("/usage/live", allow("admin"), async (c) => c.json(await proxy.usage("live", {})));

  r.get("/usage/export.csv", allow("admin"), async (c) => {
    const res = await proxy.usageCsv(c.req.query());
    return new Response(res.body, {
      status: res.status,
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="t3-usage.csv"' },
    });
  });

}
