/**
 * A hub module serves one MCP endpoint (/mcp/<id>) and owns its config. To
 * add one (e.g. the cloud sandboxes later): implement HubModule, add it to
 * modules/index.ts, and have the dashboard push its config under state.modules.<id>.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import type { ScopedTransfers } from "../transfers.js";

export interface ModuleContext<C> {
  /** The authenticated environment's name. */
  env: string;
  config: C;
  transfers: ScopedTransfers;
  log: (msg: string) => void;
  /** Names of the tools this request calls (tools/call), if any. */
  calledTools: string[];
}

export interface AdminContext {
  log: (msg: string) => void;
}

export interface HubModule<C = unknown> {
  id: string;
  /** Human name, used in messages ("Settings → <title>"). */
  title: string;
  configSchema: z.ZodType<C>;
  /** Sent to the client as the MCP server's instructions. */
  instructions: string;
  registerTools(server: McpServer, ctx: ModuleContext<C>): void;
  /** Checks a config (credentials, reachability) for the dashboard's Test button. */
  test?(config: C, ctx: AdminContext): Promise<unknown>;
  /** Extra management routes: POST /admin/modules/<id>/<name> with {config?, ...args}. */
  adminRoutes?: Record<string, (config: C, args: Record<string, unknown>, ctx: AdminContext) => Promise<unknown>>;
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
