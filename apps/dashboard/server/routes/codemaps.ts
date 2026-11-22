import { Hono, type Context } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { BRANCH_NAME, CODEMAP_LIMITS, MAX_CODEMAP_REPOS, newWebhookSecret, publicCodemaps, repoIdFor, validateCloneUrl, type CodemapSettings, type HubMapList } from "../codemaps.js";
import { isPool } from "../workers.js";
import { envs, HttpError } from "../envs.js";
import { HUB_NOT_SET_UP, mcpHub } from "../mcphub.js";
import { settings } from "../settings.js";
import { type CodemapsReply, type CodemapView, type McpHubSyncResult } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, codemapRunner, syncHub } = deps;
  async function codemapsReply(c: Context, sync?: McpHubSyncResult) {
    const pub = publicCodemaps(settings.raw.codemaps);
    let hubError: string | undefined;
    if (mcpHub.configured && pub.repos.length) {
      try {
        const list = await mcpHub.route<HubMapList>("codemap", "list");
        const byId = new Map(list.repos.map((r) => [r.id, r.meta]));
        for (const r of pub.repos) r.meta = byId.get(r.id) ?? null;
      } catch (e) {
        hubError = (e as Error).message;
      }
    }
    return c.json({ codemaps: pub, mcpHubConfigured: mcpHub.configured, hubError, sync } satisfies CodemapsReply);
  }

  function codemapRepo(id: string) {
    const r = settings.raw.codemaps.repos.find((x) => x.id === id);
    if (!r) throw new HttpError(404, "No such repository");
    return r;
  }

  async function saveCodemaps(patch: Partial<CodemapSettings>): Promise<void> {
    await settings.update({ codemaps: { ...settings.raw.codemaps, ...patch, updatedAt: Date.now() } });
  }

  const intIn = ([lo, hi]: readonly [number, number]) => z.number().int().min(lo).max(hi);

  const r = defineRoutes(api);
  r.get("/codemaps", allow("admin"), (c) => codemapsReply(c));

  r.put("/codemaps", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({
        enabled: z.boolean().optional(),
        mapperEnv: z.string().max(63).optional(),
        model: z.object({ provider: z.string().trim().min(1).max(100), model: z.string().trim().min(1).max(200), fastMode: z.boolean() }).optional(),
        pollMinutes: intIn(CODEMAP_LIMITS.pollMinutes).optional(),
        debounceSeconds: intIn(CODEMAP_LIMITS.debounceSeconds).optional(),
        runTimeoutMinutes: intIn(CODEMAP_LIMITS.runTimeoutMinutes).optional(),
      }),
    );
    const cur = settings.raw.codemaps;
    const mapperEnv = input.mapperEnv === undefined ? cur.mapperEnv : input.mapperEnv.trim();
    if (mapperEnv && mapperEnv !== cur.mapperEnv && !isPool(mapperEnv) && !(await envs.list()).some((e) => e.name === mapperEnv)) {
      throw new HttpError(400, `No environment named ${mapperEnv}`);
    }
    const enabled = input.enabled ?? cur.enabled;
    if (enabled && !mcpHub.configured) throw new HttpError(400, HUB_NOT_SET_UP);
    if (enabled && !mapperEnv) throw new HttpError(400, "Pick the environment mapping runs happen in first");
    await saveCodemaps({
      enabled,
      mapperEnv,
      model: input.model ?? cur.model,
      pollMinutes: input.pollMinutes ?? cur.pollMinutes,
      debounceSeconds: input.debounceSeconds ?? cur.debounceSeconds,
      runTimeoutMinutes: input.runTimeoutMinutes ?? cur.runTimeoutMinutes,
      webhookSecret: cur.webhookSecret || newWebhookSecret(),
    });
    // Turning code maps on or off adds or removes the tools in every environment.
    const sync = enabled !== cur.enabled ? await syncHub() : undefined;
    if (enabled) codemapRunner.kick({ poll: true });
    return codemapsReply(c, sync);
  });

  r.post("/codemaps/webhook-secret", allow("admin"), async (c) => {
    await saveCodemaps({ webhookSecret: newWebhookSecret() });
    return codemapsReply(c);
  });

  r.post("/codemaps/repos", allow("admin"), async (c) => {
    const input = await body(c, z.object({ cloneUrl: z.string().max(500), title: z.string().max(200).optional(), defaultBranch: z.string().max(200).optional() }));
    const cur = settings.raw.codemaps;
    if (cur.repos.length >= MAX_CODEMAP_REPOS) throw new HttpError(400, `At most ${MAX_CODEMAP_REPOS} repositories can be tracked`);
    const checked = validateCloneUrl(input.cloneUrl);
    if ("error" in checked) throw new HttpError(400, checked.error);
    if (cur.repos.some((r) => r.remote === checked.remote)) throw new HttpError(409, "That repository is already tracked");
    const branch = input.defaultBranch?.trim() ?? "";
    if (branch && !BRANCH_NAME.test(branch)) throw new HttpError(400, "That isn't a valid branch name");
    const id = repoIdFor(checked.remote, new Set(cur.repos.map((r) => r.id)));
    // The hub refuses titles over 200 characters (and with them the whole state push).
    const title = (input.title?.trim() || checked.remote.split("/").slice(-1)[0] || id).slice(0, 200);
    await saveCodemaps({
      repos: [
        ...cur.repos,
        // forceNext: the first map starts right after the first poll, without the debounce.
        { id, title, cloneUrl: checked.url, remote: checked.remote, ...(branch ? { defaultBranch: branch } : {}), failures: 0, runs: [], forceNext: true, addedAt: Date.now() },
      ],
      webhookSecret: cur.webhookSecret || newWebhookSecret(),
    });
    await envs.pushHubState().catch((e) => console.warn(`MCP hub not updated: ${(e as Error).message}`));
    codemapRunner.kick({ repo: id });
    return codemapsReply(c);
  });

  r.patch("/codemaps/repos/:id", allow("admin"), async (c) => {
    const r = codemapRepo(c.req.param("id"));
    const input = await body(c, z.object({ title: z.string().trim().min(1).max(200).optional(), defaultBranch: z.string().max(200).optional() }));
    const branch = input.defaultBranch?.trim();
    if (branch && !BRANCH_NAME.test(branch)) throw new HttpError(400, "That isn't a valid branch name");
    await saveCodemaps({
      repos: settings.raw.codemaps.repos.map((x) =>
        x.id !== r.id ? x : { ...x, ...(input.title ? { title: input.title } : {}), ...(branch !== undefined ? { defaultBranch: branch || undefined, branch: branch || undefined } : {}) },
      ),
    });
    await envs.pushHubState().catch(() => undefined);
    if (branch !== undefined) codemapRunner.kick({ repo: r.id });
    return codemapsReply(c);
  });

  r.delete("/codemaps/repos/:id", allow("admin"), async (c) => {
    const r = codemapRepo(c.req.param("id"));
    await codemapRunner.cancel(r.id);
    // Delete the map while the hub still has a config naming the repo.
    if (mcpHub.configured) {
      await mcpHub.route("codemap", "delete", { repo: r.id }).catch((e) => console.warn(`Code map for ${r.id} not deleted from the hub: ${(e as Error).message}`));
    }
    await saveCodemaps({ repos: settings.raw.codemaps.repos.filter((x) => x.id !== r.id) });
    await envs.pushHubState().catch(() => undefined);
    return codemapsReply(c);
  });

  r.post("/codemaps/repos/:id/map", allow("admin"), async (c) => {
    const r = codemapRepo(c.req.param("id"));
    const input = await body(c, z.object({ rebuild: z.boolean().optional() }));
    if (!settings.raw.codemaps.enabled) throw new HttpError(409, "Turn code maps on first");
    if (r.run) throw new HttpError(409, "A mapping run is already going for this repository");
    await codemapRunner.mapNow(r.id, input.rebuild === true);
    return codemapsReply(c);
  });

  r.post("/codemaps/repos/:id/cancel", allow("admin"), async (c) => {
    await codemapRunner.cancel(codemapRepo(c.req.param("id")).id);
    return codemapsReply(c);
  });

  r.get("/codemaps/repos/:id/map", allow("admin"), async (c) => {
    const r = codemapRepo(c.req.param("id"));
    const rev = c.req.query("revision");
    const revision = rev ? Number(rev) : undefined;
    if (revision !== undefined && !(Number.isInteger(revision) && revision > 0)) throw new HttpError(400, "Invalid revision");
    return c.json(await mcpHub.route<CodemapView>("codemap", "get", { repo: r.id, ...(revision ? { revision } : {}) }));
  });

  r.post("/codemaps/repos/:id/rollback", allow("admin"), async (c) => {
    const r = codemapRepo(c.req.param("id"));
    const { revision } = await body(c, z.object({ revision: z.number().int().min(1) }));
    if (r.run) throw new HttpError(409, "Cancel the running map first");
    const res = await mcpHub.route<{ meta: { commit: string } }>("codemap", "rollback", { repo: r.id, revision });
    await saveCodemaps({ repos: settings.raw.codemaps.repos.map((x) => (x.id === r.id ? { ...x, mappedSha: res.meta.commit } : x)) });
    await envs.pushHubState().catch(() => undefined);
    return codemapsReply(c);
  });

}
