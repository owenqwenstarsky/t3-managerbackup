import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { users } from "../users.js";
import { getPolicy, usageFor } from "../limits.js";
import { recentUnpricedModels } from "../meter.js";
import { settings } from "../settings.js";
import { type UsersUsage } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { meter, body, adminOps } = deps;
  const r = defineRoutes(api);
  r.get("/limits", allow("admin"), async (c) => c.json(await getPolicy()));

  r.put("/limits", allow("admin"), async (c) => {
    const input = await body(c, z.object({ enabled: z.boolean(), fiveHourMicros: z.number().int().min(0).max(1e12).nullable(), weeklyMicros: z.number().int().min(0).max(1e12).nullable() }));
    return c.json(await adminOps.setLimitPolicy(input, c.get("user").id));
  });

  r.get("/users/usage", allow("admin"), async (c) => {
    const [list, policy, unpricedModels] = await Promise.all([usageFor("all"), getPolicy(), recentUnpricedModels(settings.raw.pricing)]);
    return c.json({ users: list, policy, unpricedModels, meter: meter.state() } satisfies UsersUsage);
  });

  r.get("/users/:id/usage", allow("admin"), async (c) => {
    const [one] = await usageFor([(await users.get(c.req.param("id"))).id]);
    return c.json(one);
  });
  /** Closes a user's windows; their next request opens fresh ones. */

  r.post("/users/:id/reset", allow("admin"), async (c) => {
    const { windows } = await body(c, z.object({ windows: z.array(z.enum(["5h", "week"])).min(1).max(2) }));
    return c.json(await adminOps.resetUser(c.req.param("id"), windows, c.get("user").id));
  });

}
