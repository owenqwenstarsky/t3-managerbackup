import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allocateEnvSubnet, createEnvContainer, docker, dockerOptions, ENV_CAPS, ENV_SECURITY_OPT, envNetworkName, ensureEnvNetwork, imageInfo, reconcileEnvNetworks, removeEnvContainer } from "../server/docker.js";

interface Net { Name: string; Id: string; Labels: Record<string,string>; IPAM: {Config:{Subnet:string}[]}; Containers: Record<string,unknown> }
let nets: Net[];
let env: Docker.ContainerInfo;
let gateway: Docker.ContainerInfo;
let attached: Record<string,unknown>;
let calls: string[];
beforeEach(() => {
  nets = []; calls = []; attached = {};
  env = {Id:"env-id",Names:["/t3-env-alice"],Labels:{"t3m.env":"1","t3m.name":"alice"},State:"running"} as Docker.ContainerInfo;
  gateway = {Id:"gateway-id",Labels:{"t3m.role":"gateway"}} as Docker.ContainerInfo;
  vi.spyOn(docker,"listNetworks").mockImplementation(async () => nets as Docker.NetworkInspectInfo[]);
  vi.spyOn(docker,"createNetwork").mockImplementation(async (opts) => {
    nets.push({...opts!, Id:opts!.Name!, Containers:{}} as Net);
    return {} as Docker.Network;
  });
  vi.spyOn(docker,"listContainers").mockImplementation(async (opts) => (opts?.filters as {label:string[]}).label.includes("t3m.role=gateway") ? [gateway] : [env]);
  vi.spyOn(docker,"getNetwork").mockImplementation((name) => {
    const net = nets.find((n)=>n.Id===name || n.Name===name)!;
    return {
      inspect:vi.fn(async()=>net),
      connect:vi.fn(async (opts) => { calls.push(`connect ${net.Name} ${opts.Container}`); net.Containers[opts.Container]={}; if (opts.Container===env.Id) attached[net.Name]={}; }),
      disconnect:vi.fn(async (opts) => { calls.push(`disconnect ${net.Name} ${opts.Container}`); delete net.Containers[opts.Container]; if (opts.Container===env.Id) delete attached[net.Name]; }),
      remove:vi.fn(async()=>{calls.push(`remove ${net.Name}`);nets=nets.filter((n)=>n!==net);}),
    } as unknown as Docker.Network;
  });
  vi.spyOn(docker,"getContainer").mockReturnValue({inspect:async()=>({NetworkSettings:{Networks:attached}}),stop:async()=>undefined,remove:async()=>{calls.push("remove container");}} as unknown as Docker.Container);
  vi.spyOn(docker,"createVolume").mockResolvedValue({} as Docker.Volume);
});
afterEach(()=>vi.restoreAllMocks());

describe("subnet allocation",()=>{
  it("chooses the next unoccupied /28 and skips larger overlaps",()=>{
    expect(allocateEnvSubnet("10.231.0.0/16",[])).toBe("10.231.0.0/28");
    expect(allocateEnvSubnet("10.231.0.0/16",["10.231.0.0/27","10.231.0.48/28"])).toBe("10.231.0.32/28");
    expect(allocateEnvSubnet("10.231.0.0/16",["10.232.0.0/16"])).toBe("10.231.0.0/28");
  });
  it("rejects malformed, unaligned, undersized and exhausted pools",()=>{
    for (const pool of ["no","10.231.0.1/16","256.0.0.0/16","10.0.0.0/29"]) expect(()=>allocateEnvSubnet(pool,[])).toThrow();
    expect(()=>allocateEnvSubnet("10.0.0.0/28",["10.0.0.0/28"])).toThrow("exhausted");
  });
  it("serializes allocations and keeps existing networks",async()=>{
    await Promise.all([ensureEnvNetwork("alice"),ensureEnvNetwork("bob"),ensureEnvNetwork("alice")]);
    expect(nets.map((n)=>n.IPAM.Config[0].Subnet)).toEqual(["10.231.0.0/28","10.231.0.16/28"]);
    expect(nets[0]).toMatchObject({Driver:"bridge",Labels:{"t3m.env":"1","t3m.name":"alice"}});
  });
});
it("supports the guard's TCP endpoint and a socket fallback",()=>{
  expect(dockerOptions("tcp://docker-guard:2375")).toEqual({host:"docker-guard",port:2375,protocol:"http"});
  expect(dockerOptions("")).toHaveProperty("socketPath");
  for(const host of ["https://host:2375","tcp://host","tcp://user@host:2375","tcp://host:2375/path"]) expect(()=>dockerOptions(host)).toThrow();
});
it("attaches the gateway before creating a hardened environment on its own network",async()=>{
  const create=vi.spyOn(docker,"createContainer").mockResolvedValue({} as Docker.Container);
  await createEnvContainer({name:"alice",image:"env:latest",hostname:"alice",env:{},limits:{Memory:1024}});
  expect(calls).toEqual([`connect ${envNetworkName("alice")} gateway-id`]);
  expect(vi.mocked(docker.getNetwork).mock.results[0].value.connect).toHaveBeenCalledWith({Container:"gateway-id",EndpointConfig:{Aliases:["t3m-gateway","proxy","dashboard","mcp-hub"]}});
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    Labels:{"t3m.env":"1","t3m.name":"alice"},
    NetworkingConfig:{EndpointsConfig:{"t3env-alice-net":{}}},
    HostConfig:expect.objectContaining({NetworkMode:"t3env-alice-net",CapDrop:["ALL"],CapAdd:ENV_CAPS,SecurityOpt:ENV_SECURITY_OPT,Memory:1024}),
  }));
  expect(JSON.stringify(create.mock.calls)).not.toContain("no-new-privileges");
});
it("creates an isolated hardened image probe and never starts it",async()=>{
  const remove=vi.fn(async()=>undefined);
  vi.spyOn(docker,"getImage").mockReturnValue({inspect:async()=>({Id:"probe-image"})} as Docker.Image);
  const create=vi.spyOn(docker,"createContainer").mockResolvedValue({getArchive:async()=>{throw new Error("missing");},remove} as unknown as Docker.Container);
  await imageInfo("probe:latest");
  expect(create).toHaveBeenCalledWith(expect.objectContaining({NetworkDisabled:true,Labels:{"t3m.probe":"1"},HostConfig:{CapDrop:["ALL"],CapAdd:ENV_CAPS,SecurityOpt:ENV_SECURITY_OPT}}));
  expect(remove).toHaveBeenCalledOnce();
});
it("attaches aliases and migrates the legacy network in order, idempotently",async()=>{
  nets.push({Name:"t3-net",Id:"legacy",Containers:{[env.Id]:{}},Labels:{},IPAM:{Config:[]}});
  attached["t3-net"]={};
  await reconcileEnvNetworks(["alice"]);
  expect(calls).toEqual(["connect t3env-alice-net gateway-id","connect t3env-alice-net env-id","disconnect t3-net env-id"]);
  calls=[];
  await reconcileEnvNetworks(["alice"]);
  expect(calls).toEqual([]);
  expect(nets.find((n)=>n.Name==="t3env-alice-net")?.Containers).toHaveProperty(gateway.Id);
});
it("surfaces failures and continues reconciling other environments",async()=>{
  vi.spyOn(docker,"getNetwork").mockImplementationOnce(()=>({inspect:async()=>{throw new Error("denied");}} as unknown as Docker.Network));
  await expect(reconcileEnvNetworks(["alice","bob"])).rejects.toThrow("denied");
  expect(nets.map((n)=>n.Name)).toEqual(["t3env-alice-net","t3env-bob-net"]);
  expect(calls).toContain("connect t3env-bob-net gateway-id");
});
it("deletes the container, disconnects the gateway, then removes the network",async()=>{
  await ensureEnvNetwork("alice"); nets[0].Containers[gateway.Id]={};
  await removeEnvContainer("alice",false);
  expect(calls).toEqual(["remove container","disconnect t3env-alice-net gateway-id","remove t3env-alice-net"]);
});
