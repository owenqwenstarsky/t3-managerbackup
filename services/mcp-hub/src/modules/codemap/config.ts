/** What the dashboard pushes as state.modules.codemap: the tracked repos and their branch heads. No secrets. */
import { z } from "zod";
import { REPO_ID, SHA } from "./store.js";

const repoSchema = z.object({
  id: z.string().regex(REPO_ID),
  title: z.string().min(1).max(200),
  /** Normalized "host/owner/name" keys (see remote.ts). */
  remotes: z.array(z.string().min(3).max(500)).max(10),
  defaultBranch: z.string().min(1).max(255).optional(),
  /** The default branch's head at the dashboard's last check. */
  headSha: z.string().regex(SHA).optional(),
  headSeenAt: z.number().optional(),
  running: z.object({ targetSha: z.string().regex(SHA), startedAt: z.number() }).optional(),
});

export const codemapConfigSchema = z
  .object({ repos: z.array(repoSchema).max(50) })
  .refine((c) => new Set(c.repos.map((r) => r.id)).size === c.repos.length, { message: "repo ids must be unique" });

export type CodemapConfig = z.infer<typeof codemapConfigSchema>;
export type CodemapRepo = CodemapConfig["repos"][number];
