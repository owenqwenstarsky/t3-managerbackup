import { Hono } from "hono";
import { z } from "zod";
import { canSeeEnv, type AuthEnv } from "../auth.js";
import { envs, HttpError } from "../envs.js";
import { MAX_PTERO_SERVERS } from "../ptero.js";
import { allow, allowEnvOwner, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, adminOps, envParam } = deps;
  const r = defineRoutes(api);
  r.get("/envs", allow("user"), async (c) => {
    const user = c.get("user");
    return c.json((await envs.list()).filter((e) => canSeeEnv(user, e.name)));
  });

  r.post("/envs", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({
        name: z.string(),
        ownerId: z.string().uuid().optional(),
        tsAuthKey: z.string().optional(),
        features: z.object({ ptero: z.boolean().optional(), sandbox: z.boolean().optional() }).optional(),
        /** A worker for the review bot and code maps: no owner. */
        worker: z.boolean().optional(),
      }),
    );
    return c.json(await adminOps.createEnv(input, c.get("user").id), 201);
  });
  /** Gives an environment to a user (null: unassigned, admins only). */

  r.put("/envs/:name/owner", allow("admin"), async (c) => {
    const name = c.req.param("name");
    const { userId } = await body(c, z.object({ userId: z.string().uuid().nullable() }));
    return c.json(await envs.setOwner(name, userId, c.get("user").id));
  });
  /** Per-environment opt-ins: { ptero: true } for the Pterodactyl tools, { sandbox: true } for cloud sandboxes (when access is "selected"). */

  r.put("/envs/:name/features", allow("admin"), async (c) => {
    const input = await body(c, z.object({ ptero: z.boolean().optional(), sandbox: z.boolean().optional() }));
    return c.json(await envs.setFeatures(c.req.param("name"), input));
  });
  /** One environment's own Pterodactyl access; null goes back to the admin's server list as is. */

  r.put("/envs/:name/ptero-access", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({
        access: z
          .object({
            base: z.enum(["inherit", "read-only", "hidden"]),
            servers: z.record(z.string().regex(/^[0-9a-f]{8}$/, "Server ids are 8 hex characters"), z.enum(["hidden", "read-only", "full"])),
          })
          .nullable(),
      }),
    );
    if (input.access && Object.keys(input.access.servers).length > MAX_PTERO_SERVERS) throw new HttpError(400, `At most ${MAX_PTERO_SERVERS} servers`);
    return c.json(await envs.setPteroAccess(c.req.param("name"), input.access ?? undefined));
  });
  r.get("/envs/:name", allowEnvOwner(), async (c) => c.json(await envs.get(envParam(c))));

  r.post("/envs/:name/:action{start|stop|restart}", allowEnvOwner(), async (c) => {
    await adminOps.envAction(envParam(c), c.req.param("action") as "start" | "stop" | "restart");
    return c.json({ ok: true });
  });

  r.post("/envs/:name/update", allowEnvOwner(), async (c) => {
    const result=await envs.update(envParam(c));
    return c.json(result);
  });

  r.delete("/envs/:name", allow("admin"), async (c) => {
    await adminOps.removeEnv(c.req.param("name"), c.req.query("purge") === "1");
    return c.json({ ok: true });
  });

  r.get("/envs/:name/logs", allowEnvOwner(), async (c) => {
    // Docker reads a negative or fractional tail as "everything".
    const tail = Math.max(1, Math.min(Math.floor(Number(c.req.query("tail") ?? 300)) || 300, 5000));
    return c.text(await envs.logs(envParam(c), tail));
  });

  r.post("/envs/:name/pair", allowEnvOwner(), async (c) => {
    const opts = await body(c, z.object({ label: z.string().max(60).optional(), ttl: z.string().optional() }));
    return c.json(await envs.pair(envParam(c), opts));
  });

  r.get("/envs/:name/sessions", allowEnvOwner(), async (c) => c.json(await envs.sessions(envParam(c))));

  r.delete("/envs/:name/sessions/:id", allowEnvOwner(), async (c) => {
    await envs.revokeSession(envParam(c), c.req.param("id"));
    return c.json({ ok: true });
  });

}
