import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { directory, selfUser, users, verifyPassword } from "../users.js";
import { usageFor, withoutMoney } from "../limits.js";
import { myShares, stopShare } from "../shares.js";
import { HttpError } from "../envs.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, sessionInfoFor } = deps;
  const r = defineRoutes(api);
  r.get("/me", allow("user"), (c) => {
    const u = c.get("user");
    return c.json(selfUser(u.row, directory.envsOf(u.id)));
  });

  r.post("/me/password", allow("user"), async (c) => {
    const u = c.get("user");
    const input = await body(c, z.object({ current: z.string().max(500).optional(), password: z.string().max(500) }));
    // A temporary password was just typed to sign in; otherwise confirm the current one.
    if (!u.mustChangePassword && !(await verifyPassword(input.current ?? "", u.row.password_hash))) {
      await new Promise((r) => setTimeout(r, 600));
      throw new HttpError(400, "The current password is wrong");
    }
    // Also covers the forced change, where the form doesn't send the temporary password.
    if (await verifyPassword(input.password, u.row.password_hash)) throw new HttpError(400, "Choose a password that differs from the current one");
    await users.setPassword(u.id, input.password, { temporary: false, actor: u.id, keepSession: u.sessionId, expectedHash: u.row.password_hash });
    return c.json(await sessionInfoFor(u.id));
  });

  /** Your own limits: percentages and reset times (admins also see dollars). */

  r.get("/me/usage", allow("user"), async (c) => {
    const u = c.get("user");
    const [mine] = await usageFor([u.id]);
    return c.json(u.role === "admin" ? mine : withoutMoney(mine));
  });

  r.get("/me/shares", allow("user"), async (c) => c.json(await myShares(c.get("user").id)));
  // Card watches: wake a card's thread when someone else changes the card (every board store shares these deps).

  r.post("/me/shares/:id/stop", allow("user"), async (c) => {
    await stopShare(c.req.param("id"), c.get("user"));
    return c.json({ ok: true });
  });
}
