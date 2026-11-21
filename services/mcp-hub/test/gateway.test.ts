import http from "node:http";
import type { Server } from "node:http";
import { PassThrough } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
});
