import { Hono } from "hono";
import { z } from "zod";
import { cancelSignIn, signInStatus, startSignIn, submitCallback } from "../accounts.js";
import { type AuthEnv } from "../auth.js";
import { proxy } from "../proxy.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, adminOps } = deps;
  const r = defineRoutes(api);
  r.get("/accounts", allow("admin"), async (c) => c.json(await proxy.accounts()));

  r.get("/accounts/limits", allow("admin"), async (c) => c.json(await proxy.limits({ id: c.req.query("id") || undefined })));

  r.post("/accounts/limits/refresh", allow("admin"), async (c) => {
    const { id } = await body(c, z.object({ id: z.string().optional() }));
    return c.json(await proxy.limits({ refresh: true, id }));
  });

  r.post("/accounts/:name/disabled", allow("admin"), async (c) => {
    const { disabled } = await body(c, z.object({ disabled: z.boolean() }));
    await proxy.setAccountDisabled(c.req.param("name"), disabled);
    return c.json({ ok: true });
  });

  r.post("/accounts/:name/refresh", allow("admin"), async (c) => {
    await proxy.refreshAccount(c.req.param("name"));
    return c.json({ ok: true });
  });

  r.post("/accounts/:name/verify", allow("admin"), async (c) => c.json((await proxy.verifyAccount(c.req.param("name"))) ?? {}));

  r.delete("/accounts/:name", allow("admin"), async (c) => {
    await proxy.deleteAccount(c.req.param("name"));
    return c.json({ ok: true });
  });

  r.post("/accounts/cooldowns/reset", allow("admin"), async (c) => c.json(await proxy.resetAllCooldowns()));

  r.post("/accounts/:name/cooldown/reset", allow("admin"), async (c) => {
    await adminOps.resetAccountCooldown(c.req.param("name"));
    return c.json({ ok: true });
  });

  r.post("/accounts/:name/reset-credit", allow("admin"), async (c) => {
    const account = await adminOps.accountByName(c.req.param("name"));
    return c.json(await proxy.consumeResetCredit(account.id));
  });

  r.get("/routing", allow("admin"), async (c) => c.json(await proxy.routing()));

  r.put("/routing", allow("admin"), async (c) => {
    const { strategy } = await body(c, z.object({ strategy: z.enum(["round-robin", "fill-first", "weighted-round-robin"]) }));
    await proxy.setRoutingStrategy(strategy);
    return c.json({ ok: true });
  });

  r.post("/signin", allow("admin"), async (c) => {
    const { provider, mode } = await body(
      c,
      z.object({ provider: z.enum(["claude", "codex", "antigravity"]), mode: z.enum(["redirect", "device"]).optional() }),
    );
    return c.json(await startSignIn(provider, mode));
  });

  r.get("/signin/:mode{redirect|device}/:state", allow("admin"), async (c) =>
    c.json(await signInStatus(c.req.param("mode") as "redirect" | "device", c.req.param("state"))),
  );

  r.post("/signin/redirect/:state/callback", allow("admin"), async (c) => {
    const { pasted } = await body(c, z.object({ pasted: z.string().max(8000) }));
    await submitCallback(c.req.param("state"), pasted);
    return c.json({ ok: true });
  });

  r.delete("/signin/:mode{redirect|device}/:state", allow("admin"), async (c) => {
    await cancelSignIn(c.req.param("mode") as "redirect" | "device", c.req.param("state"));
    return c.json({ ok: true });
  });

}
