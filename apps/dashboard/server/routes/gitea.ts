import { Hono, type Context } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { envs, HttpError } from "../envs.js";
import { normalizeGiteaUrl, validateGiteaToken, type GiteaServer } from "../gitea.js";
import { audit } from "../users.js";
import { db } from "../db.js";
import { settings } from "../settings.js";
import { type GiteaSyncResult } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, checkOrThrow } = deps;
  async function syncGitea(): Promise<GiteaSyncResult> {
    try {
      return await envs.syncGitea();
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
      return { synced: 0, failed: [], checks: [], skipped: [], warnings: [], unchecked: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
    }
  }

  const giteaReply = async (c: Context) => {
    await deps.syncGit();
    return c.json({ settings: settings.public(), sync: await syncGitea() });
  };
  /** At most one default; with servers saved, there is always one. */

  function withOneDefault(servers: GiteaServer[], preferred?: string): GiteaServer[] {
    const def = preferred ?? servers.find((s) => s.isDefault)?.url ?? servers[0]?.url;
    return servers.map((s) => ({ ...s, isDefault: s.url === def }));
  }

  function findGitea(url: string): GiteaServer {
    const parsed = normalizeGiteaUrl(url);
    const key = "url" in parsed ? parsed.url : url;
    const existing = settings.raw.giteaServers.find((g) => g.url === key);
    if (!existing) throw new HttpError(404, `No Gitea server ${url} is set up`);
    return existing;
  }

  const r = defineRoutes(api);
  r.post("/gitea/servers", allow("admin"), async (c) => {
    const input = await body(c, z.object({ url: z.string(), token: z.string(), isDefault: z.boolean().optional() }));
    const parsed = normalizeGiteaUrl(input.url);
    if ("error" in parsed) throw new HttpError(400, parsed.error);
    const token = input.token.trim();
    checkOrThrow(validateGiteaToken(token));
    if (settings.raw.giteaServers.some((g) => g.url === parsed.url)) {
      throw new HttpError(409, `${parsed.url} is already set up. Change its token instead.`);
    }
    const servers = [...settings.raw.giteaServers, { url: parsed.url, token, updatedAt: Date.now() }];
    await settings.update({ giteaServers: withOneDefault(servers, input.isDefault ? parsed.url : undefined) });
    await audit(db(),c.get("user").id,"gitea.server.set",parsed.url,null);
    return giteaReply(c);
  });
  // The URL travels in the body: it contains slashes.

  r.put("/gitea/servers", allow("admin"), async (c) => {
    // token: omitted keeps the current one (to only change the default).
    const input = await body(c, z.object({ url: z.string(), token: z.string().optional(), isDefault: z.boolean().optional() }));
    const existing = findGitea(input.url);
    const token = input.token?.trim() || existing.token;
    checkOrThrow(validateGiteaToken(token));
    const servers = settings.raw.giteaServers.map((g) => (g.url === existing.url ? { ...g, token, updatedAt: Date.now() } : g));
    const others = servers.filter((g) => g.url !== existing.url);
    // Turning the default off hands it to another server, if there is one.
    const preferred = input.isDefault === true ? existing.url : input.isDefault === false && existing.isDefault ? others[0]?.url : undefined;
    await settings.update({ giteaServers: withOneDefault(servers, preferred) });
    await audit(db(),c.get("user").id,"gitea.server.set",existing.url,null);
    return giteaReply(c);
  });

  r.delete("/gitea/servers", allow("admin"), async (c) => {
    const existing = findGitea(c.req.query("url") ?? "");
    await settings.update({ giteaServers: withOneDefault(settings.raw.giteaServers.filter((g) => g.url !== existing.url)) });
    await audit(db(),c.get("user").id,"gitea.server.remove",existing.url,null);
    return giteaReply(c);
  });

  r.post("/gitea/sync", allow("admin"), giteaReply);

}
