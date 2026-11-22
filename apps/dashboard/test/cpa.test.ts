import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpaUpstreamPath, forwardToProxy, ProxyKeyRegistry, upstreamHeaders } from "../server/cpa";

describe("cpaUpstreamPath", () => {
  it("maps allowed routes, with or without v1/", () => {
    expect(cpaUpstreamPath("openai", "/chat/completions", "POST")).toBe("/v1/chat/completions");
    expect(cpaUpstreamPath("openai", "/v1/chat/completions", "POST")).toBe("/v1/chat/completions");
    expect(cpaUpstreamPath("openai", "/responses/compact", "POST")).toBe("/v1/responses/compact");
    expect(cpaUpstreamPath("openai", "/models", "GET")).toBe("/v1/models");
    expect(cpaUpstreamPath("openai", "/models/gpt-5.5", "GET")).toBe("/v1/models/gpt-5.5");
    expect(cpaUpstreamPath("anthropic", "/v1/messages", "POST")).toBe("/v1/messages");
    expect(cpaUpstreamPath("anthropic", "/v1/messages/count_tokens", "POST")).toBe("/v1/messages/count_tokens");
    expect(cpaUpstreamPath("anthropic", "/v1/models/claude-opus-5-5", "GET")).toBe("/v1/models/claude-opus-5-5");
  });

  it("maps the Gemini API under v1beta", () => {
    expect(cpaUpstreamPath("google", "/models", "GET")).toBe("/v1beta/models");
    expect(cpaUpstreamPath("google", "/v1beta/models/gemini-3.8-flash", "GET")).toBe("/v1beta/models/gemini-3.8-flash");
    expect(cpaUpstreamPath("google", "/models/gemini-3.8-flash:generateContent", "POST")).toBe("/v1beta/models/gemini-3.8-flash:generateContent");
    expect(cpaUpstreamPath("google", "/v1beta/models/gemini-3.8-flash:streamGenerateContent", "POST")).toBe("/v1beta/models/gemini-3.8-flash:streamGenerateContent");
    expect(cpaUpstreamPath("google", "/models/gemini-3.8-flash:countTokens", "POST")).toBe("/v1beta/models/gemini-3.8-flash:countTokens");
    expect(cpaUpstreamPath("google", "/models/x:deleteEverything", "POST")).toBeNull();
    expect(cpaUpstreamPath("google", "/models/a/b:generateContent", "POST")).toBeNull();
    expect(cpaUpstreamPath("google", "/v1/models", "GET")).toBeNull();
  });

  it("refuses everything else", () => {
    expect(cpaUpstreamPath("openai", "/chat/completions", "GET")).toBeNull();
    expect(cpaUpstreamPath("openai", "/messages", "POST")).toBeNull();
    expect(cpaUpstreamPath("anthropic", "/v1/chat/completions", "POST")).toBeNull();
    expect(cpaUpstreamPath("openai", "/realtime", "GET")).toBeNull();
    expect(cpaUpstreamPath("openai", "/responses", "GET")).toBeNull();
    expect(cpaUpstreamPath("openai", "", "GET")).toBeNull();
    expect(cpaUpstreamPath("gemini", "/models", "GET")).toBeNull();
    for (const sneaky of ["/models/../../v0/management", "/models/%2e%2e/x", "/models%2Fx", "/chat//completions", "/models\\x", "/./models"]) {
      expect(cpaUpstreamPath("openai", sneaky, "GET")).toBeNull();
    }
  });
});

describe("upstreamHeaders", () => {
  it("drops credentials and framing headers, and sets the proxy key", () => {
    const h = upstreamHeaders(
      new Headers({ authorization: "Bearer t3mk_x", "x-api-key": "t3mk_x", "x-goog-api-key": "g", cookie: "c", host: "h", "content-length": "5", "accept-encoding": "gzip", "anthropic-beta": "b", "user-agent": "sdk" }),
      "t3m-api-k",
      "anthropic",
      "/v1/messages",
    );
    expect(Object.fromEntries(h.entries())).toEqual({ authorization: "Bearer t3m-api-k", "anthropic-beta": "b", "user-agent": "sdk" });
  });
});

describe("ProxyKeyRegistry", () => {
  it("registers each key once, shares concurrent calls, and retries after a failure", async () => {
    const calls: string[] = [];
    let fail = true;
    const reg = new ProxyKeyRegistry(async (key) => {
      calls.push(key);
      await new Promise((r) => setTimeout(r, 5));
      if (fail) throw new Error("proxy down");
    });
    await expect(reg.ensure("a", "A")).rejects.toMatchObject({ status: 502 });
    fail = false;
    await Promise.all([reg.ensure("a", "A"), reg.ensure("a", "A")]);
    await reg.ensure("a", "A");
    expect(calls).toEqual(["a", "a"]);
    reg.forget("a");
    await reg.ensure("a", "A");
    expect(calls).toHaveLength(3);
  });
});

/** A fake CLIProxyAPI that records requests and streams SSE slowly. */
describe("forwarding over real HTTP", () => {
  let upstream: Server;
  let front: ServerType;
  let frontUrl = "";
  const seen: { url: string; auth?: string; body: string }[] = [];
  let aborted = 0;

  beforeAll(async () => {
    upstream = createServer((req: IncomingMessage, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ url: req.url ?? "", auth: req.headers.authorization, body });
        if (req.url?.startsWith("/v1/slow")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          let n = 0;
          const t = setInterval(() => {
            if (res.destroyed) return;
            res.write(`data: ${n++}\n\n`);
            if (n === 100) {
              clearInterval(t);
              res.end();
            }
          }, 20);
          res.on("close", () => {
            clearInterval(t);
            if (n < 100) aborted++;
          });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ echo: body.length }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const proxyUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const app = new Hono();
    app.all("*", (c) => forwardToProxy({ proxyUrl, proxyKey: "t3m-api-k", provider: "openai", upstreamPath: new URL(c.req.url).pathname, req: c.req.raw }));
    await new Promise<void>((r) => {
      front = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
        frontUrl = `http://127.0.0.1:${info.port}`;
        r();
      });
    });
  });
  afterAll(async () => {
    await new Promise((r) => front.close(r));
    await new Promise((r) => upstream.close(r));
  });

  it("streams the request body up and the answer down", async () => {
    const body = JSON.stringify({ input: "y".repeat(200_000) });
    const r = await fetch(`${frontUrl}/v1/echo?key=bad&ok=1`, { method: "POST", body, headers: { authorization: "Bearer t3mk_x" } });
    expect(await r.json()).toEqual({ echo: body.length });
    expect(seen.at(-1)).toMatchObject({ url: "/v1/echo?ok=1", auth: "Bearer t3m-api-k" });
  });

  it("delivers SSE chunks as they arrive, and stops upstream when the client leaves", async () => {
    const r = await fetch(`${frontUrl}/v1/slow`, { method: "POST", body: "{}" });
    const reader = r.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("data: 0");
    await reader.cancel();
    for (let i = 0; i < 100 && aborted === 0; i++) await new Promise((res) => setTimeout(res, 20));
    expect(aborted).toBe(1);
  });
});

describe("forwardToProxy while the proxy restarts", () => {
  async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    return port;
  }
  const post = (port: number, body: string, waitMs: number, signal?: AbortSignal) =>
    forwardToProxy({ proxyUrl: `http://127.0.0.1:${port}`, proxyKey: "k", provider: "openai", upstreamPath: "/v1/responses", waitMs,
      req: new Request("http://dash/api/v1/cpa/openai/responses", { method: "POST", body, signal }) });

  it("waits for the proxy to come back and sends the body once", async () => {
    const port = await freePort();
    const bodies: string[] = [];
    const proxy = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => { bodies.push(body); res.end(`ok ${body}`); });
    });
    try {
      const pending = post(port, "after restart", 10_000);
      await new Promise((r) => setTimeout(r, 400));
      await new Promise<void>((r) => proxy.listen(port, "127.0.0.1", r));
      const res = await pending;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok after restart");
      expect(bodies).toEqual(["after restart"]);
    } finally { await new Promise((r) => proxy.close(r)); }
  });

  it("gives a 502 once the wait runs out", async () => {
    const port = await freePort();
    await expect(post(port, "x", 400)).rejects.toMatchObject({ status: 502 });
  });

  it("answers 499 when the caller leaves while it waits", async () => {
    const port = await freePort();
    const aborter = new AbortController();
    const pending = post(port, "x", 10_000, aborter.signal);
    setTimeout(() => aborter.abort(), 200);
    await expect(pending).rejects.toMatchObject({ status: 499 });
  });
});
