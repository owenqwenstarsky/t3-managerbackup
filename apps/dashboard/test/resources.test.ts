import { describe, expect, it, vi } from "vitest";
import {
  cpuPercent,
  currentLimits,
  DEFAULT_RESOURCES,
  effectiveLimits,
  hostConfigFor,
  liveUpdate,
  loadResources,
  memoryUsed,
  ResourceMonitor,
  type ContainerStats,
  type MonitorDeps,
  validateLimits,
  validateResources,
} from "../server/resources";

const GIB = 1024 ** 3;

describe("limits", () => {
  it("loads with no limits and no idle stop by default", () => {
    expect(loadResources(undefined)).toEqual(DEFAULT_RESOURCES);
    expect(loadResources({ defaults: { memoryGb: 8 } as never })).toEqual({ defaults: { memoryGb: 8, cpus: 0, pids: 0 }, idleStopHours: 0 });
  });

  it("validates", () => {
    expect(validateResources(DEFAULT_RESOURCES)).toBeNull();
    expect(validateResources({ defaults: { memoryGb: 8, cpus: 4, pids: 4096 }, idleStopHours: 12 })).toBeNull();
    expect(validateLimits({ memoryGb: 0.5 })).toMatch(/at least 1 GB/);
    expect(validateLimits({ pids: 10 })).toMatch(/at least 256/);
    expect(validateLimits({ pids: 300.5 })).toMatch(/whole number/);
    expect(validateLimits({ cpus: 0.25 })).toMatch(/0.5 CPUs/);
    expect(validateLimits({ cpus: -1 })).toMatch(/cpus must be/);
    expect(validateResources({ ...DEFAULT_RESOURCES, idleStopHours: 0.5 })).toMatch(/at least 1 hour/);
  });

  it("applies an environment's overrides on top of the defaults", () => {
    const r = { defaults: { memoryGb: 8, cpus: 4, pids: 4096 }, idleStopHours: 0 };
    expect(effectiveLimits(r, undefined)).toEqual(r.defaults);
    expect(effectiveLimits(r, { memoryGb: 16 })).toEqual({ memoryGb: 16, cpus: 4, pids: 4096 });
    expect(effectiveLimits(r, { cpus: 0 })).toEqual({ memoryGb: 8, cpus: 0, pids: 4096 });
  });

  it("turns limits into Docker's fields, leaving out the ones that are off", () => {
    expect(hostConfigFor({ memoryGb: 8, cpus: 2.5, pids: 4096 })).toEqual({ Memory: 8 * GIB, MemorySwap: 8 * GIB, NanoCpus: 2.5e9, PidsLimit: 4096 });
    expect(hostConfigFor({ memoryGb: 0, cpus: 0, pids: 0 })).toEqual({});
    expect(currentLimits({ Memory: 8 * GIB, NanoCpus: 2.5e9, PidsLimit: 4096 })).toEqual({ memoryGb: 8, cpus: 2.5, pids: 4096 });
    expect(currentLimits({ Memory: 0, NanoCpus: 0, PidsLimit: -1 })).toEqual({ memoryGb: 0, cpus: 0, pids: 0 });
  });

  it("updates running containers in place, except lifting memory and CPU limits", () => {
    const none = { memoryGb: 0, cpus: 0, pids: 0 };
    expect(liveUpdate(none, { memoryGb: 4, cpus: 2, pids: 1000 })).toEqual({
      body: { Memory: 4 * GIB, MemorySwap: 4 * GIB, NanoCpus: 2e9, PidsLimit: 1000 },
      needsRecreate: [],
    });
    expect(liveUpdate({ memoryGb: 4, cpus: 2, pids: 1000 }, none)).toEqual({ body: { PidsLimit: -1 }, needsRecreate: ["memoryGb", "cpus"] });
    expect(liveUpdate({ memoryGb: 4, cpus: 2, pids: 1000 }, { memoryGb: 4, cpus: 2, pids: 1000 })).toEqual({ body: {}, needsRecreate: [] });
  });
});

describe("telemetry", () => {
  it("computes CPU like docker stats (percent of one core)", () => {
    const s: ContainerStats = {
      cpu_stats: { cpu_usage: { total_usage: 3_000 }, system_cpu_usage: 20_000, online_cpus: 8 },
      precpu_stats: { cpu_usage: { total_usage: 1_000 }, system_cpu_usage: 10_000 },
    };
    expect(cpuPercent(s)).toBe(160);
    expect(cpuPercent({})).toBe(0);
  });

  it("leaves the droppable page cache out of memory use", () => {
    expect(memoryUsed({ memory_stats: { usage: 1000, stats: { inactive_file: 300 } } })).toBe(700);
    expect(memoryUsed({ memory_stats: { usage: 1000, stats: { cache: 1200 } } })).toBe(0);
  });
});

describe("idle stop", () => {
  const H = 3600_000;
  function setup(over: Partial<MonitorDeps> = {}, cpu = 0) {
    let now = 100 * H;
    const stopped: string[] = [];
    const deps: MonitorDeps = {
      running: async () => [
        { env: "alice", id: "c-alice", startedAt: 0 },
        { env: "bob", id: "c-bob", startedAt: 0 },
        { env: "mapper", id: "c-mapper", startedAt: 0 },
      ],
      stats: async () => ({
        cpu_stats: { cpu_usage: { total_usage: cpu }, system_cpu_usage: 100, online_cpus: 1 },
        precpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 0 },
        memory_stats: { usage: GIB, limit: 2 * GIB },
        pids_stats: { current: 42 },
      }),
      lastModelUse: async () => new Map([["bob", now - 2 * H]]),
      settings: () => ({ defaults: { memoryGb: 0, cpus: 0, pids: 0 }, idleStopHours: 8 }),
      exempt: (env) => env === "mapper",
      stop: vi.fn(async (env: string) => void stopped.push(env)),
      now: () => now,
      ...over,
    };
    return { m: new ResourceMonitor(deps), stopped, deps, advance: (ms: number) => (now += ms) };
  }

  it("stops environments with no model use, CPU or API calls for the idle time, never exempt ones", async () => {
    const { m, stopped } = setup();
    expect(await m.tick()).toEqual(["alice"]);
    expect(stopped).toEqual(["alice"]);
  });

  it("keeps environments busy on CPU or touched through the dashboard", async () => {
    const busy = setup({}, 50);
    expect(await busy.m.tick()).toEqual([]);
    expect(busy.m.sample("alice")).toMatchObject({ cpuPercent: 50, memoryBytes: GIB, pids: 42 });

    const touched = setup();
    touched.m.touch("alice");
    expect(await touched.m.tick()).toEqual([]);
    touched.advance(9 * H);
    // bob's model use is now 11 hours old too.
    touched.deps.lastModelUse = async () => new Map([["bob", 0]]);
    expect((await touched.m.tick()).sort()).toEqual(["alice", "bob"]);
  });

  it("does nothing while the idle stop is off, but still samples", async () => {
    const { m, stopped } = setup({ settings: () => ({ defaults: { memoryGb: 0, cpus: 0, pids: 0 }, idleStopHours: 0 }) });
    expect(await m.tick()).toEqual([]);
    expect(stopped).toEqual([]);
    expect(m.sample("bob")).toBeDefined();
  });

  it("counts a recent start as activity", async () => {
    const { m } = setup({ running: async () => [{ env: "alice", id: "c", startedAt: 99 * H }] });
    expect(await m.tick()).toEqual([]);
  });

  it("reads volume sizes at most every ten minutes", async () => {
    const volumeSizes = vi.fn(async () => new Map([["alice", 5 * GIB]]));
    const { m, advance } = setup({ volumeSizes });
    await m.tick();
    await m.tick();
    expect(volumeSizes).toHaveBeenCalledTimes(1);
    expect(m.volumeSize("alice")).toBe(5 * GIB);
    advance(11 * 60_000);
    await m.tick();
    expect(volumeSizes).toHaveBeenCalledTimes(2);
  });
});
