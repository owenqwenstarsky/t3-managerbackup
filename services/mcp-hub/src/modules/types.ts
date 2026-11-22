/**
 * A hub module serves an MCP endpoint (/mcp/<id>) and/or a small JSON API for
 * a helper shipped in the environment image (/api/<id>/<route>), and owns its
 * config. To add one: implement HubModule, add it to modules/index.ts, and
 * have the dashboard push its config under state.modules.<id>.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import type { AuditInput } from "../audit.js";
import type { ScopedTransfers } from "../transfers.js";

export interface ModuleContext<C> {
  /** The authenticated environment's name. */
  env: string;
  /** The module's config, after applyScope for this environment. */
  config: C;
  transfers: ScopedTransfers;
  log: (msg: string) => void;
  /** Names of the tools this request calls (tools/call), if any. */
  calledTools: string[];
}

export interface ApiContext<C> {
  env: string;
  config: C;
  log: (msg: string) => void;
  /** Records an action in the hub's audit log (the dashboard pulls it into its own). */
  audit: (entry: Omit<AuditInput, "env" | "module">) => void;
}

export interface AdminContext {
  log: (msg: string) => void;
  audit: (entry: Omit<AuditInput, "module">) => void;
}

export interface BackgroundContext<C> {
  /** The current config (undefined while none is pushed). */
  config: () => C | undefined;
  /** Environments allowed to use this module right now. */
  envs: () => string[];
  /** True once the dashboard has pushed a state (not just an empty start). */
  hasState: () => boolean;
  log: (msg: string) => void;
  audit: (entry: Omit<AuditInput, "module">) => void;
}

export interface HubModule<C = unknown> {
  id: string;
  /** Human name, used in messages ("Settings → <title>"). */
  title: string;
  configSchema: z.ZodType<C>;
  /** Sent to the client as the MCP server's instructions. */
  instructions?: string;
  /** MCP tools. A module without them has no /mcp/<id> endpoint. */
  registerTools?(server: McpServer, ctx: ModuleContext<C>): void;
  /**
   * The config one environment sees, given the per-environment scope the
   * dashboard pushed for it (state.envs[].scopes.<id>). Without this the
   * scope is ignored.
   */
  applyScope?(config: C, scope: unknown): C;
  /**
   * JSON routes for a helper in the environment: POST /api/<id>/<name> with
   * the environment's token and a JSON object body; the reply is JSON. A
   * ToolError becomes a 400 with its message, other errors a 502 with
   * describeError(e, "agent").
   */
  agentApi?: Record<string, (ctx: ApiContext<C>, args: Record<string, unknown>) => Promise<unknown>>;
  /** Streaming routes, dispatched before JSON body parsing. Prefix includes its leading slash. */
  agentRaw?: Array<{
    prefix: string;
    handle(ctx: ApiContext<C>, req: IncomingMessage, res: ServerResponse, subpath: string): Promise<void>;
  }>;
  /** Checks a config (credentials, reachability) for the dashboard's Test button. */
  test?(config: C, ctx: AdminContext): Promise<unknown>;
  /** Extra management routes: POST /admin/modules/<id>/<name> with {config?, ...args}. */
  adminRoutes?: Record<string, (config: C, args: Record<string, unknown>, ctx: AdminContext) => Promise<unknown>>;
  /**
   * Work that runs while the hub does (e.g. a cleanup sweep). Started once
   * when the hub starts; returns a function that stops it.
   */
  background?(ctx: BackgroundContext<C>): () => void;
  /**
   * false: MCP tool calls aren't written to the audit log. Otherwise every
   * call of a tool not annotated readOnlyHint is.
   */
  audit?: boolean;
  /**
   * Turns any error from this module into text. "agent" text is an MCP tool
   * result and may tell the model what to do; "admin" text is shown in the
   * dashboard and must not.
   */
  describeError?(e: unknown, audience: "agent" | "admin"): string;
  /** Called on hub shutdown (close websockets etc.). */
  shutdown?(): Promise<void>;
}

/** Helper that keeps the config type when declaring a module. */
export function defineModule<C>(m: HubModule<C>): HubModule<C> {
  return m;
}
