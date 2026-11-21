import { Hono } from "hono";
import { z } from "zod";
import { canSeeEnv, type AuthEnv } from "../auth.js";
import { LABEL_NAME, listEnvContainers } from "../docker.js";
import { envs } from "../envs.js";
import { hostUsage, RESOURCE_LIMITS, validateLimits, validateResources, type ResourceSettings } from "../resources.js";
import { settings } from "../settings.js";
import { type ResourceUsage } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, envParam, resourceMonitor, checkOrThrow } = deps;
  async function resourceUsage(visible: (env: string) => boolean): Promise<ResourceUsage> {
    const list = await listEnvContainers();
    const names = list.map((c) => c.Labels[LABEL_NAME]).filter((n): n is string => !!n && visible(n));
    return {
      host: hostUsage(),
      idleStopHours: settings.raw.resources.idleStopHours,
      envs: names.sort().map((name) => {
        const c = list.find((x) => x.Labels[LABEL_NAME] === name);
        const sample = resourceMonitor.sample(name);
        const running = c?.State === "running";
        return {
          name,
          running,
          ...(running && sample ? { cpuPercent: sample.cpuPercent, memoryBytes: sample.memoryBytes, memoryLimitBytes: sample.memoryLimitBytes, pids: sample.pids, sampledAt: sample.at } : {}),
          homeVolumeBytes: resourceMonitor.volumeSize(name),
          lastActiveAt: resourceMonitor.lastActive(name),
          idleStoppedAt: settings.env(name)?.idleStoppedAt,
        };
      }),
    };
  }

  const limitsSchema = z.object({
    memoryGb: z.number().min(RESOURCE_LIMITS.memoryGb.min).max(RESOURCE_LIMITS.memoryGb.max),
    cpus: z.number().min(RESOURCE_LIMITS.cpus.min).max(RESOURCE_LIMITS.cpus.max),
    pids: z.number().int().min(RESOURCE_LIMITS.pids.min).max(RESOURCE_LIMITS.pids.max),
  });

  const r = defineRoutes(api);
  r.get("/resources", allow("admin"), async (c) => c.json({ settings: settings.raw.resources, usage: await resourceUsage(() => true) }));
  /** Live usage of the environments the caller can see (host figures are for admins only). */

  r.get("/resources/usage", allow("user"), async (c) => {
    const user = c.get("user");
    const usage = await resourceUsage((env) => canSeeEnv(user, env));
    if (user.role !== "admin") usage.host = { cpus: 0, load: [0, 0, 0], memTotalBytes: 0, memAvailableBytes: 0 };
    return c.json(usage);
  });

  r.put("/resources", allow("admin"), async (c) => {
    const input = await body(c, z.object({ defaults: limitsSchema.partial().optional(), idleStopHours: z.number().min(0).max(RESOURCE_LIMITS.idleStopHours.max).optional() }));
    const cur = settings.raw.resources;
    const next: ResourceSettings = { defaults: { ...cur.defaults, ...input.defaults }, idleStopHours: input.idleStopHours ?? cur.idleStopHours };
    checkOrThrow(validateResources(next));
    await settings.update({ resources: next });
    let apply: Awaited<ReturnType<typeof envs.applyResources>> | { error: string };
    try {
      apply = await envs.applyResources();
    } catch (e) {
      apply = { error: `Saved, but containers weren't updated: ${(e as Error).message}` };
    }
    return c.json({ settings: settings.public(), apply });
  });
  /** One environment's own limits (null: the defaults) and whether the idle stop may stop it. */

  r.put("/envs/:name/resources", allow("admin"), async (c) => {
    const input = await body(c, z.object({ override: limitsSchema.partial().nullable().optional(), keepAwake: z.boolean().optional() }));
    if (input.override) checkOrThrow(validateLimits(input.override, "This environment's limits"));
    return c.json(await envs.setResources(envParam(c), input));
  });

}
