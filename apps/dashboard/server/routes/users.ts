import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { directory, publicUser, temporaryPassword, users } from "../users.js";
import { envs, HttpError } from "../envs.js";
import { type CreatedUser } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, adminOps } = deps;
  const roleSchema = z.enum(["admin", "user"]);

  const micros = z.number().int().min(0).max(1e12).nullable();

  const r = defineRoutes(api);
  r.get("/users", allow("admin"), async (c) => c.json(await users.list()));

  r.post("/users", allow("admin"), async (c) => {
    const input = await body(c, z.object({ username: z.string().max(100), displayName: z.string().max(200), role: roleSchema }));
    const temporary = temporaryPassword();
    const row = await users.create({ ...input, password: temporary, mustChangePassword: true }, c.get("user").id);
    return c.json({ user: publicUser(row), temporaryPassword: temporary } satisfies CreatedUser, 201);
  });

  r.patch("/users/:id", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({
        displayName: z.string().max(200).optional(),
        role: roleSchema.optional(),
        disabled: z.boolean().optional(),
        limits: z.object({ unlimited: z.boolean(), fiveHourMicros: micros, weeklyMicros: micros }).optional(),
      }),
    );
    const me = c.get("user");
    if (c.req.param("id") === me.id && (input.disabled || input.role === "user")) throw new HttpError(400, "You can't disable or demote yourself");
    const row = await users.update(c.req.param("id"), input, me.id);
    if (input.displayName !== undefined) void envs.syncGit().catch(() => undefined);
    return c.json(publicUser(row, directory.envsOf(row.id)));
  });
  /** Sets a new temporary password (shown once) and signs the user out everywhere. */

  r.post("/users/:id/password", allow("admin"), async (c) => {
    const row = await users.get(c.req.param("id"));
    const temporary = temporaryPassword();
    await users.setPassword(row.id, temporary, { temporary: true, actor: c.get("user").id });
    return c.json({ user: publicUser(await users.get(row.id), directory.envsOf(row.id)), temporaryPassword: temporary } satisfies CreatedUser);
  });

  r.delete("/users/:id", allow("admin"), async (c) => {
    if (c.req.param("id") === c.get("user").id) throw new HttpError(400, "You can't delete yourself");
    await adminOps.removeUser(c.req.param("id"), c.get("user").id);
    return c.json({ ok: true });
  });

}
