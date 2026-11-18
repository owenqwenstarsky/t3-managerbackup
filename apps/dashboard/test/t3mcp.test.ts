import http from "node:http";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { duplexOf } from "../server/docker";
import {
  decodeToolResult,
  exchangePairingCode,
  McpClient,
  parseRpcReply,
  scopesForAccess,
  T3ToolError,
  T3UnreachableError,
  type T3Link,
} from "../server/t3mcp";

/** A fake T3 Code: /mcp with sessions and bearer tokens, plus the MCP OAuth endpoints. */
class FakeT3 {
  server = http.createServer((req, res) => void this.handle(req, res));
  validTokens = new Set(["tok-1"]);
  sessions = new Set<string>();
  requests: { path: string; method?: string; auth?: string; session?: string }[] = [];
  /** Reply to tools/call as SSE instead of JSON. */
  sse = false;
  port = 0;

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url ?? "/", "http://x");
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/oauth/mcp/register") return json(201, { client_id: "cid", client_name: "x", redirect_uris: JSON.parse(raw).redirect_uris });
    if (url.pathname === "/oauth/mcp/decision") {
      const { authorization, decision } = JSON.parse(raw);
      if (decision.code !== "PAIR-OK") return json(400, { _tag: "AuthMcpApprovalError", message: "That pairing code cannot grant this access." });
      if (authorization.resource !== `http://127.0.0.1:${this.port}/mcp`) return json(400, { message: "bad resource" });
      const to = new URL(authorization.redirect_uri);
      to.searchParams.set("code", "authcode");
      to.searchParams.set("state", authorization.state);
      return json(200, { redirectTo: to.href });
    }
    if (url.pathname === "/oauth/mcp/token") {
      const form = new URLSearchParams(raw);
      if (form.get("code") !== "authcode" || !form.get("code_verifier")) return json(400, { error: "invalid_grant", error_description: "bad" });
      this.validTokens.add("tok-oauth");
      return json(200, { access_token: "tok-oauth", token_type: "Bearer", expires_in: 3600, scope: "orchestration:read" });
    }
    if (url.pathname !== "/mcp") return json(404, { error: "nope" });

    const auth = req.headers.authorization?.replace(/^Bearer /, "");
    const session = req.headers["mcp-session-id"] as string | undefined;
    this.requests.push({ path: url.pathname, method: raw ? JSON.parse(raw).method : undefined, auth, session });
    if (!auth || !this.validTokens.has(auth)) return json(401, { error: "invalid_mcp_credential" });
    const msg = JSON.parse(raw);
    if (msg.method === "initialize") {
      const id = `s${this.sessions.size + 1}`;
      this.sessions.add(id);
      return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }, { "mcp-session-id": id });
    }
    if (!session) return json(400, { jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "MCP-Session-Id header is required; send initialize to start a session" } });
    if (!this.sessions.has(session)) return json(404, { jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "Session not found" } });
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      return res.end();
    }
    const { name, arguments: args } = msg.params;
    const result =
      name === "fail"
        ? { isError: true, content: [{ type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure", code: "thread_not_found", message: "Thread x is no longer available." }) }] }
        : { content: [{ type: "text", text: JSON.stringify({ echo: args }) }] };
    const reply = { jsonrpc: "2.0", id: msg.id, result };
    if (this.sse) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`);
      return;
    }
    json(200, reply);
  }
}

const t3 = new FakeT3();
let link: T3Link;
beforeAll(async () => {
  await t3.start();
  link = { origin: `http://127.0.0.1:${t3.port}`, connect: async () => net.connect(t3.port, "127.0.0.1") };
});
afterAll(() => t3.server.close());

function creds(tokens: string[]) {
  const invalidated: string[] = [];
  let i = 0;
  return {
    invalidated,
    get: async () => tokens[Math.min(i, tokens.length - 1)],
    invalidate: (t: string) => {
      invalidated.push(t);
      i++;
    },
  };
}

describe("McpClient", () => {
  it("initializes once, keeps the session id and decodes tool results", async () => {
    const before = t3.requests.length;
    const client = new McpClient(link, creds(["tok-1"]));
    expect(await client.callTool("t3_project_list", { limit: 2 })).toEqual({ echo: { limit: 2 } });
    expect(await client.callTool("t3_thread_read", { threadId: "a" })).toEqual({ echo: { threadId: "a" } });
    const mine = t3.requests.slice(before);
    expect(mine.map((r) => r.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call"]);
    expect(mine[2].session).toBe(mine[1].session);
  });

  it("reads replies sent as SSE", async () => {
    t3.sse = true;
    try {
      const client = new McpClient(link, creds(["tok-1"]));
      expect(await client.callTool("x", { a: 1 })).toEqual({ echo: { a: 1 } });
    } finally {
      t3.sse = false;
    }
  });

  it("turns isError results into T3ToolError", async () => {
    const client = new McpClient(link, creds(["tok-1"]));
    const err = await client.callTool("fail", {}).catch((e) => e);
    expect(err).toBeInstanceOf(T3ToolError);
    expect(err).toMatchObject({ code: "thread_not_found", message: "Thread x is no longer available." });
  });

  it("gets a new token when T3 rejects the current one", async () => {
    const c = creds(["revoked", "tok-1"]);
    const client = new McpClient(link, c);
    expect(await client.callTool("x", {})).toEqual({ echo: {} });
    expect(c.invalidated).toEqual(["revoked"]);
  });

  it("starts a new MCP session when T3 forgot the old one (restart)", async () => {
    const client = new McpClient(link, creds(["tok-1"]));
    await client.callTool("x", {});
    t3.sessions.clear();
    expect(await client.callTool("x", { again: true })).toEqual({ echo: { again: true } });
  });

  it("reports an unreachable T3", async () => {
    const dead: T3Link = { origin: "http://127.0.0.1:1", connect: async () => net.connect(1, "127.0.0.1") };
    await expect(new McpClient(dead, creds(["tok-1"])).callTool("x", {})).rejects.toBeInstanceOf(T3UnreachableError);
  });

  it("works over a stdio tunnel like the docker exec one (socat)", async () => {
    if (spawnSync("socat", ["-V"]).status !== 0) return;
    const tunnel: T3Link = {
      origin: link.origin,
      connect: async () => {
        const p = spawn("socat", ["-", `TCP:127.0.0.1:${t3.port}`], { stdio: ["pipe", "pipe", "ignore"] });
        return duplexOf(p.stdout, p.stdin, () => p.kill());
      },
    };
    const client = new McpClient(tunnel, creds(["tok-1"]));
    expect(await client.callTool("x", { via: "socat" })).toEqual({ echo: { via: "socat" } });
  });
});

describe("exchangePairingCode", () => {
  it("runs the MCP OAuth flow and returns the token", async () => {
    const r = await exchangePairingCode(link, { code: "PAIR-OK", clientName: "T3 Manager API", access: "full-access" });
    expect(r.token).toBe("tok-oauth");
    expect(r.expiresAt).toBeGreaterThan(Date.now() + 3500_000);
  });

  it("explains a refused pairing code", async () => {
    await expect(exchangePairingCode(link, { code: "bad", clientName: "x", access: "full-access" })).rejects.toThrow(/cannot grant this access/);
  });
});

describe("helpers", () => {
  it("parses JSON and SSE replies", () => {
    expect(parseRpcReply("application/json", '{"jsonrpc":"2.0","id":3,"result":1}', 3)).toMatchObject({ result: 1 });
    expect(parseRpcReply("application/json", '{"jsonrpc":"2.0","id":3,"result":1}', 4)).toBeUndefined();
    expect(parseRpcReply("text/event-stream", 'data: {"id":1}\n\ndata: {"id":2,\ndata: "result":5}\n\n', 2)).toMatchObject({ result: 5 });
  });

  it("prefers structuredContent and rejects non-JSON text", () => {
    expect(decodeToolResult("x", { structuredContent: { a: 1 }, content: [{ type: "text", text: "ignored" }] })).toEqual({ a: 1 });
    expect(() => decodeToolResult("x", { content: [{ type: "text", text: "not json" }] })).toThrow(T3UnreachableError);
  });

  it("asks for the scopes each access level needs", () => {
    expect(scopesForAccess("read-only")).toEqual(["orchestration:read"]);
    expect(scopesForAccess("full-access")).toContain("source-control:write");
    expect(scopesForAccess("auto")).toEqual(["orchestration:read", "orchestration:operate"]);
  });
});
