/**
 * Client for the MCP hub's management API (services/mcp-hub, admin port).
 * The dashboard is the hub's source of truth: it pushes the whole desired
 * state (module configs with their credentials, environment token hashes and
 * the modules each may use) on every change and on startup.
 */
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { pteroActive, pteroHubConfig } from "./ptero.js";
import type { EnvRecord } from "./settings.js";
import type { PteroSettings } from "./ptero.js";
import { codemapHubConfig, type CodemapSettings } from "./codemaps.js";

export class HubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A new per-environment hub token. Environments keep it; the hub only gets its hash. */
export function newMcpToken(): string {
  return `t3mh_${randomBytes(32).toString("base64url")}`;
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export const HUB_NOT_SET_UP = "The MCP hub isn't set up: set MCP_HUB_MANAGEMENT_PASSWORD in deploy/.env and run docker compose up -d.";

async function call<T>(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  if (!config.mcpHubManagementKey) throw new HubError(HUB_NOT_SET_UP, 503);
  const url = new URL(path, config.mcpHubUrl);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${config.mcpHubManagementKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new HubError(`MCP hub unreachable at ${config.mcpHubUrl}: ${(e as Error).message}`, 503);
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  if (!res.ok) throw new HubError((data as { error?: string } | undefined)?.error ?? `${res.status} ${res.statusText}`, res.status);
  return data as T;
}

/**
 * Modules an environment may use, given the global settings and its opt-ins.
 * Code maps are for every environment while they're on.
 */
export function modulesFor(rec: EnvRecord | undefined, ptero: PteroSettings, codemaps?: Pick<CodemapSettings, "enabled">): string[] {
  const out: string[] = [];
  if (rec?.features?.ptero && pteroActive(ptero)) out.push("ptero");
  if (codemaps?.enabled) out.push("codemap");
  return out;
}

export interface HubState {
  publicUrl: string;
  modules: Record<string, unknown>;
  envs: { name: string; tokenHash: string; modules: string[] }[];
}

export function buildHubState(input: { envs: Record<string, EnvRecord>; ptero: PteroSettings; codemaps?: CodemapSettings; publicUrl: string }): HubState {
  const modules: Record<string, unknown> = {};
  const ptero = pteroHubConfig(input.ptero);
  if (ptero) modules.ptero = ptero;
  // Pushed even while off, so the dashboard can still show and manage stored maps.
  if (input.codemaps && (input.codemaps.enabled || input.codemaps.repos.length)) modules.codemap = codemapHubConfig(input.codemaps);
  const envs = Object.entries(input.envs)
    .map(([name, rec]) => ({ name, rec, modules: modulesFor(rec, input.ptero, input.codemaps) }))
    .filter((e) => e.rec.mcpToken && e.modules.length)
    .map((e) => ({ name: e.name, tokenHash: tokenHash(e.rec.mcpToken as string), modules: e.modules }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { publicUrl: input.publicUrl, modules, envs };
}

export const mcpHub = {
  get configured(): boolean {
    return config.mcpHubManagementKey !== "";
  },
  health(): Promise<{ ok: boolean; version: string; envs: number; modules: { id: string; configured: boolean }[] }> {
    return call("GET", "/admin/health");
  },
  pushState(state: HubState): Promise<{ ok: boolean; envs: number }> {
    return call("PUT", "/admin/state", state);
  },
  /** Runs a module's check; `cfg` tests settings that aren't saved yet. */
  test<T>(module: string, cfg?: unknown): Promise<T> {
    return call("POST", `/admin/modules/${module}/test`, cfg === undefined ? {} : { config: cfg }, 60_000);
  },
  route<T>(module: string, name: string, args: Record<string, unknown> = {}, cfg?: unknown): Promise<T> {
    return call("POST", `/admin/modules/${module}/${name}`, cfg === undefined ? args : { ...args, config: cfg }, 60_000);
  },
};
