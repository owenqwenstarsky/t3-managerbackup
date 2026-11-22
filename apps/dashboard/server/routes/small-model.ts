import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { config } from "../config.js";
import { SMALL_MODEL_LIMITS } from "../smallmodel.js";
import { modelKeys } from "../modelkeys.js";
import { HttpError } from "../envs.js";
import { settings } from "../settings.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, proxyKeyRegistry } = deps;
  const r = defineRoutes(api);
  r.get("/small-model", allow("admin"), (c) => c.json({ smallModel: settings.raw.smallModel }));

  r.put("/small-model", allow("admin"), async (c) => {
    const input = await body(c, z.object({ model: z.string().trim().max(SMALL_MODEL_LIMITS.model).regex(/^[^\s]*$/, "Model ids have no spaces") }));
    await settings.update({ smallModel: { ...settings.raw.smallModel, model: input.model } });
    return c.json({ smallModel: settings.raw.smallModel });
  });
  /** The pool's models, for the Small model picker: the proxy's /v1/models, asked with the admin's own model key. */

  r.get("/small-model/models", allow("admin"), async (c) => {
    if (!config.proxyManagementKey) throw new HttpError(503, "The model proxy isn't set up on this dashboard");
    const user = c.get("user");
    const key = await modelKeys.forUser(user.id);
    await proxyKeyRegistry.ensure(key, `dashboard:${user.username}`);
    let res: Response;
    try {
      res = await fetch(new URL("/v1/models", config.proxyUrl), { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new HttpError(502, `The model proxy couldn't be reached: ${(e as Error).message}`);
    }
    if (res.status === 401) proxyKeyRegistry.forget(key);
    if (!res.ok) throw new HttpError(502, `The model proxy couldn't list models (${res.status})`);
    const data = (await res.json().catch(() => ({}))) as { data?: { id?: unknown; owned_by?: unknown }[] };
    const models = (data.data ?? [])
      .filter((m): m is { id: string; owned_by?: unknown } => typeof m?.id === "string" && m.id !== "")
      .map((m) => ({ id: m.id, ownedBy: typeof m.owned_by === "string" ? m.owned_by : "" }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return c.json({ models });
  });

}
