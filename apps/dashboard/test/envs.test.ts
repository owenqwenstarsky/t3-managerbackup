import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type Docker from "dockerode";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { docker as dockerClient } from "../server/docker.js";
import type { envs as envService } from "../server/envs.js";
import type { mcpHub as hubClient } from "../server/mcphub.js";
import type { proxy as proxyClient } from "../server/proxy.js";
import type { settings as store } from "../server/settings.js";

const dataDir = mkdtempSync(path.join(tmpdir(), "t3m-envs-"));
let docker: typeof dockerClient;
let envs: typeof envService;
let mcpHub: typeof hubClient;
let proxy: typeof proxyClient;
let settings: typeof store;
let testSettings: Awaited<ReturnType<typeof import("./helpers/settings.js")["settingsDatabase"]>>;
let containers: Map<string, Docker.ContainerInfo>;

beforeAll(async () => {
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("DOCKER_NETWORK", "t3-net");
  vi.stubEnv("PROXY_MANAGEMENT_PASSWORD", "");
  ({ docker } = await import("../server/docker.js"));
  ({ envs } = await import("../server/envs.js"));
  ({ mcpHub } = await import("../server/mcphub.js"));
  ({ proxy } = await import("../server/proxy.js"));
  ({ settings } = await import("../server/settings.js"));
  testSettings = await (await import("./helpers/settings.js")).settingsDatabase();
});

it("waits for an earlier hub push before sending a credential change", async () => {
  vi.spyOn(mcpHub, "configured", "get").mockReturnValue(true);
  const first = Promise.withResolvers<{ ok: boolean; envs: number }>();
  const sent = Promise.withResolvers<void>();
  const push = vi.spyOn(mcpHub, "pushState")
    .mockImplementationOnce(() => {
      sent.resolve();
      return first.promise;
    })
    .mockResolvedValue({ ok: true, envs: 0 });
  const original = settings.raw.ptero;
  await settings.update({ ptero: { ...original, enabled: true, apiKey: "test-key", panelUrl: "https://panel.example" } });
  try {
    const enable = envs.pushHubState();
    await sent.promise;
    await settings.update({ ptero: { ...original, enabled: false } });
    const disable = envs.pushHubState();
    await Promise.resolve();
    expect(push).toHaveBeenCalledOnce();
    first.resolve({ ok: true, envs: 0 });
    await Promise.all([enable, disable]);
    expect(push.mock.calls.map(([state]) => Object.keys(state.modules))).toEqual([["ptero"], []]);
  } finally {
    first.resolve({ ok: true, envs: 0 });
    await settings.update({ ptero: original });
  }
});

afterAll(async () => {
  await testSettings.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function fakeContainer(env: string, id: string, running = false) {
  const info = {
    Id: id,
    Names: [`/t3-env-${env}`],
    Labels: { "t3m.env": "1", "t3m.name": env },
    State: running ? "running" : "exited",
    Image: "t3-env:latest",
    Created: 1,
  } as Docker.ContainerInfo;
  containers.set(id, info);
  return {
    id,
    inspect: vi.fn(async () => ({
      Name: info.Names[0],
      State: { Running: info.State === "running", StartedAt: new Date(0).toISOString() },
      Config: { Hostname: env },
      Image: "image-id",
    })),
    rename: vi.fn(async ({ name }: { name: string }) => { info.Names = [`/${name}`]; }),
    stop: vi.fn(async () => { info.State = "exited"; }),
    start: vi.fn(async () => { info.State = "running"; }),
    restart: vi.fn(async () => { info.State = "running"; }),
    remove: vi.fn(async () => { containers.delete(id); }),
    putArchive: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  containers = new Map();
  vi.spyOn(docker, "listContainers").mockImplementation(async (opts) => {
    if ((opts?.filters as {label: string[]}).label.includes("t3m.role=gateway")) return [{Id:"gateway"} as Docker.ContainerInfo];
    const label = (opts?.filters as { label: string[] }).label.find((entry) => entry.startsWith("t3m.name="));
    return [...containers.values()].filter((c) => !label || label === `t3m.name=${c.Labels["t3m.name"]}`);
  });
  vi.spyOn(docker, "getImage").mockReturnValue({ inspect: async () => ({ Id: "image-id" }) } as Docker.Image);
  vi.spyOn(docker, "createVolume").mockResolvedValue({} as Docker.Volume);
  vi.spyOn(docker, "listNetworks").mockImplementation(async () => [...containers.values()].map((c) => ({Name:`t3env-${c.Labels["t3m.name"]}-net`}) as Docker.NetworkInspectInfo));
  vi.spyOn(docker, "createNetwork").mockResolvedValue({} as Docker.Network);
  vi.spyOn(docker, "getNetwork").mockReturnValue({ inspect: async () => ({ Containers: {gateway:{}} }), connect: async () => undefined, remove: async () => undefined } as unknown as Docker.Network);
});

afterEach(() => vi.restoreAllMocks());

describe("environment mutations", () => {
  it("audits creation after the new container starts", async()=>{
    let fresh:ReturnType<typeof fakeContainer>;
    vi.spyOn(docker,"createContainer").mockImplementation(async()=>{
      fresh=fakeContainer("created","new-id");
      return fresh as unknown as Docker.Container;
    });
    vi.spyOn(docker,"getContainer").mockImplementation(()=>fresh as unknown as Docker.Container);
    await expect(envs.create({name:"created"})).resolves.toMatchObject({containerId:"new-id"});
    expect(await testSettings.db.query("SELECT action FROM audit_log WHERE target='created' AND action='env.create'")).toHaveLength(1);
  });

  it("audits successful power actions", async()=>{
    const container=fakeContainer("power","power-id");
    vi.spyOn(docker,"getContainer").mockReturnValue(container as unknown as Docker.Container);
    for (const action of ["start","stop","restart"] as const) await envs.action("power",action);
    const rows=await testSettings.db.query<{action:string}>("SELECT action FROM audit_log WHERE target='power' ORDER BY id");
    expect(rows.map((r)=>r.action)).toEqual(["env.start","env.stop","env.restart"]);
  });

  it("retains a failed hub revocation for the next delete attempt", async () => {
    const original = fakeContainer("alpha", "old");
    vi.spyOn(docker, "getContainer").mockReturnValue(original as unknown as Docker.Container);
    vi.spyOn(mcpHub, "configured", "get").mockReturnValue(true);
    const push = vi.spyOn(mcpHub, "pushState").mockRejectedValueOnce(new Error("hub unavailable")).mockResolvedValue({ ok: true, envs: 0 });
    const ptero = settings.raw.ptero;
    await settings.update({ ptero: { ...ptero, enabled: true, apiKey: "test-key", panelUrl: "https://panel.example" } });
    await settings.setEnv("alpha", { createdAt: 0, mcpToken: "test-token", features: { ptero: true } });
    try {
      await expect(envs.remove("alpha", false)).rejects.toThrow("hub unavailable");
      expect(original.remove).not.toHaveBeenCalled();
      expect(settings.env("alpha")).toMatchObject({ mcpToken: "test-token", features: { ptero: false } });
      await envs.remove("alpha", false);
      expect(push.mock.calls.map(([state]) => state.envs)).toEqual([[], []]);
      expect(original.remove).toHaveBeenCalledOnce();
    } finally {
      await settings.deleteEnv("alpha");
      await settings.update({ ptero });
    }
  });

  it("preserves the environment if its proxy credential can't be revoked", async () => {
    const original = fakeContainer("alpha", "old");
    vi.spyOn(docker, "getContainer").mockReturnValue(original as unknown as Docker.Container);
    const revoke = vi.spyOn(proxy, "removeKey").mockRejectedValueOnce(new Error("proxy unavailable")).mockResolvedValue(undefined);
    await settings.setEnv("alpha", { createdAt: 0, proxyKey: "test-key" });
    try {
      await expect(envs.remove("alpha", false)).rejects.toThrow("proxy unavailable");
      expect(original.remove).not.toHaveBeenCalled();
      expect(settings.env("alpha")?.proxyKey).toBe("test-key");
      await envs.remove("alpha", false);
      expect(revoke).toHaveBeenCalledTimes(2);
      expect(original.remove).toHaveBeenCalledOnce();
      expect(settings.env("alpha")).toBeUndefined();
      expect(await testSettings.db.query("SELECT action FROM audit_log WHERE action='env.delete' AND target='alpha'")).not.toHaveLength(0);
    } finally {
      await settings.deleteEnv("alpha");
    }
  });

  it("updates without addressing another environment by its name", async () => {
    const original = fakeContainer("alpha", "old");
    const neighbor = fakeContainer("alpha-previous", "neighbor");
    const lookup = vi.spyOn(docker, "getContainer").mockImplementation((id) => {
      if (id === "old") return original as unknown as Docker.Container;
      if (id === "neighbor" || id === "t3-env-alpha-previous") return neighbor as unknown as Docker.Container;
      if (id === "fresh") return fresh as unknown as Docker.Container;
      throw new Error(`Unexpected container lookup: ${id}`);
    });
    let fresh: ReturnType<typeof fakeContainer>;
    vi.spyOn(docker, "createContainer").mockImplementation(async () => {
      fresh = fakeContainer("alpha", "fresh");
      return fresh as unknown as Docker.Container;
    });
    await expect(envs.update("alpha")).resolves.toMatchObject({ containerId: "fresh" });
    expect(lookup).not.toHaveBeenCalledWith("t3-env-alpha-previous");
    expect(neighbor.remove).not.toHaveBeenCalled();
    expect(original.remove).toHaveBeenCalledOnce();
    expect(await testSettings.db.query("SELECT action FROM audit_log WHERE action='env.update' AND target='alpha'")).toHaveLength(1);
  });

  it("restores the original when reading the replacement fails", async () => {
    const original = fakeContainer("alpha", "old");
    let fresh: ReturnType<typeof fakeContainer>;
    vi.spyOn(docker, "getContainer").mockImplementation((id) => (id === "old" ? original : fresh) as unknown as Docker.Container);
    vi.spyOn(docker, "createContainer").mockImplementation(async () => {
      fresh = fakeContainer("alpha", "fresh");
      fresh.inspect.mockRejectedValueOnce(new Error("inspect failed"));
      return fresh as unknown as Docker.Container;
    });
    await expect(envs.update("alpha")).rejects.toThrow("inspect failed");
    expect(containers.get("old")?.Names).toEqual(["/t3-env-alpha"]);
    expect(containers.has("fresh")).toBe(false);
    expect(original.remove).not.toHaveBeenCalled();
  });

  it("rejects conflicting mutations while the same environment is updating", async () => {
    const original = fakeContainer("alpha", "old");
    vi.spyOn(docker, "getContainer").mockReturnValue(original as unknown as Docker.Container);
    const reachedCreate = Promise.withResolvers<void>();
    const failCreate = Promise.withResolvers<Docker.Container>();
    vi.spyOn(docker, "createContainer").mockImplementation(() => {
      reachedCreate.resolve();
      return failCreate.promise;
    });
    const update = envs.update("alpha");
    await reachedCreate.promise;
    await expect(envs.remove("alpha", false)).rejects.toMatchObject({ status: 409 });
    await expect(envs.create({ name: "ALPHA" })).rejects.toMatchObject({ status: 409 });
    await expect(envs.setOwner("alpha", null, "admin")).rejects.toMatchObject({ status: 409 });
    failCreate.reject(new Error("create failed"));
    await expect(update).rejects.toThrow("create failed");
    expect(containers.get("old")?.Names).toEqual(["/t3-env-alpha"]);
  });
});

describe("recovering unfinished image updates", () => {
  const asBackup = (c: ReturnType<typeof fakeContainer>) => {
    containers.get(c.id)!.Names = [`/t3m-backup-${c.id}`];
    return c;
  };
  const route = (...cs: ReturnType<typeof fakeContainer>[]) =>
    vi.spyOn(docker, "getContainer").mockImplementation((id: string) => cs.find((c) => c.id === id) as unknown as Docker.Container);

  it("puts the old container back when no replacement exists", async () => {
    const old = asBackup(fakeContainer("alpha", "old"));
    route(old);
    await envs.recoverBackups();
    expect(old.rename).toHaveBeenCalledWith({ name: "t3-env-alpha" });
    expect(old.remove).not.toHaveBeenCalled();
  });

  it("removes the old container once the replacement is running", async () => {
    const old = asBackup(fakeContainer("alpha", "old"));
    const fresh = fakeContainer("alpha", "new", true);
    route(old, fresh);
    await envs.recoverBackups();
    expect(old.remove).toHaveBeenCalledOnce();
    expect(fresh.remove).not.toHaveBeenCalled();
  });

  it("keeps both when the replacement isn't running", async () => {
    const old = asBackup(fakeContainer("alpha", "old"));
    const fresh = fakeContainer("alpha", "new");
    route(old, fresh);
    await envs.recoverBackups();
    expect(old.remove).not.toHaveBeenCalled();
    expect(old.rename).not.toHaveBeenCalled();
  });
});
