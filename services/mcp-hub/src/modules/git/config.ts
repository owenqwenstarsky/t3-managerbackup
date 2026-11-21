import { z } from "zod";

const httpUrl = z.url().refine((s) => {
  const url = new URL(s);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, "expected an HTTP(S) URL without credentials, query or fragment");

export const gitConfigSchema = z.object({
  hosts: z.array(z.object({
    host: z.string().min(1).refine((s) => {
      try {
        if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/.test(s)) return false;
        const u = new URL(`https://${s}`);
        return u.pathname === "/" && !u.username && !u.password && !u.search && !u.hash;
      } catch { return false; }
    }, "expected a lowercase host or host:port"),
    scheme: z.enum(["https", "http"]),
    auth: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("token"), username: z.string().optional(), token: z.string().min(1) }),
      z.object({ kind: z.literal("github-app"), appId: z.string().min(1), installationId: z.string().regex(/^\d+$/), privateKey: z.string().min(1), apiUrl: httpUrl.optional() }),
    ]),
  })),
  gitea: z.array(z.object({ id: z.string().regex(/^[0-9a-f]{12}$/), url: httpUrl.refine((s) => !s.endsWith("/"), "no trailing slash"), token: z.string().min(1) })),
  protectedBranches: z.array(z.string().min(1)),
  defaultAllow: z.array(z.string()),
});

export type GitConfig = z.infer<typeof gitConfigSchema>;
export type GitHost = GitConfig["hosts"][number];
export type GiteaServer = GitConfig["gitea"][number];

const scopeSchema = z.object({ repos: z.array(z.string()) });
export function applyGitScope(config: GitConfig, scope: unknown): GitConfig {
  if (scope === undefined) return config;
  const parsed = scopeSchema.safeParse(scope);
  return { ...config, defaultAllow: parsed.success ? parsed.data.repos : [] };
}

export function repoAllowed(config: GitConfig, repo: string): boolean {
  return config.defaultAllow.some((glob) => {
    const pattern = glob.toLowerCase();
    return pattern === "*" || pattern === repo || (pattern.endsWith("/*") && !pattern.slice(0, -2).includes("*") && repo.startsWith(pattern.slice(0, -1)));
  });
}
