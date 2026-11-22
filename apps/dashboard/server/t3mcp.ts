/**
 * A small client for T3 Code's orchestrator MCP endpoint (`POST /mcp`), the
 * same API the `t3 thread` CLI uses. T3 listens on the container's loopback,
 * so every HTTP request runs over a fresh connection from `link.connect()`
 * (a docker exec running socat in production, a plain socket in tests).
 *
 * Credentials: /mcp only accepts MCP client sessions. They are issued through
 * T3's own OAuth flow for MCP clients, approved with a one-time pairing code
 * (`exchangePairingCode`). That flow is what lets us ask for an access level.
 */
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";

export interface T3Link {
  /** Opens a new byte stream to T3's HTTP port. */
  connect(): Promise<Duplex>;
  /** T3's origin as T3 itself sees it, e.g. http://127.0.0.1:3773. */
  origin: string;
}

export interface HttpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** T3 could not be reached or answered something that isn't MCP. */
export class T3UnreachableError extends Error {}

/** A tool ran and failed (`isError`), e.g. thread_not_found. */
export class T3ToolError extends Error {
  constructor(
    readonly tool: string,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** T3 rejected our credential (401). */
export class T3AuthError extends Error {}

const MAX_BODY = 32 * 1024 * 1024;

/** One HTTP request over a fresh `link` connection. */
export async function httpOver(
  link: T3Link,
  req: { method: string; path: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<HttpReply> {
  let socket: Duplex;
  try {
    socket = await link.connect();
  } catch (e) {
    throw new T3UnreachableError(`Could not connect to T3 Code: ${(e as Error).message}`);
  }
  const url = new URL(req.path, link.origin);
  return new Promise<HttpReply>((resolve, reject) => {
    const r = http.request(
      {
        method: req.method,
        host: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: {
          ...(req.body !== undefined ? { "content-length": String(Buffer.byteLength(req.body)) } : {}),
          connection: "close",
          ...req.headers,
        },
        createConnection: () => socket as never,
        signal: req.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY) r.destroy(new Error("T3 Code's reply is too large"));
          else chunks.push(c);
        });
        res.on("end", () => {
          clearTimeout(timer);
          socket.destroy();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", fail);
      },
    );
    const timer = setTimeout(() => r.destroy(new Error("T3 Code did not answer in time")), req.timeoutMs ?? 30_000);
    function fail(e: Error) {
      clearTimeout(timer);
      socket.destroy();
      reject(e.name === "AbortError" ? e : new T3UnreachableError(`T3 Code request failed: ${e.message}`));
    }
    r.on("error", fail);
    r.end(req.body);
  });
}

/** Pulls the JSON-RPC message with `id` out of a JSON or SSE reply body. */
export function parseRpcReply(contentType: string | undefined, body: string, id: number): RpcMessage | undefined {
  const messages: unknown[] = [];
  if ((contentType ?? "").includes("text/event-stream")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) messages.push(safeJson(data));
    }
  } else if (body.trim()) {
    const parsed = safeJson(body);
    if (Array.isArray(parsed)) messages.push(...parsed);
    else messages.push(parsed);
  }
  return messages.find((m): m is RpcMessage => !!m && typeof m === "object" && (m as RpcMessage).id === id);
}

interface RpcMessage {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface ToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: { type: string; text?: string }[];
}

/** Maps a tools/call result like the t3 CLI does. */
export function decodeToolResult(tool: string, result: unknown): unknown {
  const r = (result ?? {}) as ToolResult;
  const text = r.content?.find((p) => typeof p.text === "string")?.text ?? "";
  if (r.isError) {
    const failure = safeJson(text) as { code?: string; message?: string } | undefined;
    throw new T3ToolError(tool, failure?.code ?? "tool_failed", failure?.message ?? (text || `${tool} failed`));
  }
  if (r.structuredContent !== undefined) return r.structuredContent;
  const parsed = safeJson(text);
  if (parsed === undefined) throw new T3UnreachableError(`T3 Code sent an unexpected ${tool} result`);
  return parsed;
}

export interface Credentials {
  /** A bearer token for /mcp (issued on first use). */
  get(): Promise<string>;
  /** Called when T3 rejected `token`; the next get() must return a new one. */
  invalidate(token: string): void | Promise<void>;
}

const PROTOCOL_VERSION = "2025-06-18";

/**
 * MCP over Streamable HTTP, request/response only. Keeps one MCP session and
 * starts a new one when T3 forgets it (restart) or the token changes.
 */
export class McpClient {
  private session: Promise<{ id: string; token: string }> | null = null;
  private nextId = 1;

  constructor(
    private readonly link: T3Link,
    private readonly creds: Credentials,
    private readonly clientName = "T3 Manager",
  ) {}

  async callTool(name: string, args: Record<string, unknown>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const session = await this.ensureSession();
      try {
        const result = await this.rpc(session, "tools/call", { name, arguments: args }, opts);
        return decodeToolResult(name, result);
      } catch (e) {
        if (attempt === 0 && e instanceof StaleSessionError) {
          this.session = null;
          continue;
        }
        if (attempt === 0 && e instanceof T3AuthError) {
          await this.creds.invalidate(session.token);
          this.session = null;
          continue;
        }
        throw e;
      }
    }
  }

  /** Forgets the MCP session (e.g. after T3 restarted). */
  reset(): void {
    this.session = null;
  }

  private ensureSession() {
    if (!this.session) {
      const p = this.initialize();
      this.session = p;
      p.catch(() => {
        if (this.session === p) this.session = null;
      });
    }
    return this.session;
  }

  private async initialize(): Promise<{ id: string; token: string }> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.creds.get();
      const id = this.nextId++;
      const reply = await this.post(token, undefined, {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: this.clientName, version: "1" } },
      });
      if (reply.status === 401 && attempt === 0) {
        await this.creds.invalidate(token);
        continue;
      }
      if (reply.status === 401) throw new T3AuthError("T3 Code rejected the dashboard's credential");
      const msg = parseRpcReply(reply.headers["content-type"], reply.body, id);
      const sessionId = reply.headers["mcp-session-id"];
      if (reply.status !== 200 || !msg || msg.error || typeof sessionId !== "string") {
        throw new T3UnreachableError(`T3 Code's MCP endpoint did not start a session (HTTP ${reply.status}${msg?.error ? `: ${msg.error.message}` : ""})`);
      }
      await this.post(token, sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
      return { id: sessionId, token };
    }
  }

  private async rpc(session: { id: string; token: string }, method: string, params: unknown, opts: { timeoutMs?: number; signal?: AbortSignal }) {
    const id = this.nextId++;
    const reply = await this.post(session.token, session.id, { jsonrpc: "2.0", id, method, params }, opts);
    if (reply.status === 401) throw new T3AuthError("T3 Code rejected the dashboard's credential");
    // T3 forgets MCP sessions when it restarts.
    if (reply.status === 404 || (reply.status === 400 && /session/i.test(reply.body))) throw new StaleSessionError();
    const msg = parseRpcReply(reply.headers["content-type"], reply.body, id);
    if (!msg) throw new T3UnreachableError(`T3 Code sent no reply to ${method} (HTTP ${reply.status})`);
    if (msg.error) throw new T3UnreachableError(`T3 Code: ${msg.error.message}`);
    return msg.result;
  }

  private post(token: string, sessionId: string | undefined, payload: unknown, opts: { timeoutMs?: number; signal?: AbortSignal } = {}) {
    return httpOver(this.link, {
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION } : {}),
      },
      body: JSON.stringify(payload),
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }
}

class StaleSessionError extends Error {}

export type McpAccess = "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access";

/** Pairing-code scopes T3 requires to approve each MCP access level. */
export function scopesForAccess(access: McpAccess): string[] {
  if (access === "read-only") return ["orchestration:read"];
  if (access === "full-access") return ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"];
  return ["orchestration:read", "orchestration:operate"];
}

const REDIRECT_URI = "http://127.0.0.1/t3m-api-callback";

/**
 * Turns a one-time pairing code into an MCP client session through T3's
 * OAuth flow for MCP clients: register → decision (pairing code) → token
 * (PKCE). We never follow the redirect; we only read the code from it.
 */
export async function exchangePairingCode(
  link: T3Link,
  input: { code: string; clientName: string; access: McpAccess },
): Promise<{ token: string; expiresAt: number }> {
  const json = { "content-type": "application/json" };
  const reg = await httpOver(link, {
    method: "POST",
    path: "/oauth/mcp/register",
    headers: json,
    body: JSON.stringify({ client_name: input.clientName, redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
  });
  const clientId = (safeJson(reg.body) as { client_id?: string } | undefined)?.client_id;
  if (reg.status !== 201 || !clientId) throw new T3UnreachableError(`T3 Code refused the client registration (HTTP ${reg.status}): ${errorText(reg.body)}`);

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const resource = new URL("/mcp", link.origin).href;
  const state = randomBytes(8).toString("hex");
  const authorization = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource,
  };
  const decision = await httpOver(link, {
    method: "POST",
    path: "/oauth/mcp/decision",
    headers: json,
    body: JSON.stringify({ authorization, decision: { _tag: "pairing-code", access: input.access, code: input.code } }),
  });
  const redirectTo = (safeJson(decision.body) as { redirectTo?: string } | undefined)?.redirectTo;
  if (decision.status !== 200 || !redirectTo) throw new T3UnreachableError(`T3 Code refused the approval (HTTP ${decision.status}): ${errorText(decision.body)}`);
  let back: URL;
  try {
    back = new URL(redirectTo);
  } catch {
    throw new T3UnreachableError("T3 Code sent an approval redirect that isn't a URL");
  }
  const code = back.searchParams.get("code");
  if (!code || back.searchParams.get("state") !== state) {
    throw new T3UnreachableError(`T3 Code did not approve the sign-in: ${back.searchParams.get("error_description") ?? back.searchParams.get("error") ?? "no code"}`);
  }

  const tok = await httpOver(link, {
    method: "POST",
    path: "/oauth/mcp/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource }).toString(),
  });
  const t = safeJson(tok.body) as { access_token?: string; expires_in?: number } | undefined;
  if (tok.status !== 200 || !t?.access_token) throw new T3UnreachableError(`T3 Code did not issue a token (HTTP ${tok.status}): ${errorText(tok.body)}`);
  return { token: t.access_token, expiresAt: Date.now() + (t.expires_in ?? 0) * 1000 };
}

function errorText(body: string): string {
  const j = safeJson(body) as { message?: unknown; error_description?: unknown; error?: unknown } | undefined;
  const text = [j?.message, j?.error_description, j?.error].find((v): v is string => typeof v === "string");
  return (text ?? body).slice(0, 300);
}
