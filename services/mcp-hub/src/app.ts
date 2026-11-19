/**
 * The hub's two HTTP handlers, separate so they can listen on separate ports:
 *
 * - agent (8318): POST /mcp/<module> (Streamable HTTP, stateless, bearer =
 *   the environment's token), /transfer/<id> (one-time links), /healthz.
 * - admin (8319): the dashboard's management API; every call needs the
 *   management secret, since environments can reach this port too.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { authenticate, checkSecret } from "./auth.js";
import { ToolError } from "./errors.js";
import type { HubModule } from "./modules/types.js";
import { hubStateSchema, InvalidStateError, StateStore, type HubState } from "./state.js";
import { sendJson, TransferService } from "./transfers.js";
import { VERSION } from "./version.js";

export const MAX_MCP_BODY = 16 * 1024 * 1024;
const MAX_ADMIN_BODY = 4 * 1024 * 1024;

export interface HubOptions {
  /** Where state.json lives; undefined keeps state in memory (tests). */
  dataDir?: string;
  managementKey: string;
  /** Fallback base URL for transfer links when the dashboard hasn't pushed one. */
  publicUrl?: string;
  // biome-ignore lint: modules have different config types
  modules: HubModule<any>[];
  log?: (msg: string) => void;
  now?: () => number;
}

export interface Hub {
  store: StateStore;
  transfers: TransferService;
  agent(req: IncomingMessage, res: ServerResponse): Promise<void>;
  admin(req: IncomingMessage, res: ServerResponse): Promise<void>;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function rpcError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32001, message }, id: null });
}

function requestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", "http://hub").pathname;
  } catch {
    throw new HttpError(400, "invalid request URL");
  }
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `request body over ${limit} bytes`);
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body isn't valid JSON");
  }
}

/** Tool names a JSON-RPC message (or batch) calls with tools/call. */
export function calledTools(body: unknown): string[] {
  const out: string[] = [];
  for (const msg of Array.isArray(body) ? body : [body]) {
    if (!msg || typeof msg !== "object") continue;
    const m = msg as { method?: unknown; params?: { name?: unknown } };
    if (m.method === "tools/call" && typeof m.params?.name === "string") out.push(m.params.name);
  }
  return out;
}

export function createHub(opts: HubOptions): Hub {
  const log = opts.log ?? ((msg: string) => process.stderr.write(`[mcp-hub] ${msg}\n`));
  const store = new StateStore(opts.dataDir);
  store.load(log);
  const transfers = new TransferService({
    publicUrl: () => store.get().publicUrl ?? opts.publicUrl ?? "http://mcp-hub:8318",
    now: opts.now,
    log,
  });
  const modules = new Map(opts.modules.map((m) => [m.id, m]));
  const describeForAdmin = (m: HubModule<unknown>, e: unknown) =>
    m.describeError ? m.describeError(e, "admin") : e instanceof Error ? e.message : String(e);

  function configFor(m: HubModule<unknown>, state: HubState): unknown {
    const raw = state.modules[m.id];
    if (raw === undefined) return undefined;
    const parsed = m.configSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  async function agent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const pathname = requestPath(req);
      const parts = pathname.split("/").filter(Boolean);
      if (pathname === "/healthz") return sendJson(res, 200, { ok: true, version: VERSION });
      if (parts[0] === "transfer" && parts.length === 2 && parts[1]) return await transfers.serve(req, res, parts[1]);
      if (parts[0] !== "mcp" || parts.length !== 2 || !parts[1]) return sendJson(res, 404, { error: "not found" });

      const m = modules.get(parts[1]);
      if (!m) return rpcError(res, 404, `No MCP endpoint "${parts[1]}" on this hub. Available: ${[...modules.keys()].join(", ")}.`);
      const state = store.get();
      const env = authenticate(state, req.headers.authorization);
      if (!env) {
        req.resume();
        return rpcError(
          res,
          401,
          "This environment's MCP hub token isn't valid. An admin should re-sync the environment in the T3 Manager dashboard; then restart the agent session.",
        );
      }
      if (!env.modules.includes(m.id)) {
        req.resume();
        return rpcError(
          res,
          403,
          `This environment isn't allowed to use the ${m.title} tools. An admin can turn them on for "${env.name}" in the T3 Manager dashboard (Settings → ${m.title}).`,
        );
      }
      const config = configFor(m, state);
      if (config === undefined) {
        req.resume();
        return rpcError(res, 503, `The ${m.title} tools aren't configured. An admin sets them up in the T3 Manager dashboard under Settings → ${m.title}.`);
      }

      // Stateless: no standalone SSE stream (GET) and no sessions to end (DELETE).
      if (req.method !== "POST") {
        req.resume();
        res.setHeader("Allow", "POST");
        return rpcError(res, 405, "This endpoint is stateless: send requests with POST.");
      }
      const body = await readBody(req, MAX_MCP_BODY);
      const server = new McpServer({ name: `t3m-${m.id}`, version: VERSION }, { instructions: m.instructions });
      const scopedTransfers = transfers.scope(env.name, m.id, () => {
        const current = store.get();
        const entry = current.envs.find((e) => e.name === env.name);
        return entry?.tokenHash === env.tokenHash && entry.modules.includes(m.id) &&
          isDeepStrictEqual(state.modules[m.id], current.modules[m.id]);
      });
      m.registerTools(server, {
        env: env.name,
        config,
        transfers: scopedTransfers,
        log: (msg) => log(`[${m.id}] [${env.name}] ${msg}`),
        calledTools: calledTools(body),
      });
      // Stateless: a fresh server and transport per request, so the
      // environment and config are always the current ones.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (e instanceof HttpError) {
        if (e.status === 413) res.setHeader("Connection", "close");
        return rpcError(res, e.status, e.message);
      }
      log(`agent request failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      if (!res.headersSent) rpcError(res, 500, "internal error in the MCP hub");
      else res.end();
    }
  }

  async function admin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const pathname = requestPath(req);
      const parts = pathname.split("/").filter(Boolean);
      if (pathname === "/healthz") return sendJson(res, 200, { ok: true, version: VERSION });
      if (!opts.managementKey) {
        req.resume();
        return sendJson(res, 503, { error: "The hub has no management password: set MCP_HUB_MANAGEMENT_PASSWORD for the dashboard and the hub (deploy/.env)." });
      }
      if (!checkSecret(opts.managementKey, req.headers.authorization)) {
        req.resume();
        return sendJson(res, 401, { error: "wrong management password (MCP_HUB_MANAGEMENT_PASSWORD must match in the dashboard and the hub)" });
      }
      if (parts[0] !== "admin") return sendJson(res, 404, { error: "not found" });
      const method = req.method ?? "GET";

      if (method === "GET" && parts[1] === "health" && parts.length === 2) {
        const s = store.get();
        return sendJson(res, 200, {
          ok: true,
          version: VERSION,
          modules: [...modules.values()].map((m) => ({ id: m.id, title: m.title, configured: configFor(m, s) !== undefined })),
          envs: s.envs.length,
          updatedAt: s.updatedAt,
          pendingTransfers: transfers.pending,
        });
      }

      if (method === "PUT" && parts[1] === "state" && parts.length === 2) {
        const parsed = hubStateSchema.safeParse(await readBody(req, MAX_ADMIN_BODY));
        if (!parsed.success) throw new HttpError(400, `invalid state: ${z.prettifyError(parsed.error)}`);
        for (const [id, raw] of Object.entries(parsed.data.modules)) {
          const m = modules.get(id);
          if (!m) {
            log(`state has config for unknown module "${id}" (newer dashboard?); kept, unused`);
            continue;
          }
          const check = m.configSchema.safeParse(raw);
          if (!check.success) throw new HttpError(400, `invalid ${m.title} config: ${z.prettifyError(check.error)}`);
        }
        const previous = store.get();
        store.replace(parsed.data);
        const s = store.get();
        const changedModules = new Set([...modules.keys()].filter((id) => !isDeepStrictEqual(previous.modules[id], s.modules[id])));
        const previousEnvs = new Map(previous.envs.map((env) => [env.name, env]));
        const nextEnvs = new Map(s.envs.map((env) => [env.name, env]));
        transfers.revoke((name, id) => {
          const env = nextEnvs.get(name);
          return changedModules.has(id) || !env?.modules.includes(id) || env.tokenHash !== previousEnvs.get(name)?.tokenHash;
        });
        log(`state updated: ${s.envs.length} environment(s), modules: ${Object.keys(s.modules).join(", ") || "none"}`);
        return sendJson(res, 200, { ok: true, envs: s.envs.length, updatedAt: s.updatedAt });
      }

      if (method === "POST" && parts[1] === "modules" && parts.length === 4 && parts[2] && parts[3]) {
        const m = modules.get(parts[2]);
        if (!m) throw new HttpError(404, `unknown module "${parts[2]}"`);
        const body = ((await readBody(req, MAX_ADMIN_BODY)) ?? {}) as Record<string, unknown>;
        if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "body must be a JSON object");
        const rawConfig = body.config ?? store.get().modules[m.id];
        if (rawConfig === undefined) throw new HttpError(409, `${m.title} has no saved config`);
        const parsed = m.configSchema.safeParse(rawConfig);
        if (!parsed.success) throw new HttpError(400, `invalid ${m.title} config: ${z.prettifyError(parsed.error)}`);
        const actx = { log: (msg: string) => log(`[${m.id}] ${msg}`) };
        try {
          if (parts[3] === "test") {
            if (!m.test) throw new HttpError(404, `${m.title} has no test`);
            return sendJson(res, 200, await m.test(parsed.data, actx));
          }
          const route = m.adminRoutes?.[parts[3]];
          if (!route) throw new HttpError(404, `${m.title} has no admin route "${parts[3]}"`);
          return sendJson(res, 200, await route(parsed.data, body, actx));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(e instanceof ToolError ? 400 : 502, describeForAdmin(m, e));
        }
      }
      return sendJson(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof InvalidStateError) return sendJson(res, 400, { error: e.message });
      if (e instanceof HttpError) {
        if (e.status === 413) res.setHeader("Connection", "close");
        return sendJson(res, e.status, { error: e.message });
      }
      log(`admin request failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      sendJson(res, 500, { error: "internal error in the MCP hub" });
    }
  }

  return {
    store,
    transfers,
    agent,
    admin,
    async close() {
      await Promise.allSettled(opts.modules.map((m) => m.shutdown?.()));
    },
  };
}
