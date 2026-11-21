/**
 * The sandbox module through the hub's HTTP API, against an in-memory
 * provider: the hub, not the environment, decides which sandboxes an
 * environment may see and change, and how big and long-lived they are.
 */
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHub, type Hub } from "../src/app.js";
import { AuditLog, summarizeArgs } from "../src/audit.js";
import { hashToken } from "../src/auth.js";
import { createSandboxModule } from "../src/modules/sandbox/index.js";
import { type CreateParams, ProviderError, type SandboxClient, type SandboxInfo } from "../src/modules/sandbox/provider.js";

const SECRET = "mgmt";
const ALICE = "tok-alice";
const BOB = "tok-bob";
const CAROL = "tok-carol";

class FakeProvider implements SandboxClient {
  boxes = new Map<string, SandboxInfo>();
  creates: CreateParams[] = [];
  extends: { id: string; ttl: number }[] = [];
  runs: { id: string; command: string; timeout: number }[] = [];
  gets = 0;
  private n = 0;

  add(labels: Record<string, string>, state = "ready"): SandboxInfo {
    const s: SandboxInfo = { id: `sb-${++this.n}`, name: "x", state, labels, size: "small", cpu: 2, memory: 4, disk: 51, createdAt: new Date(this.n * 1000).toISOString() };
    this.boxes.set(s.id, s);
    return s;
  }
  async create(p: CreateParams) {
    this.creates.push(p);
    return this.add(p.labels);
  }
  async list(labels: Record<string, string>) {
    return [...this.boxes.values()].filter((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v));
  }
  async get(id: string) {
    this.gets++;
    const s = this.boxes.get(id);
    if (!s) throw new ProviderError(404, "sandbox_not_found", "no such sandbox");
    return s;
  }
  async remove(id: string) {
    this.boxes.delete(id);
  }
  async extend(id: string, ttl: number) {
    this.extends.push({ id, ttl });
  }
  async run(id: string, command: string, timeout: number) {
    this.runs.push({ id, command, timeout });
    return { exitCode: 0, output: "ok" };
  }
  async startCommand() {
    return "7";
  }
  async commandExitCode() {
    return 0;
  }
  async stopCommand() {}
  async uploadUrl(id: string, p: string) {
    return { url: `https://signed.example/up/${id}${p}`, method: "PUT" };
  }
  async downloadUrl(id: string, p: string) {
    return { url: `https://signed.example/down/${id}${p}`, method: "GET" };
  }
  async fileInfo() {
    return { size: 3, isDir: false };
  }
  async check() {}
}

const config = (over: Record<string, unknown> = {}) => ({
  apiKey: "boat_secret_key",
  maxSandboxes: 2,
  autoStopMinutes: 20,
  maxCommandTimeoutSec: 900,
  defaultSize: "small",
  maxSize: "default",
  ...over,
});

let provider: FakeProvider;
let hub: Hub;
let agentSrv: Server;
let adminSrv: Server;
let agentUrl = "";
let adminUrl = "";

async function listen(handler: (req: never, res: never) => Promise<void>): Promise<[Server, string]> {
  const s = createServer((req, res) => void handler(req as never, res as never));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return [s, `http://127.0.0.1:${(s.address() as AddressInfo).port}`];
}

async function admin(method: string, p: string, body?: unknown) {
  const res = await fetch(`${adminUrl}${p}`, {
    method,
    headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function api(route: string, body: Record<string, unknown> = {}, token = ALICE) {
  const res = await fetch(`${agentUrl}/api/sandbox/${route}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function push(cfg = config(), envs = [
  { name: "alice", tokenHash: hashToken(ALICE), modules: ["sandbox"] },
  { name: "bob", tokenHash: hashToken(BOB), modules: ["sandbox"] },
  { name: "carol", tokenHash: hashToken(CAROL), modules: [] as string[] },
]) {
  const r = await admin("PUT", "/admin/state", { publicUrl: agentUrl, modules: { sandbox: cfg }, envs });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  [agentSrv, agentUrl] = await listen((req, res) => hub.agent(req, res));
  [adminSrv, adminUrl] = await listen((req, res) => hub.admin(req, res));
});

beforeEach(async () => {
  provider = new FakeProvider();
  hub = createHub({
    dataDir: mkdtempSync(path.join(tmpdir(), "t3m-hub-sb-")),
    managementKey: SECRET,
    modules: [createSandboxModule({ clientFor: () => provider, sweepMs: 60_000 })],
    log: () => {},
  });
  await push();
});

afterEach(async () => {
  await hub.close();
});

afterAll(async () => {
  await new Promise<void>((r) => agentSrv.close(() => r()));
  await new Promise<void>((r) => adminSrv.close(() => r()));
});

describe("environment API", () => {
  it("gives the helper its limits and the environment's name, never the key", async () => {
    const r = await api("config");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ envName: "alice", maxSandboxes: 2, autoStopMinutes: 20, defaultSize: "small", maxSize: "default", home: "/home/user" });
    expect(JSON.stringify(r.json)).not.toContain("boat_secret_key");
  });

  it("refuses bad tokens and environments without the module", async () => {
    expect((await api("config", {}, "nope")).status).toBe(401);
    const r = await api("config", {}, CAROL);
    expect(r.status).toBe(403);
    expect(r.json.error).toMatch(/isn't allowed/);
    expect((await api("nope")).status).toBe(404);
  });

  it("labels what it creates with the caller's environment, whatever the request says", async () => {
    const r = await api("create", { session: "s-1", size: "small", envVars: { A: "1" }, labels: { "t3m-env": "bob" } });
    expect(r.status).toBe(200);
    const p = provider.creates[0]!;
    expect(p.labels).toEqual({ "t3m-managed": "1", "t3m-env": "alice", "t3m-session": "s-1" });
    expect(p.ttlSeconds).toBe(20 * 60);
    expect(p.environment).toBeUndefined();
  });

  it("enforces the size limit and the per-environment cap, counting only live sandboxes of this environment", async () => {
    expect((await api("create", { session: "s", size: "large" })).json.error).toMatch(/above this environment's limit, default/);
    provider.add({ "t3m-managed": "1", "t3m-env": "bob" });
    provider.add({ "t3m-managed": "1", "t3m-env": "alice" }, "stopped");
    expect((await api("create", { session: "s" })).status).toBe(200);
    expect((await api("create", { session: "s" })).status).toBe(200);
    const third = await api("create", { session: "s" });
    expect(third.status).toBe(400);
    expect(third.json.error).toMatch(/limit is 2/);
    // The stopped one was swept on the way.
    expect([...provider.boxes.values()].some((s) => s.state === "stopped")).toBe(false);
  });

  it("never lets one environment see or touch another's sandboxes", async () => {
    const bobs = provider.add({ "t3m-managed": "1", "t3m-env": "bob" });
    provider.add({ other: "1" });
    expect(((await api("list")).json.sandboxes as unknown[]).length).toBe(0);
    for (const [route, extra] of [
      ["get", {}],
      ["remove", {}],
      ["extend", {}],
      ["run", { command: "id" }],
      ["start", { command: "id" }],
      ["status", { processId: "7" }],
      ["uploadUrl", { path: "/tmp/x" }],
      ["downloadUrl", { path: "/tmp/x" }],
    ] as const) {
      const r = await api(route, { id: bobs.id, ...extra });
      expect(r.status, route).toBe(400);
      expect(r.json.error, route).toMatch(/doesn't belong to this environment/);
    }
    expect(provider.boxes.has(bobs.id)).toBe(true);
    expect(((await api("list", {}, BOB)).json.sandboxes as unknown[]).length).toBe(1);
  });

  it("uses the admin's auto-stop time and caps short commands", async () => {
    const { json } = await api("create", { session: "s" });
    const sid = (json.sandbox as SandboxInfo).id;
    await api("extend", { id: sid, ttlSeconds: 999_999 });
    expect(provider.extends.at(-1)).toEqual({ id: sid, ttl: 1200 });
    await api("run", { id: sid, command: "true", timeoutSec: 3600 });
    expect(provider.runs.at(-1)!.timeout).toBe(600);
  });

  it("signs transfer URLs only under the home and /tmp", async () => {
    const { json } = await api("create", { session: "s" });
    const sid = (json.sandbox as SandboxInfo).id;
    expect((await api("uploadUrl", { id: sid, path: "/tmp/t3m-upload-1.bundle" })).json).toEqual({ url: `https://signed.example/up/${sid}/tmp/t3m-upload-1.bundle`, method: "PUT" });
    for (const p of ["/etc/passwd", "/tmp/../etc/shadow", "relative", "/home/user"]) {
      const r = await api("downloadUrl", { id: sid, path: p });
      expect(r.status, p).toBe(400);
    }
  });

  it("remembers who owns a sandbox while a command is polled", async () => {
    const { json } = await api("create", { session: "s" });
    const sid = (json.sandbox as SandboxInfo).id;
    const before = provider.gets;
    for (let i = 0; i < 5; i++) await api("status", { id: sid, processId: "7" });
    expect(provider.gets).toBe(before);
  });

  it("lists one session's sandboxes for cleanup", async () => {
    await api("create", { session: "s-1" });
    await api("create", { session: "s-2" });
    const r = await api("list", { session: "s-1" });
    expect((r.json.sandboxes as SandboxInfo[]).map((s) => s.labels["t3m-session"])).toEqual(["s-1"]);
  });
});

describe("audit log", () => {
  it("records creates, commands and deletes, and the dashboard reads them by sequence", async () => {
    const { json } = await api("create", { session: "s", name: "build", envVars: { TOKEN: "secret" } });
    const sid = (json.sandbox as SandboxInfo).id;
    await api("start", { id: sid, command: "npm test" });
    await api("remove", { id: sid });
    await api("create", { session: "s", size: "xlarge" });
    const r = await admin("GET", "/admin/audit?after=0");
    expect(r.status).toBe(200);
    const entries = r.json.entries as { seq: number; env: string; action: string; target?: string; outcome: string; detail?: Record<string, unknown> }[];
    expect(entries.map((e) => [e.env, e.action, e.outcome])).toEqual([
      ["alice", "sandbox.create", "ok"],
      ["alice", "sandbox.exec", "ok"],
      ["alice", "sandbox.delete", "ok"],
      ["alice", "sandbox.create", "error"],
    ]);
    expect(entries[1]!.detail).toEqual({ command: "npm test" });
    expect(JSON.stringify(entries)).not.toContain("secret");
    expect(r.json.head).toBe(entries.at(-1)!.seq);
    const later = await admin("GET", `/admin/audit?after=${entries[1]!.seq}`);
    expect((later.json.entries as unknown[]).length).toBe(2);
    expect(later.json.epoch).toBe(r.json.epoch);
  });

  it("keeps entries and the epoch across a restart", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-audit-"));
    const a = new AuditLog(dir);
    a.record({ module: "ptero", action: "ptero_power", outcome: "ok", env: "alice" });
    a.record({ module: "ptero", action: "ptero_delete", outcome: "error", env: "alice", error: "nope" });
    const b = new AuditLog(dir);
    expect(b.epoch).toBe(a.epoch);
    expect(b.since(0).entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(b.record({ module: "x", action: "y", outcome: "ok" }).seq).toBe(3);
    expect(new AuditLog(mkdtempSync(path.join(tmpdir(), "t3m-audit-"))).epoch).not.toBe(a.epoch);
  });

  it("summarizes arguments without secrets or file contents", () => {
    expect(
      summarizeArgs({ server: "lobby", path: "/a.yml", content: "x".repeat(5000), password: "hunter2", nested: { apiKey: "k", n: 1 }, long: "y".repeat(400) }),
    ).toEqual({ server: "lobby", path: "/a.yml", content: "[5000 chars]", password: "[redacted]", nested: { apiKey: "[redacted]", n: 1 }, long: `${"y".repeat(300)}… (400 chars)` });
  });
});

describe("admin", () => {
  it("lists every managed sandbox and can terminate any of them", async () => {
    await api("create", { session: "s" });
    const bobs = provider.add({ "t3m-managed": "1", "t3m-env": "bob", "t3m-session": "b" });
    const foreign = provider.add({ other: "1" });
    const r = await admin("POST", "/admin/modules/sandbox/sandboxes", {});
    expect((r.json.sandboxes as { env: string }[]).map((s) => s.env).sort()).toEqual(["alice", "bob"]);
    expect((await admin("POST", "/admin/modules/sandbox/terminate", { id: bobs.id })).status).toBe(200);
    expect(provider.boxes.has(bobs.id)).toBe(false);
    expect((await admin("POST", "/admin/modules/sandbox/terminate", { id: foreign.id })).status).toBe(400);
    const audit = (await admin("GET", "/admin/audit")).json.entries as { action: string; by?: string; env?: string }[];
    expect(audit.at(-1)).toMatchObject({ action: "sandbox.terminate", by: "admin", env: "bob" });
  });

  it("tests the key", async () => {
    expect((await admin("POST", "/admin/modules/sandbox/test", {})).json).toMatchObject({ ok: true });
  });
});

describe("sweep", () => {
  it("removes stopped sandboxes and live ones of environments that lost access, nothing else", async () => {
    const service = (await import("../src/modules/sandbox/service.js")).SandboxService;
    const s = new service(provider);
    const keep = provider.add({ "t3m-managed": "1", "t3m-env": "alice" });
    const dead = provider.add({ "t3m-managed": "1", "t3m-env": "alice" }, "stopped");
    const orphan = provider.add({ "t3m-managed": "1", "t3m-env": "carol" });
    const foreign = provider.add({ other: "1" }, "stopped");
    const r = await s.sweep(new Set(["alice", "bob"]));
    expect(r.dead.map((x) => x.id)).toEqual([dead.id]);
    expect(r.orphaned.map((x) => x.id)).toEqual([orphan.id]);
    expect([...provider.boxes.keys()].sort()).toEqual([keep.id, foreign.id].sort());
  });
});
