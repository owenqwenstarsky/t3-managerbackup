/**
 * How much of the shared host each environment may use, what it uses right
 * now, and stopping environments nobody is using.
 *
 * - **Limits** (Settings → Environment resources): memory, CPUs and processes
 *   per container, as a default with per-environment overrides. 0 means no
 *   limit. They're set when a container is created and changed in place on
 *   running ones (docker update); a limit that is removed applies at the next
 *   Update, because Docker can't lift some limits in place.
 * - **Telemetry**: every minute the monitor reads each running container's
 *   CPU, memory and process count (one `stats` call each), and the host's
 *   load and memory. Home volume sizes come from `docker system df`, at most
 *   every 10 minutes (it walks every volume).
 * - **Idle stop** (off by default): an environment with no model requests
 *   through the proxy, no CPU use above IDLE_CPU_PERCENT and no developer-API
 *   calls for `idleStopHours` is stopped and marked `idleStoppedAt`. Anything
 *   that reaches it through the dashboard (boards, code maps, the review bot,
 *   the developer API) starts it again first; someone can also start it from
 *   the Environments page. Environments marked "keep awake", the code map
 *   mapper and the review bot's environment are never stopped.
 */
import os from "node:os";

export interface ResourceLimits {
  /** GiB of RAM (no swap beyond it). 0: no limit. */
  memoryGb: number;
  /** CPUs (fractions allowed). 0: no limit. */
  cpus: number;
  /** Processes and threads. 0: no limit. */
  pids: number;
}

export interface ResourceSettings {
  defaults: ResourceLimits;
  /** Stop environments idle this many hours. 0: never. */
  idleStopHours: number;
}

/** One environment's overrides; a field left out uses the default. */
export type ResourceOverride = Partial<ResourceLimits>;

export const NO_LIMITS: ResourceLimits = { memoryGb: 0, cpus: 0, pids: 0 };
export const DEFAULT_RESOURCES: ResourceSettings = { defaults: NO_LIMITS, idleStopHours: 0 };

export const RESOURCE_LIMITS = {
  memoryGb: { min: 0, max: 1024 },
  cpus: { min: 0, max: 256 },
  pids: { min: 0, max: 1_000_000 },
  idleStopHours: { min: 0, max: 24 * 30 },
} as const;
/** Below this, a builds-and-agents box would struggle to even start T3 Code. */
export const MIN_MEMORY_GB = 1;
export const MIN_PIDS = 256;
/** CPU use (percent of one core) that counts as activity. */
export const IDLE_CPU_PERCENT = 5;
const GIB = 1024 ** 3;

export function loadResources(stored: Partial<ResourceSettings> | undefined): ResourceSettings {
  return {
    defaults: { ...NO_LIMITS, ...stored?.defaults },
    idleStopHours: stored?.idleStopHours ?? 0,
  };
}

/** An error message, or null. */
export function validateLimits(l: Partial<ResourceLimits>, what = "Limits"): string | null {
  for (const k of ["memoryGb", "cpus", "pids"] as const) {
    const v = l[k];
    if (v === undefined) continue;
    const lim = RESOURCE_LIMITS[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < lim.min || v > lim.max) return `${what}: ${k} must be from ${lim.min} to ${lim.max}`;
    if (k === "pids" && !Number.isInteger(v)) return `${what}: pids must be a whole number`;
  }
  if (l.memoryGb && l.memoryGb < MIN_MEMORY_GB) return `${what}: at least ${MIN_MEMORY_GB} GB of memory (or 0 for no limit)`;
  if (l.pids && l.pids < MIN_PIDS) return `${what}: at least ${MIN_PIDS} processes (or 0 for no limit)`;
  if (l.cpus && l.cpus < 0.5) return `${what}: at least 0.5 CPUs (or 0 for no limit)`;
  return null;
}

export function validateResources(r: ResourceSettings): string | null {
  const bad = validateLimits(r.defaults, "Defaults");
  if (bad) return bad;
  const h = r.idleStopHours;
  if (!Number.isFinite(h) || h < 0 || h > RESOURCE_LIMITS.idleStopHours.max) return `The idle time must be from 0 to ${RESOURCE_LIMITS.idleStopHours.max} hours`;
  if (h > 0 && h < 1) return "The idle time is at least 1 hour (or 0 for never)";
  return null;
}

export function effectiveLimits(r: ResourceSettings, override: ResourceOverride | undefined): ResourceLimits {
  return { ...r.defaults, ...Object.fromEntries(Object.entries(override ?? {}).filter(([, v]) => typeof v === "number")) };
}

/** Docker HostConfig fields for a new container. */
export function hostConfigFor(l: ResourceLimits): { Memory?: number; MemorySwap?: number; NanoCpus?: number; PidsLimit?: number } {
  return {
    ...(l.memoryGb ? { Memory: Math.round(l.memoryGb * GIB), MemorySwap: Math.round(l.memoryGb * GIB) } : {}),
    ...(l.cpus ? { NanoCpus: Math.round(l.cpus * 1e9) } : {}),
    ...(l.pids ? { PidsLimit: l.pids } : {}),
  };
}

/** What a running container has now (from inspect's HostConfig). */
export function currentLimits(hc: { Memory?: number; NanoCpus?: number; PidsLimit?: number | null } | undefined): ResourceLimits {
  return {
    memoryGb: hc?.Memory ? Math.round((hc.Memory / GIB) * 100) / 100 : 0,
    cpus: hc?.NanoCpus ? hc.NanoCpus / 1e9 : 0,
    pids: hc?.PidsLimit && hc.PidsLimit > 0 ? hc.PidsLimit : 0,
  };
}

/**
 * The body for `docker update` that moves a running container from `have` to
 * `want`, and the limits that can only be lifted by recreating it.
 */
export function liveUpdate(have: ResourceLimits, want: ResourceLimits): { body: Record<string, number>; needsRecreate: (keyof ResourceLimits)[] } {
  const body: Record<string, number> = {};
  const needsRecreate: (keyof ResourceLimits)[] = [];
  if (want.memoryGb !== have.memoryGb) {
    if (want.memoryGb) {
      body.Memory = Math.round(want.memoryGb * GIB);
      body.MemorySwap = body.Memory;
    } else needsRecreate.push("memoryGb");
  }
  if (want.cpus !== have.cpus) {
    if (want.cpus) body.NanoCpus = Math.round(want.cpus * 1e9);
    else needsRecreate.push("cpus");
  }
  if (want.pids !== have.pids) {
    // -1 lifts the process limit in place.
    body.PidsLimit = want.pids || -1;
  }
  return { body, needsRecreate };
}

// --- telemetry ---------------------------------------------------------------

export interface ContainerStats {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number; cache?: number } };
  pids_stats?: { current?: number };
}

/** CPU use as a percentage of one core (200 = two cores busy), as `docker stats` shows it. */
export function cpuPercent(s: ContainerStats): number {
  const cpu = (s.cpu_stats?.cpu_usage?.total_usage ?? 0) - (s.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const sys = (s.cpu_stats?.system_cpu_usage ?? 0) - (s.precpu_stats?.system_cpu_usage ?? 0);
  const cores = s.cpu_stats?.online_cpus || 1;
  if (cpu <= 0 || sys <= 0) return 0;
  return Math.round((cpu / sys) * cores * 1000) / 10;
}

/** Memory in use without the page cache the kernel can drop (what `docker stats` shows). */
export function memoryUsed(s: ContainerStats): number {
  const usage = s.memory_stats?.usage ?? 0;
  const cache = s.memory_stats?.stats?.inactive_file ?? s.memory_stats?.stats?.cache ?? 0;
  return Math.max(0, usage - cache);
}

export interface EnvUsageSample {
  at: number;
  cpuPercent: number;
  memoryBytes: number;
  /** The container's memory limit, or the host's memory without one. */
  memoryLimitBytes: number;
  pids: number;
}

export interface HostUsage {
  cpus: number;
  load: [number, number, number];
  memTotalBytes: number;
  memAvailableBytes: number;
}

export function hostUsage(): HostUsage {
  const [a, b, c] = os.loadavg();
  return { cpus: os.cpus().length, load: [a ?? 0, b ?? 0, c ?? 0], memTotalBytes: os.totalmem(), memAvailableBytes: os.freemem() };
}

// --- idle stop -----------------------------------------------------------------

export interface MonitorDeps {
  /** Running environment containers. */
  running: () => Promise<{ env: string; id: string; startedAt: number }[]>;
  stats: (containerId: string) => Promise<ContainerStats>;
  /** Last model request through the proxy per environment (ms), from usage_charges. */
  lastModelUse: () => Promise<Map<string, number>>;
  settings: () => ResourceSettings;
  /** Never stopped: keep-awake, the code map mapper, the review bot's environment. */
  exempt: (env: string) => boolean;
  stop: (env: string, idleSince: number) => Promise<void>;
  /** Home volume sizes, by environment (may be slow; the monitor caches it). */
  volumeSizes?: () => Promise<Map<string, number>>;
  now?: () => number;
  log?: (msg: string) => void;
}

export const SAMPLE_EVERY_MS = 60_000;
const VOLUME_EVERY_MS = 10 * 60_000;

export class ResourceMonitor {
  private runningCount = 0;
  private counts: Record<string, number> = {};
  observeContainers(states: string[]): void {
    this.counts = {};
    for (const state of states) this.counts[state] = (this.counts[state] ?? 0) + 1;
  }
  containerCounts(): Record<string, number> { return { ...this.counts, running: this.runningCount }; }
  private readonly samples = new Map<string, EnvUsageSample>();
  /** Last time each environment showed activity the monitor saw (CPU or an API call). */
  private readonly activeAt = new Map<string, number>();
  private volumes: { at: number; sizes: Map<string, number> } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly now: () => number;

  constructor(private readonly deps: MonitorDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), SAMPLE_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Something used the environment through the dashboard (a thread, a board action). */
  touch(env: string): void {
    this.activeAt.set(env, this.now());
  }

  sample(env: string): EnvUsageSample | undefined {
    return this.samples.get(env);
  }

  volumeSize(env: string): number | undefined {
    return this.volumes?.sizes.get(env);
  }

  lastActive(env: string): number | undefined {
    return this.activeAt.get(env);
  }

  /** One pass: sample every running environment, then stop the idle ones. Returns the ones it stopped. */
  async tick(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const now = this.now();
      const envs = await this.deps.running();
      this.runningCount = envs.length;
      const live = new Set(envs.map((e) => e.env));
      for (const env of [...this.samples.keys()]) if (!live.has(env)) this.samples.delete(env);
      const hostMem = os.totalmem();
      await Promise.all(
        envs.map(async (e) => {
          try {
            const s = await this.deps.stats(e.id);
            const cpu = cpuPercent(s);
            this.samples.set(e.env, {
              at: now,
              cpuPercent: cpu,
              memoryBytes: memoryUsed(s),
              memoryLimitBytes: s.memory_stats?.limit && s.memory_stats.limit < hostMem * 4 ? s.memory_stats.limit : hostMem,
              pids: s.pids_stats?.current ?? 0,
            });
            if (cpu >= IDLE_CPU_PERCENT) this.activeAt.set(e.env, now);
          } catch {
            // stopped between the list and the stats call
          }
        }),
      );
      if (this.deps.volumeSizes && (!this.volumes || now - this.volumes.at > VOLUME_EVERY_MS)) {
        const sizes = await this.deps.volumeSizes().catch(() => undefined);
        if (sizes) this.volumes = { at: now, sizes };
      }
      return await this.stopIdle(envs, now);
    } finally {
      this.running = false;
    }
  }

  private async stopIdle(envs: { env: string; id: string; startedAt: number }[], now: number): Promise<string[]> {
    const hours = this.deps.settings().idleStopHours;
    if (!hours) return [];
    const limit = hours * 3600_000;
    const candidates = envs.filter((e) => !this.deps.exempt(e.env));
    if (!candidates.length) return [];
    const models = await this.deps.lastModelUse();
    const stopped: string[] = [];
    for (const e of candidates) {
      const last = Math.max(e.startedAt || 0, models.get(e.env) ?? 0, this.activeAt.get(e.env) ?? 0);
      if (now - last < limit) continue;
      try {
        await this.deps.stop(e.env, last);
        stopped.push(e.env);
        this.samples.delete(e.env);
        this.deps.log?.(`Stopped ${e.env}: idle since ${new Date(last).toISOString()}`);
      } catch (err) {
        this.deps.log?.(`Couldn't stop idle ${e.env}: ${(err as Error).message}`);
      }
    }
    return stopped;
  }
}
