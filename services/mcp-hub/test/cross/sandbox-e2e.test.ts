/**
 * The agents' side (images/t3-env/sandbox-mcp: Manager over HubClient)
 * against a real hub with an in-memory provider: what an agent sees when the
 * hub enforces the rules, and that file transfers use the signed URLs.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type SandboxConfig } from "../../../../images/t3-env/sandbox-mcp/src/config.js";
import { HubClient, hubCall } from "../../../../images/t3-env/sandbox-mcp/src/hubclient.js";
import { Manager } from "../../../../images/t3-env/sandbox-mcp/src/manager.js";
import { describeError } from "../../../../images/t3-env/sandbox-mcp/src/provider.js";
import { createHub, type Hub } from "../../src/app.js";
import { hashToken } from "../../src/auth.js";
import { createSandboxModule } from "../../src/modules/sandbox/index.js";
import { FakeProvider } from "../fake-sandbox.js";

let provider: FakeProvider;
let hub: Hub;
let hubSrv: Server;
let filesSrv: Server;
let hubUrl = "";
let filesUrl = "";
const stored = new Map<string, Buffer>();

async function listen(handler: Parameters<typeof createServer>[1]): Promise<[Server, string]> {
  const s = createServer(handler);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return [s, `http://127.0.0.1:${(s.address() as AddressInfo).port}`];
}

async function managerFor(token: string, session = "sess-a"): Promise<{ m: Manager; cfg: SandboxConfig }> {
  const access = { url: hubUrl, token };
  const cfg = parseConfig(await hubCall(access, "config", {}), access);
  return { cfg, m: new Manager({ loadConfig: () => cfg, clientFor: (c) => new HubClient(c), sessionId: session, pollMs: 10 }) };
}

beforeAll(async () => {
  // Stands in for the provider's signed URLs: PUT stores, GET returns.
  [filesSrv, filesUrl] = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.method === "PUT") {
      stored.set(req.url ?? "", Buffer.concat(chunks));
      res.writeHead(200).end();
    } else {
      const b = stored.get(req.url ?? "");
      if (!b) res.writeHead(404).end("missing");
      else res.writeHead(200).end(b);
    }
  });
  [hubSrv, hubUrl] = await listen((req, res) => void hub.agent(req, res));
});

beforeEach(() => {
  provider = new FakeProvider();
  provider.uploadUrl = async (id, p) => ({ url: `${filesUrl}/${id}${p}`, method: "PUT" });
  provider.downloadUrl = async (id, p) => ({ url: `${filesUrl}/${id}${p}`, method: "GET" });
  hub = createHub({ managementKey: "m", modules: [createSandboxModule({ clientFor: () => provider })], log: () => {} });
  hub.store.replace({
    modules: { sandbox: { apiKey: "boat_k", maxSandboxes: 1, autoStopMinutes: 15, maxCommandTimeoutSec: 600, defaultSize: "small", maxSize: "default", providerEnvironment: "ci" } },
    envs: [
      { name: "alice", tokenHash: hashToken("A"), modules: ["sandbox"] },
      { name: "bob", tokenHash: hashToken("B"), modules: ["sandbox"] },
      { name: "carol", tokenHash: hashToken("C"), modules: ["ptero"] },
    ],
  });
});

afterAll(() => {
  hubSrv.close();
  filesSrv.close();
});

describe("agent tools through the hub", () => {
  it("creates, lists, runs and deletes with the hub's labels and the admin's provider environment", async () => {
    const { m, cfg } = await managerFor("A");
    expect(cfg).toMatchObject({ envName: "alice", maxSandboxes: 1, autoStopMinutes: 15, maxSize: "default" });
    const r = await m.create({ name: "build" });
    expect(provider.creates[0]).toMatchObject({ labels: { "t3m-managed": "1", "t3m-env": "alice", "t3m-session": "sess-a" }, ttlSeconds: 900, environment: "ci" });
    expect((await m.list()).sandboxes.map((s) => [s.sandboxId, s.createdByThisSession])).toEqual([[r.sandboxId, true]]);
    const x = await m.exec({ sandboxId: r.sandboxId, command: "npm test" });
    expect(x.exitCode).toBe(0);
    await expect(m.create({})).rejects.toThrow(/limit is 1/);
    await m.remove(r.sandboxId);
    expect(provider.boxes.size).toBe(0);
  });

  it("shows another environment's refusal as text the agent can act on", async () => {
    const { m: alice } = await managerFor("A");
    const { sandboxId } = await alice.create({});
    const { m: bob } = await managerFor("B");
    const e = await bob.remove(sandboxId).catch((x: unknown) => x);
    expect(describeError(e)).toMatch(/doesn't belong to this environment/);
    expect(provider.boxes.has(sandboxId)).toBe(true);
    await expect(managerFor("C")).rejects.toThrow(/isn't allowed to use the Cloud sandboxes tools/);
    await expect(managerFor("nope")).rejects.toThrow(/token isn't valid/);
  });

  it("cleans up only its own session's sandboxes when the session ends", async () => {
    hub.store.replace({ ...hub.store.get(), modules: { sandbox: { ...(hub.store.get().modules.sandbox as object), maxSandboxes: 3 } } });
    const { m: a } = await managerFor("A", "sess-a");
    const { m: b } = await managerFor("A", "sess-b");
    const mine = await a.create({});
    const theirs = await b.create({});
    expect(await a.cleanup()).toEqual([mine.sandboxId]);
    expect([...provider.boxes.keys()]).toEqual([theirs.sandboxId]);
  });

  it("moves file contents through the signed URLs", async () => {
    const access = { url: hubUrl, token: "A" };
    const cfg = parseConfig(await hubCall(access, "config", {}), access);
    const client = new HubClient(cfg);
    const box = provider.add({ "t3m-managed": "1", "t3m-env": "alice" });
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-e2e-"));
    writeFileSync(path.join(dir, "in"), "bundle bytes");
    await client.upload(box.id, path.join(dir, "in"), "/tmp/t3m-upload-1.bundle");
    expect(stored.get(`/${box.id}/tmp/t3m-upload-1.bundle`)?.toString()).toBe("bundle bytes");
    await client.download(box.id, "/tmp/t3m-upload-1.bundle", path.join(dir, "out"));
    expect(readFileSync(path.join(dir, "out"), "utf8")).toBe("bundle bytes");
    await expect(client.download(box.id, "/etc/passwd", path.join(dir, "x"))).rejects.toThrow(/only be transferred under/);
  });

  it("says when the hub can't be reached", async () => {
    const client = new HubClient({ hub: { url: "http://127.0.0.1:1", token: "A" }, home: "/home/user", transferRoots: ["/tmp"], staging: "/tmp" });
    const e = await client.remove("sb-1").catch((x: unknown) => x);
    expect(describeError(e)).toMatch(/Couldn't reach the T3 Manager MCP hub/);
  });
});
