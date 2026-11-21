import { Hono, type Context } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { HttpError } from "../envs.js";
import { HUB_NOT_SET_UP, mcpHub } from "../mcphub.js";
import { MAX_PTERO_SERVERS, normalizePanelUrl, PTERO_MODES, pteroHubConfig, pteroKeyWarning, validatePtero, type PteroSettings } from "../ptero.js";
import { settings } from "../settings.js";
import { type PanelServer, type PteroTestResult } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, checkOrThrow, syncHub } = deps;
  const pteroReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncHub() });

  const pteroServer = z.object({
    id: z.string().regex(/^[0-9a-f]{8}$/, "Server ids are 8 hex characters"),
    uuid: z.string().max(64).optional(),
    name: z.string().min(1).max(200),
    mode: z.enum(PTERO_MODES),
    readyPattern: z.string().max(200).optional(),
  });

  function pteroTarget(input: { apiKey?: string; panelUrl?: string }): PteroSettings {
    const cur = settings.raw.ptero;
    const typed = input.apiKey?.trim();
    const target: PteroSettings = typed
      ? { ...cur, apiKey: typed, panelUrl: input.panelUrl === undefined ? cur.panelUrl : normalizePanelUrl(input.panelUrl) }
      : { ...cur };
    if (!target.apiKey) throw new HttpError(400, "No API key saved");
    if (!target.panelUrl) throw new HttpError(400, "No panel URL saved");
    checkOrThrow(validatePtero({ ...target, enabled: false }));
    return target;
  }
  /** Checks the key, the allowlist's permissions and Wings reachability, from the hub's network. */

  const r = defineRoutes(api);
  r.put("/ptero", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({
        enabled: z.boolean().optional(),
        /** Empty or missing: keep the saved key. */
        apiKey: z.string().max(500).optional(),
        panelUrl: z.string().max(300).optional(),
        servers: z.array(pteroServer).max(MAX_PTERO_SERVERS).optional(),
      }),
    );
    const cur = settings.raw.ptero;
    const panelUrl = input.panelUrl === undefined ? cur.panelUrl : normalizePanelUrl(input.panelUrl);
    const typedKey = input.apiKey?.trim();
    // A key only works with the panel it came from: changing the URL needs the key again.
    if (!typedKey && cur.apiKey && panelUrl !== cur.panelUrl) throw new HttpError(400, "Enter the API key again when changing the panel URL");
    const next: PteroSettings = {
      enabled: input.enabled ?? cur.enabled,
      apiKey: typedKey || cur.apiKey,
      panelUrl,
      servers: (input.servers ?? cur.servers).map((s) => ({ ...s, name: s.name.trim(), readyPattern: s.readyPattern?.trim() || undefined })),
      updatedAt: Date.now(),
    };
    checkOrThrow(validatePtero(next));
    if (next.enabled && !mcpHub.configured) throw new HttpError(400, HUB_NOT_SET_UP);
    await settings.update({ ptero: next });
    return pteroReply(c);
  });
  /** Removes the key, which also turns the Pterodactyl tools off. */

  r.delete("/ptero/key", allow("admin"), async (c) => {
    await settings.update({ ptero: { ...settings.raw.ptero, apiKey: "", enabled: false, updatedAt: Date.now() } });
    return pteroReply(c);
  });

  r.post("/ptero/sync", allow("admin"), pteroReply);
  /** Settings to check: a typed key with the typed URL, or the saved key with the saved URL (never the saved key elsewhere). */

  r.post("/ptero/test", allow("admin"), async (c) => {
    const target = pteroTarget(await body(c, z.object({ apiKey: z.string().max(500).optional(), panelUrl: z.string().max(300).optional() })));
    if (!mcpHub.configured) return c.json({ ok: false, message: HUB_NOT_SET_UP, warnings: [] } satisfies PteroTestResult);
    try {
      const r = await mcpHub.test<PteroTestResult>("ptero", pteroHubConfig({ ...target, enabled: true }));
      const warn = pteroKeyWarning(target.apiKey);
      return c.json(warn ? { ...r, warnings: [warn, ...r.warnings] } : r);
    } catch (e) {
      return c.json({ ok: false, message: (e as Error).message, warnings: [] } satisfies PteroTestResult);
    }
  });
  /** Servers the saved (or typed) key can see, to build the allowlist. ?all=1: every server on the panel (admin keys). */

  r.post("/ptero/servers", allow("admin"), async (c) => {
    const input = await body(c, z.object({ apiKey: z.string().max(500).optional(), panelUrl: z.string().max(300).optional(), all: z.boolean().optional() }));
    const target = pteroTarget(input);
    const r = await mcpHub.route<{ servers: PanelServer[] }>("ptero", "servers", { all: input.all === true }, pteroHubConfig({ ...target, enabled: true }));
    return c.json(r);
  });

}
