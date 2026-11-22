import { Hono, type Context } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { envs, HttpError } from "../envs.js";
import { HUB_NOT_SET_UP, mcpHub } from "../mcphub.js";
import { normalizeApiUrl, SANDBOX_ACCESS, sandboxActive, SANDBOX_SIZES, testSandboxKey, validateSandbox, type LiveSandbox, type SandboxSettings } from "../sandbox.js";
import { settings } from "../settings.js";
import { type SandboxSyncResult } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, checkOrThrow, limit } = deps;
  async function syncSandbox(): Promise<SandboxSyncResult> {
    try {
      return await envs.syncSandbox();
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
      return { synced: 0, applied: [], unchecked: [], outdated: [], failed: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
    }
  }

  const sandboxReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncSandbox() });

  const r = defineRoutes(api);
  r.put("/sandbox", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({
        enabled: z.boolean().optional(),
        access: z.enum(SANDBOX_ACCESS).optional(),
        /** Empty or missing: keep the saved key. */
        apiKey: z.string().max(500).optional(),
        apiUrl: z.string().max(300).optional(),
        maxSandboxes: limit("maxSandboxes").optional(),
        autoStopMinutes: limit("autoStopMinutes").optional(),
        maxCommandTimeoutSec: limit("maxCommandTimeoutSec").optional(),
        defaultSize: z.enum(SANDBOX_SIZES).optional(),
        maxSize: z.enum(SANDBOX_SIZES).optional(),
        defaultSnapshot: z.string().max(200).optional(),
        providerEnvironment: z.string().max(200).optional(),
      }),
    );
    const cur = settings.raw.sandbox;
    const next: SandboxSettings = {
      enabled: input.enabled ?? cur.enabled,
      access: input.access ?? cur.access,
      apiKey: input.apiKey?.trim() || cur.apiKey,
      apiUrl: input.apiUrl === undefined ? cur.apiUrl : normalizeApiUrl(input.apiUrl),
      maxSandboxes: input.maxSandboxes ?? cur.maxSandboxes,
      autoStopMinutes: input.autoStopMinutes ?? cur.autoStopMinutes,
      maxCommandTimeoutSec: input.maxCommandTimeoutSec ?? cur.maxCommandTimeoutSec,
      defaultSize: input.defaultSize ?? cur.defaultSize,
      maxSize: input.maxSize ?? cur.maxSize,
      defaultSnapshot: input.defaultSnapshot === undefined ? cur.defaultSnapshot : input.defaultSnapshot.trim(),
      providerEnvironment: input.providerEnvironment === undefined ? cur.providerEnvironment : input.providerEnvironment.trim(),
      updatedAt: Date.now(),
    };
    checkOrThrow(validateSandbox(next));
    // The key lives in the MCP hub, which serves the sandboxes.
    if (next.enabled && !mcpHub.configured) throw new HttpError(400, HUB_NOT_SET_UP);
    await settings.update({ sandbox: next });
    return sandboxReply(c);
  });
  /** Removes the key, which also turns cloud sandboxes off. */

  r.delete("/sandbox/key", allow("admin"), async (c) => {
    await settings.update({ sandbox: { ...settings.raw.sandbox, apiKey: "", enabled: false, updatedAt: Date.now() } });
    return sandboxReply(c);
  });

  r.post("/sandbox/sync", allow("admin"), sandboxReply);
  /**
   * Checks a key against the provider: a key typed in (not saved yet) at the
   * URL typed in, or the saved key at the saved URL. The saved key is never
   * sent to a URL that hasn't been saved with it.
   */

  r.post("/sandbox/test", allow("admin"), async (c) => {
    const input = await body(c, z.object({ apiKey: z.string().max(500).optional(), apiUrl: z.string().max(300).optional() }));
    const cur = settings.raw.sandbox;
    const typed = input.apiKey?.trim();
    const target = typed
      ? { apiKey: typed, apiUrl: input.apiUrl === undefined ? cur.apiUrl : normalizeApiUrl(input.apiUrl) }
      : { apiKey: cur.apiKey, apiUrl: cur.apiUrl };
    checkOrThrow(validateSandbox({ ...cur, ...target, enabled: false }));
    return c.json(await testSandboxKey(target));
  });

  /** Every sandbox T3 Manager created, in every environment (from the MCP hub). */

  r.get("/sandbox/live", allow("admin"), async (c) => {
    if (!sandboxActive(settings.raw.sandbox)) return c.json({ sandboxes: [] as LiveSandbox[] });
    return c.json(await mcpHub.route<{ sandboxes: LiveSandbox[] }>("sandbox", "sandboxes"));
  });
  /** The kill switch: stops and deletes one sandbox, whoever created it. */

  r.post("/sandbox/live/:id/terminate", allow("admin"), async (c) => {
    const id = c.req.param("id");
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new HttpError(400, "invalid sandbox id");
    return c.json(await mcpHub.route<{ terminated: string }>("sandbox", "terminate", { id }));
  });

}
