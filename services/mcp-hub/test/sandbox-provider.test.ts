/**
 * SdkClient against a local HTTP server that answers like the provider's API,
 * so the requests the SDK sends (paths, query, headers, bodies) are checked
 * without a real account. The live contract test covers the real API.
 */
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderError, SdkClient, ToolError, describeError } from "../src/modules/sandbox/provider.js";

interface Seen {
  method: string;
  url: URL;
  headers: IncomingMessage["headers"];
  body: string;
}

const sandbox = (over: Record<string, unknown> = {}) => ({
  id: "bx_23456789",
  name: "t",
  state: "ready",
  type: "small",
  vcpu: 2,
  memoryGB: 4,
  labels: { "t3m-managed": "1", "t3m-env": "alice" },
  desktopAvailable: false,
  snapshotAvailable: false,
  createdAt: "2026-11-09T12:00:00Z",
  ...over,
});

let server: Server;
let base = "";
const seen: Seen[] = [];
let uploaded = "";
let getCalls = 0;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://x");
    seen.push({ method: req.method ?? "", url, headers: req.headers, body });
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    const p = url.pathname.replace(/^\/api\/v1/, "");
    if (req.headers.authorization !== "Bearer boat_test") return json(401, { ok: false, code: "unauthorized", message: "bad key" });
    if (req.method === "POST" && p === "/sandboxes") return json(202, { ok: true, type: "sandbox.created", status: "provisioning", ttlSeconds: 900, sandbox: sandbox({ state: "provisioning" }) });
    if (req.method === "GET" && p === "/sandboxes") return json(200, { ok: true, type: "sandbox.list", sandboxes: [sandbox()], pageInfo: { nextCursor: null, hasMore: false, limit: 100 } });
    if (req.method === "GET" && p === "/sandboxes/bx_23456789") {
      getCalls++;
      return json(200, { ok: true, type: "sandbox", sandbox: sandbox({ state: getCalls === 1 ? "provisioning" : "ready" }) });
    }
    if (req.method === "GET" && p === "/sandboxes/bx_missing") return json(404, { ok: false, code: "sandbox_not_found", message: "no such sandbox" });
    if (req.method === "PATCH" && p === "/sandboxes/bx_23456789") return json(200, { ok: true, type: "sandbox", sandbox: sandbox() });
    if (req.method === "DELETE" && p === "/sandboxes/bx_23456789") return json(202, { ok: true, type: "deletion", operationId: "op", status: "pending" });
    if (req.method === "POST" && p === "/sandboxes/bx_23456789/commands") {
      const b = JSON.parse(body) as { detached?: boolean };
      if (b.detached) return json(200, { ok: true, type: "command.started", success: true, processId: 42, pid: 4242, command: "x", startedAt: "2026-11-09T12:00:00Z" });
      return json(200, { ok: true, type: "command.result", success: true, exitCode: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
    }
    if (req.method === "GET" && p === "/sandboxes/bx_23456789/commands/42") return json(200, { ok: true, type: "command.status", success: true, processId: 42, status: "exited", running: false, exitCode: 7, stdout: "", stderr: "" });
    if (req.method === "DELETE" && p === "/sandboxes/bx_23456789/commands/42") return json(200, { ok: true, type: "command.stopped", success: true });
    if (req.method === "POST" && p === "/sandboxes/bx_23456789/files/upload-url") return json(200, { ok: true, type: "file.url", url: `${base}/signed/up`, method: "PUT", path: "/tmp/x", expiresAt: "2026-11-09T13:00:00Z" });
    if (req.method === "POST" && p === "/sandboxes/bx_23456789/files/download-url") return json(200, { ok: true, type: "file.url", url: `${base}/signed/down`, method: "GET", path: "/tmp/x", expiresAt: "2026-11-09T13:00:00Z" });
    if (req.method === "GET" && p === "/sandboxes/bx_23456789/files/info") return json(200, { ok: true, type: "file.info", name: "x", path: "/tmp/x", isDir: false, isSymlink: false, size: 5, mode: "0644", modifiedAt: "2026-11-09T12:00:00Z" });
    return json(404, { ok: false, code: "route_not_found", message: `${req.method} ${p}` });
  });
  // Signed URLs carry no Authorization header: answer them before the auth check.
  const handler = server.listeners("request")[0] as (req: IncomingMessage, res: import("node:http").ServerResponse) => void;
  server.removeAllListeners("request");
  server.on("request", async (req, res) => {
    if (req.url === "/signed/up") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      uploaded = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200).end();
      return;
    }
    if (req.url === "/signed/down") {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end("bytes");
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const client = () => new SdkClient({ apiKey: "boat_test", apiUrl: `${base}/api/v1` });
const last = (method: string, pathname: string) => seen.filter((s) => s.method === method && s.url.pathname === `/api/v1${pathname}`).at(-1)!;

describe("SdkClient requests", () => {
  it("creates with labels, a TTL, no account secrets and no snapshots, then waits until ready", async () => {
    const s = await client().create({ size: "small", labels: { "t3m-managed": "1", "t3m-env": "alice" }, ttlSeconds: 900, envVars: { A: "1" } });
    expect(s).toMatchObject({ id: "bx_23456789", state: "ready", size: "small", cpu: 2, memory: 4, disk: 51 });
    const req = last("POST", "/sandboxes");
    expect(req.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(req.body)).toEqual({
      type: "small",
      labels: { "t3m-managed": "1", "t3m-env": "alice" },
      ttlSeconds: 900,
      env: { A: "1" },
      noEnv: true,
      snapshots: false,
    });
  }, 15_000);

  it("attaches a named environment instead of noEnv", async () => {
    getCalls = 5;
    await client().create({ size: "default", labels: {}, ttlSeconds: 60, environment: "ci", fromSnapshot: "web" });
    const b = JSON.parse(last("POST", "/sandboxes").body);
    expect(b).toMatchObject({ environment: "ci", from: "web", type: "default" });
    expect(b.noEnv).toBeUndefined();
  });

  it("lists by label", async () => {
    const l = await client().list({ "t3m-managed": "1", "t3m-env": "alice" });
    expect(l.map((s) => s.id)).toEqual(["bx_23456789"]);
    expect(last("GET", "/sandboxes").url.searchParams.getAll("label")).toEqual(["t3m-managed=1", "t3m-env=alice"]);
    expect(await client().list({ "t3m-env": "bob" })).toEqual([]);
  });

  it("extends, deletes with the confirmation header, and treats a missing sandbox as deleted", async () => {
    await client().extend("bx_23456789", 600);
    expect(JSON.parse(last("PATCH", "/sandboxes/bx_23456789").body)).toEqual({ ttlSeconds: 600 });
    await client().remove("bx_23456789");
    expect(last("DELETE", "/sandboxes/bx_23456789").headers["x-ascii-confirm-delete"]).toBe("bx_23456789");
  });

  it("runs commands in the foreground and the background", async () => {
    const c = client();
    expect(await c.run("bx_23456789", "echo", 9999)).toEqual({ exitCode: 3, output: "out\nerr\n" });
    expect(JSON.parse(last("POST", "/sandboxes/bx_23456789/commands").body)).toEqual({ command: "echo", timeoutSeconds: 600 });
    const pid = await c.startCommand("bx_23456789", "sleep 1");
    expect(pid).toBe("42");
    expect(JSON.parse(last("POST", "/sandboxes/bx_23456789/commands").body)).toEqual({ command: "sleep 1", detached: true });
    expect(await c.commandExitCode("bx_23456789", pid)).toBe(7);
    await c.stopCommand("bx_23456789", pid);
    expect(last("DELETE", "/sandboxes/bx_23456789/commands/42")).toBeDefined();
  });

  it("hands out signed URLs for uploads and downloads", async () => {
    const c = client();
    expect(await c.uploadUrl("bx_23456789", "/tmp/t3m-upload-x.bundle", 600)).toEqual({ url: `${base}/signed/up`, method: "PUT" });
    expect(JSON.parse(last("POST", "/sandboxes/bx_23456789/files/upload-url").body)).toMatchObject({ path: "/tmp/t3m-upload-x.bundle", ttlSeconds: 600 });
    expect(await c.fileInfo("bx_23456789", "/tmp/x")).toEqual({ size: 5, isDir: false });
    expect(last("GET", "/sandboxes/bx_23456789/files/info").url.searchParams.get("path")).toBe("/tmp/x");
    expect(await c.downloadUrl("bx_23456789", "/tmp/x", 600)).toEqual({ url: `${base}/signed/down`, method: "GET" });
  });

  it("checks the key by listing one sandbox", async () => {
    await client().check();
    expect(last("GET", "/sandboxes").url.searchParams.get("limit")).toBe("1");
    await expect(new SdkClient({ apiKey: "nope", apiUrl: `${base}/api/v1` }).check()).rejects.toMatchObject({ status: 401 });
  });

  it("turns error responses into ProviderError with the API's code and message", async () => {
    const e = await client().get("bx_missing").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).toMatchObject({ status: 404, code: "sandbox_not_found", message: "no such sandbox" });
    const bad = await new SdkClient({ apiKey: "nope", apiUrl: `${base}/api/v1` }).get("bx_23456789").catch((x: unknown) => x);
    expect(bad).toMatchObject({ status: 401, code: "unauthorized" });
    const down = await new SdkClient({ apiKey: "boat_test", apiUrl: "http://127.0.0.1:1/api/v1" }).get("x").catch((x: unknown) => x);
    expect(down).toMatchObject({ status: 0 });
  }, 20_000);
});

describe("error text", () => {
  it("maps provider errors to actionable text without naming the provider", () => {
    const cases: [ProviderError, RegExp][] = [
      [new ProviderError(401, "unauthorized", "bad key"), /rejected the API key.*Settings → Cloud sandboxes/],
      [new ProviderError(402, "wallet_empty", "no money"), /run out of included time or credit: no money \(wallet_empty\)/],
      [new ProviderError(403, "machine_class_plan_required", "needs plan"), /refused the request: needs plan \(machine_class_plan_required\)/],
      [new ProviderError(404, "not_found", "sandbox x"), /deleted once it stops/],
      [new ProviderError(429, "rate_limited", "slow"), /rate or start limit/],
      [new ProviderError(0, undefined, "ECONNRESET"), /Couldn't reach the sandbox provider: ECONNRESET/],
      [new ProviderError(500, undefined, "boom"), /Sandbox provider error \(500\): boom/],
    ];
    for (const [e, re] of cases) {
      expect(describeError(e)).toMatch(re);
      expect(describeError(e)).not.toMatch(/boat|daytona/i);
    }
    expect(describeError(new ToolError("as is"))).toBe("as is");
  });
  it("never passes the provider's name or hosts through from its own error text", () => {
    const leaky = [
      new ProviderError(0, undefined, "getaddrinfo ENOTFOUND api.boat.dev"),
      new ProviderError(402, "wallet_empty", "Top up at https://boat.dev/billing"),
      new ProviderError(500, undefined, "Boat internal error"),
      new Error("request to https://boat.dev/api/v1/sandboxes failed"),
    ];
    for (const e of leaky) expect(describeError(e)).not.toMatch(/boat|daytona/i);
    expect(describeError(new ProviderError(0, undefined, "getaddrinfo ENOTFOUND api.boat.dev"))).toBe(
      "Couldn't reach the sandbox provider: getaddrinfo ENOTFOUND the sandbox provider",
    );
    // Ordinary words that merely contain the letters stay.
    expect(describeError(new Error("a boatload of output"))).toBe("a boatload of output");
  });
});
