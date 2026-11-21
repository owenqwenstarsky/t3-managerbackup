/** The sandbox module's config, pushed by the dashboard (Settings → Cloud sandboxes). */
import { z } from "zod";

export const SIZE_NAMES = ["small", "default", "large", "xlarge"] as const;
export type Size = (typeof SIZE_NAMES)[number];
export const sizeRank = (s: Size) => SIZE_NAMES.indexOf(s);

const name = z.string().regex(/^[A-Za-z0-9._-]{1,120}$/);

export const sandboxConfigSchema = z
  .object({
    apiKey: z.string().min(1).max(512),
    /** undefined: the provider's public API. */
    apiUrl: z.url({ protocol: /^https?$/ }).optional(),
    maxSandboxes: z.number().int().min(1).max(20),
    /** Idle minutes before a sandbox stops (and with it, its disk is erased). */
    autoStopMinutes: z.number().int().min(5).max(120),
    maxCommandTimeoutSec: z.number().int().min(30).max(3600),
    /** Size when the agent doesn't pick one. Never above maxSize. */
    defaultSize: z.enum(SIZE_NAMES),
    /** Largest size agents may create. */
    maxSize: z.enum(SIZE_NAMES),
    /** Saved snapshot new sandboxes start from. */
    defaultSnapshot: name.optional(),
    /** Named provider environment (repos, secrets) to attach. undefined: none of the account's secrets. */
    providerEnvironment: name.optional(),
  })
  .refine((c) => sizeRank(c.defaultSize) <= sizeRank(c.maxSize), "defaultSize can't be above maxSize");

export type SandboxConfig = z.infer<typeof sandboxConfigSchema>;
