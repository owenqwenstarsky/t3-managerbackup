import { Hono } from "hono";
import { z } from "zod";
import { apiKeys, publicUserKey, userKeys } from "../apikeys.js";
import { type AuthEnv } from "../auth.js";
import { directory } from "../users.js";
import { HttpError } from "../envs.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, dropProxyKey } = deps;
  const keyInput = z.object({
    name: z.string().max(200),
    envs: z.union([z.literal("*"), z.array(z.string()).max(200)]),
    scopes: z.array(z.string().max(40)).max(40),
  });

  const keyPatch = keyInput.partial();

  // Management keys (admin).

  const r = defineRoutes(api);
  r.get("/api-keys", allow("admin"), (c) => c.json(apiKeys.list()));

  r.post("/api-keys", allow("admin"), async (c) => {
    const created = await apiKeys.create(await body(c, keyInput), c.get("user").id);
    if (typeof created === "string") throw new HttpError(400, created);
    return c.json(created, 201);
  });
  // Everyone's user keys (admin): static paths before /api-keys/:id.

  r.get("/api-keys/users", allow("admin"), (c) =>
    c.json(
      userKeys.all().map((k) => {
        const u = directory.user(k.userId);
        return publicUserKey(k, u ? { id: u.id, username: u.username, displayName: u.displayName } : undefined);
      }),
    ),
  );

  r.delete("/api-keys/users/:id", allow("admin"), async (c) => {
    const gone = await userKeys.revoke(c.req.param("id"), null, Date.now(), c.get("user").id);
    dropProxyKey(gone.proxyKey);
    return c.json({ ok: true });
  });

  r.patch("/api-keys/:id", allow("admin"), async (c) => {
    const updated = await apiKeys.update(c.req.param("id"), await body(c, keyPatch));
    if (typeof updated === "string") throw new HttpError(updated === "No such key" ? 404 : 400, updated);
    return c.json(updated);
  });

  r.delete("/api-keys/:id", allow("admin"), async (c) => {
    const gone = await apiKeys.revoke(c.req.param("id"), c.get("user").id);
    if (!gone) throw new HttpError(404, "No such key");
    dropProxyKey(gone.proxyKey);
    return c.json({ ok: true });
  });

  // Your own keys (every user).

  r.get("/me/api-keys", allow("user"), (c) => c.json(userKeys.of(c.get("user").id).map((k) => publicUserKey(k))));

  r.post("/me/api-keys", allow("user"), async (c) => {
    const u = c.get("user");
    return c.json(await userKeys.create(u.id, await body(c, keyInput), directory.envsOf(u.id)), 201);
  });

  r.patch("/me/api-keys/:id", allow("user"), async (c) => {
    const u = c.get("user");
    return c.json(await userKeys.update(c.req.param("id"), u.id, await body(c, keyPatch), directory.envsOf(u.id)));
  });

  r.delete("/me/api-keys/:id", allow("user"), async (c) => {
    const gone = await userKeys.revoke(c.req.param("id"), c.get("user").id);
    dropProxyKey(gone.proxyKey);
    return c.json({ ok: true });
  });

}
