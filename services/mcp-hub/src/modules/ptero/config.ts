/** The ptero module's config, pushed by the dashboard (Settings → Pterodactyl). */
import { z } from "zod";
import { compileLinear } from "./regex.js";

export const SERVER_ID = /^[0-9a-f]{8}$/;
export const MODES = ["read-only", "full"] as const;
export type Mode = (typeof MODES)[number];

const serverEntry = z.object({
  /** The panel's short identifier (8 hex characters). The only thing put in URLs. */
  id: z.string().regex(SERVER_ID),
  uuid: z.string().max(64).optional(),
  name: z.string().min(1).max(200),
  mode: z.enum(MODES),
  /** Console line that means "started" (e.g. "Done \\("); state alone when unset. */
  readyPattern: z
    .string()
    .max(200)
    .optional()
    .refine((p) => p === undefined || compiles(p), "readyPattern isn't a valid regular expression without lookahead or backreferences"),
});

export const pteroConfigSchema = z.object({
  panelUrl: z
    .url({ protocol: /^https?$/ })
    .transform((u) => u.replace(/\/+$/, "").replace(/\/api(\/client)?$/, "")),
  apiKey: z.string().min(1).max(512),
  servers: z.array(serverEntry).max(200),
});

export type PteroConfig = z.infer<typeof pteroConfigSchema>;
export type ServerEntry = z.infer<typeof serverEntry>;

function compiles(p: string): boolean {
  try {
    compileLinear(p, "readyPattern");
    return true;
  } catch {
    return false;
  }
}

/**
 * One environment's access, pushed by the dashboard as state.envs[].scopes.ptero.
 * `base` applies to every server the admin listed ("inherit": the server's own
 * mode); `servers` overrides single servers and may grant more than the base
 * (e.g. full on a dev server while everything else is read-only).
 */
export const SCOPE_MODES = ["hidden", "read-only", "full"] as const;
export const pteroScopeSchema = z
  .object({
    base: z.enum(["inherit", "read-only", "hidden"]).default("inherit"),
    servers: z.record(z.string().regex(SERVER_ID), z.enum(SCOPE_MODES)).default({}),
  })
  .strict();
export type PteroScope = z.infer<typeof pteroScopeSchema>;

/** The servers one environment sees, with the modes it has on them. No scope: the admin's list as is. */
export function applyPteroScope(cfg: PteroConfig, raw: unknown): PteroConfig {
  if (raw === undefined || raw === null) return cfg;
  const scope = pteroScopeSchema.parse(raw);
  const servers: ServerEntry[] = [];
  for (const s of cfg.servers) {
    const mode = scope.servers[s.id] ?? (scope.base === "inherit" ? s.mode : scope.base);
    if (mode === "hidden") continue;
    servers.push({ ...s, mode });
  }
  return { ...cfg, servers };
}
