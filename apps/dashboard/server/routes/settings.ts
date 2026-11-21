import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { DEFAULT_PRICING } from "../pricing.js";
import { settings } from "../settings.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body } = deps;
  const priceRule = z.object({
    match: z.string().min(1).max(120),
    input: z.number().min(0),
    output: z.number().min(0),
    cacheRead: z.number().min(0),
    cacheWrite: z.number().min(0),
    note: z.string().max(200).optional(),
  });

  const r = defineRoutes(api);
  r.get("/settings", allow("admin"), (c) => c.json({ ...settings.public(), versions: settings.versions(), defaultPricing: DEFAULT_PRICING }));

  r.put("/settings", allow("admin"), async (c) => {
    const patch = await body(
      c,
      z.object({
        tsAuthKey: z.string().optional(),
        hostnamePrefix: z.string().regex(/^[a-z0-9-]{0,20}$/).optional(),
        image: z.string().min(1).max(200).optional(),
        pricing: z.array(priceRule).max(300).optional(),
      }),
    );
    await settings.update(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    return c.json(settings.public());
  });

}
