import { defaultGitUsername, validRepoGlobs, DEFAULT_GIT_ACCESS, type GitAccess, type GitCredential } from "./git.js";
import { normalizeGiteaUrl, type GiteaServer } from "./gitea.js";
/**
 * Client for the MCP hub's management API (services/mcp-hub, admin port).
 * The dashboard is the hub's source of truth: it pushes the whole desired
 * state (module configs with their credentials, environment token hashes and
 * the modules each may use) on every change and on startup.
 */
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { pteroActive, pteroHubConfig } from "./ptero.js";
import type { EnvRecord, PteroAccess } from "./settings.js";
import type { PteroSettings } from "./ptero.js";
import { codemapHubConfig, type CodemapSettings } from "./codemaps.js";
import { sandboxAllowed, sandboxHubConfig, type SandboxSettings } from "./sandbox.js";

export function giteaServerId(url: string): string {
  const normalized = normalizeGiteaUrl(url);
  if ("error" in normalized) throw new Error(normalized.error);
  return createHash("sha256").update(normalized.url).digest("hex").slice(0, 12);
}
export function giteaGatewayUrl(url: string, hubUrl = config.mcpHubUrlForEnvs): string {
  return `${hubUrl.replace(/\/$/, "")}/gitea/${giteaServerId(url)}`;
}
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
 * Code maps are for every environment while they're on; sandboxes for every
 * environment or the picked ones.
 */
export function modulesFor(
  rec: EnvRecord | undefined,
  ptero: PteroSettings,
  codemaps?: Pick<CodemapSettings, "enabled">,
  sandbox?: SandboxSettings,
  git?: { gitCredentials: GitCredential[]; giteaServers: GiteaServer[] },
): string[] {
  const out: string[] = [];
  if (git && (git.gitCredentials.length || git.giteaServers.length)) out.push("git");
  if (rec?.features?.ptero && pteroActive(ptero)) out.push("ptero");
  if (codemaps?.enabled) out.push("codemap");
  if (sandbox && sandboxAllowed(sandbox, rec?.features)) out.push("sandbox");
  return out;
}

/**
 * The hub's view of one environment's Pterodactyl access: only what differs
 * from the admin's server list, and only servers still on it.
 */
export function pteroScope(access: PteroAccess | undefined, ptero: PteroSettings): { base: PteroAccess["base"]; servers: Record<string, string> } | undefined {
  if (!access) return undefined;
  const listed = new Set(ptero.servers.map((s) => s.id));
  const servers = Object.fromEntries(Object.entries(access.servers ?? {}).filter(([id]) => listed.has(id)));
  if (access.base === "inherit" && !Object.keys(servers).length) return undefined;
  return { base: access.base, servers };
}

export interface HubEnvEntry {
  name: string;
  tokenHash: string;
  modules: string[];
  scopes?: Record<string, unknown>;
}

export interface HubState {
  publicUrl: string;
  modules: Record<string, unknown>;
  envs: HubEnvEntry[];
}

export function buildHubState(input: {
  envs: Record<string, EnvRecord>;
  ptero: PteroSettings;
  codemaps?: CodemapSettings;
  sandbox?: SandboxSettings;
  publicUrl: string;
  gitCredentials?: GitCredential[];
  giteaServers?: GiteaServer[];
  gitAccess?: GitAccess;
  owners?: Record<string, string>;
}): HubState {
  const modules: Record<string, unknown> = {};
  const git = { gitCredentials: input.gitCredentials ?? [], giteaServers: input.giteaServers ?? [] };
  const access = input.gitAccess ?? DEFAULT_GIT_ACCESS;
  // A Gitea token can also authenticate Git HTTP; explicit Git credentials win.
  const hosts = [...git.gitCredentials];
  for (const server of git.giteaServers) {
    const url = new URL(server.url);
    if (!hosts.some((g) => g.host === url.host)) hosts.push({ host: url.host, token: server.token, allowHttp: url.protocol === "http:", updatedAt: server.updatedAt });
  }
  if (hosts.length || git.giteaServers.length) modules.git = {
    hosts: hosts.map((g) => ({ host: g.host, scheme: g.allowHttp ? "http" : "https", auth: g.kind === "github-app"
      ? { kind: g.kind, appId: g.appId, installationId: g.installationId, privateKey: g.privateKey, ...(g.apiUrl ? {apiUrl:g.apiUrl} : {}) }
      : { kind: "token", username: g.username || defaultGitUsername(g.host), token: g.token } })),
    gitea: git.giteaServers.map((g) => ({ id: giteaServerId(g.url), url: g.url, token: g.token })),
    protectedBranches: ["master", "main"],
    defaultAllow: validRepoGlobs(access.defaultAllow) ? access.defaultAllow : [],
  };
  const ptero = pteroHubConfig(input.ptero);
  if (ptero) modules.ptero = ptero;
  // Pushed even while off, so the dashboard can still show and manage stored maps.
  if (input.codemaps && (input.codemaps.enabled || input.codemaps.repos.length)) modules.codemap = codemapHubConfig(input.codemaps);
  const sandbox = input.sandbox ? sandboxHubConfig(input.sandbox) : undefined;
  if (sandbox) modules.sandbox = sandbox;
  const envs = Object.entries(input.envs)
    .map(([name, rec]) => ({ name, rec, modules: modulesFor(rec, input.ptero, input.codemaps, input.sandbox, git) }))
    .filter((e) => e.rec.mcpToken && e.modules.length)
    .map((e) => {
      const entry: HubEnvEntry = { name: e.name, tokenHash: tokenHash(e.rec.mcpToken as string), modules: e.modules };
      const scope = e.modules.includes("ptero") ? pteroScope(e.rec.pteroAccess, input.ptero) : undefined;
      if (scope) entry.scopes = { ptero: scope };
      if (e.modules.includes("git")) {
        const owner = e.rec.role === "worker" ? undefined : input.owners?.[e.name];
        const repos = owner && Object.hasOwn(access.users, owner) ? access.users[owner] : access.defaultAllow;
        entry.scopes = { ...entry.scopes, git: { repos: validRepoGlobs(repos) ? repos : [] } };
      }
      return entry;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { publicUrl: input.publicUrl, modules, envs };
}

/** One entry of the hub's audit log (GET /admin/audit). */
export interface HubAuditEntry {
  seq: number;
  at: number;
  env?: string;
  module: string;
  action: string;
  target?: string;
  detail?: Record<string, unknown>;
  outcome: "ok" | "error";
  error?: string;
  by?: "agent" | "admin" | "hub";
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
  audit(after: number, limit = 500): Promise<{ epoch: string; head: number; entries: HubAuditEntry[] }> {
    return call("GET", `/admin/audit?after=${Math.max(0, Math.floor(after))}&limit=${limit}`);
  },
};
