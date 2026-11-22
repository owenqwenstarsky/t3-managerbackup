import http from "node:http";
import type { Server } from "node:http";
import { PassThrough } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { createGateway, startGateways } from "../src/gateway/index.js";
import { close, listen } from "./broker-helpers.js";

let upstream: Server;
let proxy: Server;
let dashboard: Server;
let proxyUrl: string;
let dashboardUrl: string;
const seen: Array<{ path: string; headers: http.IncomingHttpHeaders }> = [];
let releaseResponse: (() => void) | undefined;
let firstChunk: (() => void) | undefined;
let requestEnded: (() => void) | undefined;

beforeAll(async () => {
  const target = await listen((req, res) => {
    seen.push({ path: req.url!, headers: req.headers });
    if (req.url === "/v1/stream") {
      req.once("data", (chunk) => { res.write(chunk); firstChunk?.(); });
      req.on("end", () => { releaseResponse = () => res.end("finished"); requestEnded?.(); });
      return;
    }
    res.setHeader("x-upstream", "yes");
    res.setHeader("Connection", "x-internal");
    res.setHeader("x-internal", "secret");
    req.pipe(res);
  });
  upstream = target.server;
  const wss = new WebSocketServer({ server: upstream });
  wss.on("connection", (socket) => socket.on("message", (message) => socket.send(message)));
  const p = await listen(createGateway({ kind: "proxy", upstream: target.url }));
  proxy = p.server;
  proxyUrl = p.url;
  const d = await listen(createGateway({ kind: "dashboard", upstream: target.url }));
  dashboard = d.server;
  dashboardUrl = d.url;
});

afterAll(async () => { await close(proxy); await close(dashboard); await close(upstream); });

describe("environment gateway", () => {
  it.each(["/v1/models", "/v1/chat/completions?stream=true", "/v1beta/models", "/backend-api/codex/responses", "/openai/v1/responses"])("forwards model path %s", async (path) => {
    const response = await fetch(`${proxyUrl}${path}`, { method: "POST", headers: { "X-Forwarded-For": "spoofed", Authorization: "Bearer proxy-key" }, body: "request" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("request");
    expect(seen.at(-1)?.path).toBe(path);
    expect(seen.at(-1)?.headers["x-forwarded-for"]).toBe("127.0.0.1");
    expect(seen.at(-1)?.headers.authorization).toBe("Bearer proxy-key");
    expect(response.headers.get("x-internal")).toBeNull();
  });

  it.each(["/v0/management", "/t3/v1/usage/feed", "/management.html", "/oauth/callback", "/v8/test", "/v1/%2e%2e/v0/management"])("refuses management path %s", async (path) => {
    const count = seen.length;
    const response = await fetch(`${proxyUrl}${path}`);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "not available from environments" });
    expect(seen).toHaveLength(count);
  });

  it("streams request and response before either is complete", async () => {
    const body = new PassThrough();
    const arrived = new Promise<void>((resolve) => { firstChunk = resolve; });
    const response = new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request(`${proxyUrl}/v1/stream`, { method: "POST" }, resolve);
      req.on("error", reject);
      body.pipe(req);
    });
    body.write("early");
    await arrived;
    const incoming = await response;
    const chunks: string[] = [];
    const early = new Promise<void>((resolve) => incoming.once("data", (chunk) => { chunks.push(chunk.toString()); resolve(); }));
    await early;
    expect(chunks.join("")).toBe("early");
    const upstreamEnded = new Promise<void>((resolve) => { requestEnded = resolve; });
    body.end("late");
    await upstreamEnded;
    expect(releaseResponse).toBeTypeOf("function");
    const ended = new Promise<void>((resolve) => incoming.on("end", resolve));
    incoming.resume();
    releaseResponse!();
    await ended;
  });

  it("passes WebSocket upgrades on model paths and refuses management upgrades", async () => {
    const ws = new WebSocket(`${proxyUrl.replace("http:", "ws:")}/v1/realtime`);
    await new Promise<void>((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    const message = new Promise<string>((resolve) => ws.once("message", (data) => resolve(data.toString())));
    ws.send("hello websocket");
    expect(await message).toBe("hello websocket");
    await new Promise<void>((resolve) => { ws.on("close", () => resolve()); ws.close(); });
    const blocked = new WebSocket(`${proxyUrl.replace("http:", "ws:")}/v0/management`);
    const status = await new Promise<number>((resolve, reject) => {
      blocked.on("unexpected-response", (_, response) => { resolve(response.statusCode!); response.resume(); blocked.terminate(); });
      blocked.on("error", () => {});
      blocked.on("open", () => reject(new Error("unexpected upgrade")));
    });
    expect(status).toBe(403);
  });

  it("only forwards environment API paths on the dashboard listener", async () => {
    const allowed = await fetch(`${dashboardUrl}/api/env/cliproxy?token=key`, { method: "POST", body: "environment request" });
    expect(await allowed.text()).toBe("environment request");
    for (const path of ["/", "/api/settings", "/api/admin", "/api/env", "/healthz", "/api/env/%2f..%2fsettings"]) {
      const count = seen.length;
      expect((await fetch(`${dashboardUrl}${path}`)).status).toBe(404);
      expect(seen).toHaveLength(count);
    }
  });

  it("can disable both listeners with zero ports", async () => {
    expect(await startGateways({ GATEWAY_PROXY_PORT: "0", GATEWAY_DASHBOARD_PORT: "0" }, "127.0.0.1", () => {})).toEqual([]);
  });

  it("refuses a bad GATEWAY_WAIT_SECONDS", async () => {
    await expect(startGateways({ GATEWAY_PROXY_PORT: "0", GATEWAY_DASHBOARD_PORT: "0", GATEWAY_WAIT_SECONDS: "-1" }, "127.0.0.1", () => {})).rejects.toThrow("GATEWAY_WAIT_SECONDS");
  });
});

/** A port nothing listens on yet, like a proxy that's being recreated. */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("gateway while the upstream restarts", () => {
  it("holds a request until the upstream is back, then streams the body through once", async () => {
    const port = await freePort();
    const logs: string[] = [];
    const gw = await listen(createGateway({ kind: "proxy", upstream: `http://127.0.0.1:${port}`, waitMs: 10_000, log: (m) => logs.push(m) }));
    const hits: string[] = [];
    let back: Server | undefined;
    try {
      const pending = fetch(`${gw.url}/v1/messages`, { method: "POST", body: "hello after restart" });
      await new Promise((resolve) => setTimeout(resolve, 400));
      back = http.createServer((req, res) => { let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => { hits.push(body); res.end(`got ${body}`); }); });
      await new Promise<void>((resolve) => back!.listen(port, "127.0.0.1", resolve));
      const response = await pending;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("got hello after restart");
      expect(hits).toEqual(["hello after restart"]);
      expect(logs.some((m) => m.includes("holding requests"))).toBe(true);
    } finally {
      await close(gw.server);
      if (back) await close(back);
    }
  });

  it("answers 502 once the wait runs out", async () => {
    const port = await freePort();
    const gw = await listen(createGateway({ kind: "proxy", upstream: `http://127.0.0.1:${port}`, waitMs: 500 }));
    try {
      const started = Date.now();
      const response = await fetch(`${gw.url}/v1/messages`, { method: "POST", body: "x" });
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "upstream unavailable" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    } finally { await close(gw.server); }
  });

  it("fails at once when waiting is off, and treats an unknown host as restarting", async () => {
    const port = await freePort();
    const off = await listen(createGateway({ kind: "proxy", upstream: `http://127.0.0.1:${port}`, waitMs: 0 }));
    const dns = await listen(createGateway({ kind: "proxy", upstream: "http://proxy-control.invalid:8317", waitMs: 400 }));
    try {
      expect((await fetch(`${off.url}/v1/models`)).status).toBe(502);
      expect((await fetch(`${dns.url}/v1/models`)).status).toBe(502);
    } finally { await close(off.server); await close(dns.server); }
  });

  it("stops waiting when the client leaves", async () => {
    const port = await freePort();
    const gw = await listen(createGateway({ kind: "proxy", upstream: `http://127.0.0.1:${port}`, waitMs: 10_000 }));
    let hit = false;
    const back = http.createServer((_req, res) => { hit = true; res.end(); });
    try {
      const aborter = new AbortController();
      const pending = fetch(`${gw.url}/v1/messages`, { method: "POST", body: "x", signal: aborter.signal }).catch(() => "aborted");
      await new Promise((resolve) => setTimeout(resolve, 300));
      aborter.abort();
      expect(await pending).toBe("aborted");
      await new Promise<void>((resolve) => back.listen(port, "127.0.0.1", resolve));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(hit).toBe(false);
    } finally { await close(gw.server); await close(back); }
  });

  it("holds a WebSocket upgrade until the upstream is back", async () => {
    const port = await freePort();
    const gw = await listen(createGateway({ kind: "proxy", upstream: `http://127.0.0.1:${port}`, waitMs: 10_000 }));
    const back = http.createServer();
    const wss = new WebSocketServer({ server: back });
    wss.on("connection", (socket) => socket.on("message", (message) => socket.send(`echo ${message}`)));
    try {
      const ws = new WebSocket(`${gw.url.replace("http:", "ws:")}/v1/realtime`);
      const opened = new Promise<void>((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await new Promise<void>((resolve) => back.listen(port, "127.0.0.1", resolve));
      await opened;
      const message = new Promise<string>((resolve) => ws.once("message", (data) => resolve(data.toString())));
      ws.send("hi");
      expect(await message).toBe("echo hi");
      await new Promise<void>((resolve) => { ws.on("close", () => resolve()); ws.close(); });
    } finally { wss.close(); await close(gw.server); await close(back); }
  });
});
