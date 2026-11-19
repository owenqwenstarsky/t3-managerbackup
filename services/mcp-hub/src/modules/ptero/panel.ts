/**
 * The only file that knows the Pterodactyl HTTP API. It talks to the panel's
 * Client API (/api/client, ptlc_ keys), which can't create, delete, suspend or
 * reinstall servers, and to Wings through the signed URLs the panel hands out.
 *
 * There is deliberately no generic request(): every allowed endpoint is one
 * method, and endpoints that aren't allowed (reinstall, backups, subusers,
 * schedules, allocations, settings, the Application API) aren't written here.
 */
import type { Readable } from "node:stream";
import { ToolError } from "../../errors.js";
import { VERSION } from "../../version.js";

export const PANEL_TIMEOUT_MS = 30_000;
const LONG_TIMEOUT_MS = 10 * 60_000;
const TRANSFER_TIMEOUT_MS = 60 * 60_000;

// ---------------------------------------------------------------- types --

export interface Account {
  id: number;
  username: string;
  email: string;
  admin: boolean;
}

export interface PanelServer {
  id: string;
  uuid: string;
  name: string;
  description: string;
  node: string;
  isOwner: boolean;
  /** The API user's subuser permissions on this server ("*" for the owner or an admin). */
  permissions: string[];
  status: string | null;
  suspended: boolean;
  installing: boolean;
  transferring: boolean;
  limits: { memoryMb: number; swapMb: number; diskMb: number; cpuPercent: number };
  databaseLimit: number | null;
  allocation?: { ip: string; alias: string | null; port: number };
  dockerImage: string;
  invocation: string;
}

export interface Resources {
  state: string;
  suspended: boolean;
  memoryBytes: number;
  cpuAbsolute: number;
  diskBytes: number;
  rxBytes: number;
  txBytes: number;
  uptimeMs: number;
}

export interface FileEntry {
  name: string;
  mode: string;
  size: number;
  isFile: boolean;
  isSymlink: boolean;
  mimetype: string;
  modifiedAt: number;
}

export interface Database {
  id: string;
  name: string;
  username: string;
  host: string;
  port: number;
  connectionsFrom: string;
  maxConnections: number;
  password?: string;
}

export interface StartupVariable {
  name: string;
  description: string;
  envVariable: string;
  defaultValue: string;
  serverValue: string | null;
  isEditable: boolean;
  rules: string;
}

export interface Startup {
  variables: StartupVariable[];
  startupCommand: string;
  rawStartupCommand: string;
  dockerImages: Record<string, string>;
}

export interface ActivityEntry {
  event: string;
  description: string | null;
  actor: string | null;
  ip: string | null;
  isApi: boolean;
  timestamp: string;
  properties: Record<string, unknown>;
}

export interface Page<T> {
  items: T[];
  currentPage: number;
  totalPages: number;
  total: number;
}

export type PowerSignal = "start" | "stop" | "restart" | "kill";

export interface PullOptions {
  url: string;
  directory: string;
  filename?: string;
  foreground: boolean;
}

/** Everything the tools may do on the panel and Wings. Tests replace it. */
export interface PanelClient {
  account(): Promise<Account>;
  listServers(page: number, all?: boolean): Promise<Page<PanelServer>>;
  server(id: string): Promise<PanelServer>;
  resources(id: string): Promise<Resources>;
  power(id: string, signal: PowerSignal): Promise<void>;
  command(id: string, command: string): Promise<void>;
  websocket(id: string): Promise<{ token: string; socket: string }>;
  listFiles(id: string, directory: string): Promise<FileEntry[]>;
  fileContents(id: string, file: string): Promise<Uint8Array>;
  downloadUrl(id: string, file: string): Promise<string>;
  writeFile(id: string, file: string, content: Uint8Array | string): Promise<void>;
  rename(id: string, root: string, files: { from: string; to: string }[]): Promise<void>;
  copy(id: string, location: string): Promise<void>;
  createFolder(id: string, root: string, name: string): Promise<void>;
  compress(id: string, root: string, files: string[]): Promise<FileEntry>;
  decompress(id: string, root: string, file: string): Promise<void>;
  deleteFiles(id: string, root: string, files: string[]): Promise<void>;
  uploadUrl(id: string): Promise<string>;
  pull(id: string, opts: PullOptions): Promise<void>;
  databases(id: string, withPasswords: boolean): Promise<Database[]>;
  createDatabase(id: string, name: string, remote: string): Promise<Database>;
  deleteDatabase(id: string, databaseId: string): Promise<void>;
  startup(id: string): Promise<Startup>;
  setStartupVariable(id: string, key: string, value: string): Promise<StartupVariable>;
  activity(id: string, perPage: number): Promise<ActivityEntry[]>;
  /** GET a signed Wings download URL. */
  wingsDownload(url: string): Promise<{ body: ReadableStream<Uint8Array>; size?: number }>;
  /** POST one file to a signed Wings upload URL (multipart field "files"), streaming exactly `size` bytes. */
  wingsUpload(url: string, directory: string, name: string, body: Readable | AsyncIterable<Uint8Array>, size: number): Promise<void>;
  /** Is the node behind a websocket URL reachable over HTTPS from here? */
  wingsProbe(socketUrl: string): Promise<{ reachable: boolean; detail: string }>;
}

// --------------------------------------------------------------- errors --

/** An HTTP failure from the panel or Wings. status 0 = never got a response. */
export class PanelError extends Error {
  override name = "PanelError";
  constructor(
    readonly status: number,
    message: string,
    readonly opts: { code?: string; permission?: string; retryAfterMs?: number; refused?: boolean; what?: string } = {},
  ) {
    super(message);
  }
}

export function retryable(e: unknown, idempotent: boolean): boolean {
  if (!(e instanceof PanelError)) return false;
  // Rejected by the rate limiter or never connected: nothing ran, safe for anything.
  if (e.status === 429 || (e.status === 0 && e.opts.refused)) return true;
  if (!idempotent) return false;
  return e.status === 0 || e.status === 500 || e.status === 502 || e.status === 503 || e.status === 504;
}

export interface RetryOptions {
  idempotent: boolean;
  attempts?: number;
  baseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions): Promise<T> {
  const attempts = o.attempts ?? 3;
  const base = o.baseMs ?? 500;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts || !retryable(e, o.idempotent)) throw e;
      const hinted = e instanceof PanelError ? e.opts.retryAfterMs : undefined;
      await sleep(Math.min(hinted ?? base * 3 ** (i - 1), 20_000));
    }
  }
}

const KEY_PATTERN = /ptl[a-z]_[A-Za-z0-9]{6,}/g;

export function redact(s: string): string {
  return s.replace(KEY_PATTERN, (k) => `${k.slice(0, 5)}…`);
}

/**
 * Who reads an error: "agent" (an MCP tool result, with advice on what to do
 * next) or "admin" (the T3 Manager dashboard, plain status only).
 */
export type ErrorAudience = "agent" | "admin";

/** Text for any error the ptero tools or the dashboard's checks can raise. */
export function describeError(e: unknown, audience: ErrorAudience = "agent"): string {
  const agent = audience === "agent";
  const hint = (s: string) => (agent ? ` ${s}` : "");
  if (e instanceof ToolError) return redact(e.message);
  if (e instanceof PanelError) {
    const detail = e.message ? `: ${redact(e.message).replace(/[.\s]+$/, "")}` : "";
    const what = e.opts.what ? ` (${e.opts.what})` : "";
    switch (true) {
      case e.status === 0:
        return `Couldn't reach Pterodactyl${what}${detail}. The panel or the node may be down, or the MCP hub can't reach it.${hint("Tell the user rather than retrying in a loop.")}`;
      case e.status === 401:
        return agent
          ? "The panel rejected the MCP hub's API key. An admin should check it in the T3 Manager dashboard (Settings → Pterodactyl)."
          : "The panel rejected the API key. Check it under Settings → Pterodactyl.";
      case e.status === 403:
        return (
          `The panel doesn't allow this${what}${e.opts.permission ? `: the API user needs the "${e.opts.permission}" subuser permission on that server` : ""}.` +
          hint("Ask the user to do it in the panel, or an admin to grant the permission there.")
        );
      case e.status === 404:
        return `Not found on the panel${what}${detail}.${hint("Check the path or name (ptero_list_files lists a directory).")}`;
      case e.status === 409:
        return `The server is busy (installing, transferring, restoring or suspended)${detail}.${hint("Try again later.")}`;
      case e.status === 413:
        return `Too large for the panel${what}${detail}.`;
      case e.status === 429:
        return `The panel's rate limit was hit; it's shared by every environment.${hint("Wait a minute, and avoid calling tools in tight loops.")}`;
      case e.status === 400 || e.status === 422:
        return `The panel refused the request${what}${detail}.`;
      case e.status === 502 || e.status === 504:
        return `The node running the server (Wings) didn't respond or refused${what}${detail}. The server may be offline or the node down.`;
      default:
        return `The panel answered ${e.status}${what}${detail}.${hint("Try again later; tell the user if it persists.")}`;
    }
  }
  if (e instanceof Error) return redact(e.message);
  return redact(String(e));
}

// ------------------------------------------------------------ normalize --

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : d);
const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const attrs = (v: unknown): Obj => obj(obj(v).attributes);
const list = (v: unknown): unknown[] => (Array.isArray(obj(v).data) ? (obj(v).data as unknown[]) : []);

export function toServer(raw: unknown, meta?: unknown): PanelServer {
  const a = attrs(raw);
  const limits = obj(a.limits);
  const allocs = list(obj(a.relationships).allocations).map(attrs);
  const def = allocs.find((x) => x.is_default === true) ?? allocs[0];
  const m = obj(meta);
  const isOwner = a.server_owner === true || m.is_server_owner === true;
  const perms = Array.isArray(m.user_permissions) ? (m.user_permissions as unknown[]).map((p) => str(p)) : isOwner ? ["*"] : [];
  return {
    id: str(a.identifier),
    uuid: str(a.uuid),
    name: str(a.name),
    description: str(a.description),
    node: str(a.node),
    isOwner,
    permissions: perms,
    status: typeof a.status === "string" ? a.status : null,
    suspended: a.is_suspended === true || a.status === "suspended",
    installing: a.is_installing === true || a.status === "installing",
    transferring: a.is_transferring === true,
    limits: { memoryMb: num(limits.memory), swapMb: num(limits.swap), diskMb: num(limits.disk), cpuPercent: num(limits.cpu) },
    databaseLimit: typeof obj(a.feature_limits).databases === "number" ? (obj(a.feature_limits).databases as number) : null,
    allocation: def ? { ip: str(def.ip), alias: typeof def.ip_alias === "string" ? def.ip_alias : null, port: num(def.port) } : undefined,
    dockerImage: str(a.docker_image),
    invocation: str(a.invocation),
  };
}

export function toFile(raw: unknown): FileEntry {
  const a = attrs(raw);
  const modified = Date.parse(str(a.modified_at));
  return {
    name: str(a.name),
    mode: str(a.mode),
    size: num(a.size),
    isFile: a.is_file !== false,
    isSymlink: a.is_symlink === true,
    mimetype: str(a.mimetype),
    modifiedAt: Number.isFinite(modified) ? modified : 0,
  };
}

export function toDatabase(raw: unknown): Database {
  const a = attrs(raw);
  const host = obj(a.host);
  const pw = attrs(obj(a.relationships).password).password;
  return {
    id: str(a.id),
    name: str(a.name),
    username: str(a.username),
    host: str(host.address),
    port: num(host.port, 3306),
    connectionsFrom: str(a.connections_from, "%"),
    maxConnections: num(a.max_connections),
    ...(typeof pw === "string" ? { password: pw } : {}),
  };
}

function toVariable(raw: unknown): StartupVariable {
  const a = attrs(raw);
  return {
    name: str(a.name),
    description: str(a.description),
    envVariable: str(a.env_variable),
    defaultValue: str(a.default_value),
    serverValue: a.server_value === null || a.server_value === undefined ? null : str(a.server_value),
    isEditable: a.is_editable === true,
    rules: str(a.rules),
  };
}

// --------------------------------------------------------------- client --

export interface HttpClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  retryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface Req {
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  raw?: Uint8Array | string;
  timeoutMs?: number;
  /** The subuser permission the call needs (named in 403 messages). */
  permission?: string;
  /** Short description of the call for messages ("reading /server.properties"). */
  what?: string;
  idempotent?: boolean;
  expect?: "json" | "bytes" | "none";
}

const enc = encodeURIComponent;

function parseRetryAfter(h: Headers): number | undefined {
  const ra = h.get("retry-after");
  if (ra) {
    const s = Number(ra);
    if (Number.isFinite(s)) return Math.max(0, s * 1000);
    const at = Date.parse(ra);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  const reset = Number(h.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - Date.now());
  return undefined;
}

function errorDetail(body: string): { detail: string; code?: string } {
  try {
    const j = JSON.parse(body) as { errors?: { code?: string; detail?: string }[]; message?: string; error?: string };
    if (Array.isArray(j.errors) && j.errors.length) {
      return { detail: j.errors.map((x) => x.detail ?? x.code ?? "").filter(Boolean).join("; "), code: j.errors[0]?.code };
    }
    return { detail: j.message ?? j.error ?? "" };
  } catch {
    return { detail: body.replace(/\s+/g, " ").trim().slice(0, 300) };
  }
}

// Wrapper messages undici puts around the real failure.
const GENERIC_FETCH_MESSAGES = new Set(["fetch failed", "Request was cancelled.", "The operation was aborted."]);

/**
 * The innermost useful error in a fetch failure. undici nests them, e.g.
 * TypeError("fetch failed") → DOMException("Request was cancelled.") →
 * RequestAbortedError("Proxy response (502) !== 200 when HTTP Tunneling").
 */
function rootCause(e: unknown): { message: string; code?: string } {
  let message = e instanceof Error ? e.message : String(e);
  let code: string | undefined;
  let cur: unknown = e;
  for (let depth = 0; depth < 8 && cur && typeof cur === "object"; depth++) {
    const c = cur as { message?: unknown; code?: unknown; cause?: unknown };
    if (typeof c.code === "string" && c.code) code = c.code;
    if (typeof c.message === "string" && c.message && !GENERIC_FETCH_MESSAGES.has(c.message)) message = c.message;
    cur = c.cause;
  }
  return { message, code };
}

const PROXY_TUNNEL = /^Proxy response \((\d+)\) !== 200 when HTTP Tunneling$/;

function networkError(e: unknown, what?: string): PanelError {
  const err = e as Error;
  if (err.name === "TimeoutError" || err.name === "AbortError") return new PanelError(0, "timed out", { what });
  const root = rootCause(e);
  const tunnel = PROXY_TUNNEL.exec(root.message);
  if (tunnel) {
    // tailscaled's outbound proxy (see docker-entrypoint.sh) couldn't open the
    // connection; nothing reached the panel, so a retry is safe.
    return new PanelError(0, `the MCP hub's Tailscale proxy couldn't connect (HTTP ${tunnel[1]}); check that the hub is on the tailnet and the ACLs let it reach this host`, {
      refused: true,
      what,
    });
  }
  const refused = root.code === "ECONNREFUSED" || root.code === "ENOTFOUND" || root.code === "EAI_AGAIN";
  return new PanelError(0, root.message, { refused, what });
}

export class HttpPanelClient implements PanelClient {
  private readonly fetch: typeof fetch;
  private readonly base: string;

  constructor(
    panelUrl: string,
    private readonly apiKey: string,
    private readonly o: HttpClientOptions = {},
  ) {
    this.fetch = o.fetch ?? globalThis.fetch;
    this.base = `${panelUrl.replace(/\/+$/, "")}/api/client`;
  }

  private async req<T = unknown>(method: string, path: string, r: Req = {}): Promise<T> {
    const idempotent = r.idempotent ?? (method === "GET" || method === "PUT" || method === "DELETE");
    return withRetry(() => this.once<T>(method, path, r), { idempotent, baseMs: this.o.retryBaseMs, sleep: this.o.sleep });
  }

  private async once<T>(method: string, path: string, r: Req): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(r.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
      "User-Agent": `t3m-mcp-hub/${VERSION}`,
    };
    let body: string | Uint8Array | undefined;
    if (r.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(r.json);
    } else if (r.raw !== undefined) {
      headers["Content-Type"] = "text/plain";
      body = r.raw;
    }
    let res: Response;
    try {
      res = await this.fetch(url, { method, headers, body: body as BodyInit | undefined, signal: AbortSignal.timeout(r.timeoutMs ?? this.o.timeoutMs ?? PANEL_TIMEOUT_MS) });
    } catch (e) {
      throw networkError(e, r.what);
    }
    if (!res.ok) {
      const { detail, code } = errorDetail(await res.text().catch(() => ""));
      throw new PanelError(res.status, detail, { code, permission: r.permission, retryAfterMs: res.status === 429 ? parseRetryAfter(res.headers) : undefined, what: r.what });
    }
    const expect = r.expect ?? "json";
    if (expect === "none") {
      await res.arrayBuffer().catch(() => undefined);
      return undefined as T;
    }
    if (expect === "bytes") return new Uint8Array(await res.arrayBuffer()) as T;
    const text = await res.text();
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw new PanelError(502, "the panel sent something that isn't JSON (is the panel URL right?)", { what: r.what });
    }
  }

  async account(): Promise<Account> {
    const a = attrs(await this.req("GET", "/account", { what: "account" }));
    return { id: num(a.id), username: str(a.username), email: str(a.email), admin: a.admin === true || a.root_admin === true };
  }

  async listServers(page: number, all = false): Promise<Page<PanelServer>> {
    const j = obj(await this.req("GET", "", { query: { page, per_page: 50, type: all ? "admin-all" : undefined }, what: "listing servers" }));
    const p = obj(obj(j.meta).pagination);
    return {
      items: list(j).map((s) => toServer(s)),
      currentPage: num(p.current_page, page),
      totalPages: num(p.total_pages, 1),
      total: num(p.total),
    };
  }

  async server(id: string): Promise<PanelServer> {
    const j = obj(await this.req("GET", `/servers/${enc(id)}`, { what: "server details" }));
    return toServer(j, j.meta);
  }

  async resources(id: string): Promise<Resources> {
    const a = attrs(await this.req("GET", `/servers/${enc(id)}/resources`, { what: "resource usage" }));
    const r = obj(a.resources);
    return {
      state: str(a.current_state, "unknown"),
      suspended: a.is_suspended === true,
      memoryBytes: num(r.memory_bytes),
      cpuAbsolute: num(r.cpu_absolute),
      diskBytes: num(r.disk_bytes),
      rxBytes: num(r.network_rx_bytes),
      txBytes: num(r.network_tx_bytes),
      uptimeMs: num(r.uptime),
    };
  }

  async power(id: string, signal: PowerSignal): Promise<void> {
    const permission = signal === "start" ? "control.start" : signal === "restart" ? "control.restart" : "control.stop";
    await this.req("POST", `/servers/${enc(id)}/power`, { json: { signal }, expect: "none", permission, what: `power ${signal}` });
  }

  async command(id: string, command: string): Promise<void> {
    await this.req("POST", `/servers/${enc(id)}/command`, { json: { command }, expect: "none", permission: "control.console", what: "console command" });
  }

  async websocket(id: string): Promise<{ token: string; socket: string }> {
    const d = obj(obj(await this.req("GET", `/servers/${enc(id)}/websocket`, { permission: "websocket.connect", what: "console connection" })).data);
    return { token: str(d.token), socket: str(d.socket) };
  }

  async listFiles(id: string, directory: string): Promise<FileEntry[]> {
    const j = await this.req("GET", `/servers/${enc(id)}/files/list`, { query: { directory }, permission: "file.read", what: `listing ${directory}` });
    return list(j).map(toFile);
  }

  async fileContents(id: string, file: string): Promise<Uint8Array> {
    return this.req("GET", `/servers/${enc(id)}/files/contents`, { query: { file }, expect: "bytes", permission: "file.read-content", what: `reading ${file}` });
  }

  async downloadUrl(id: string, file: string): Promise<string> {
    const a = attrs(await this.req("GET", `/servers/${enc(id)}/files/download`, { query: { file }, permission: "file.read-content", what: `downloading ${file}` }));
    return str(a.url);
  }

  async writeFile(id: string, file: string, content: Uint8Array | string): Promise<void> {
    // Overwriting with the same content is harmless, so a retry is fine.
    await this.req("POST", `/servers/${enc(id)}/files/write`, { query: { file }, raw: content, expect: "none", idempotent: true, permission: "file.update", what: `writing ${file}` });
  }

  async rename(id: string, root: string, files: { from: string; to: string }[]): Promise<void> {
    await this.req("PUT", `/servers/${enc(id)}/files/rename`, { json: { root, files }, expect: "none", idempotent: false, permission: "file.update", what: "renaming" });
  }

  async copy(id: string, location: string): Promise<void> {
    await this.req("POST", `/servers/${enc(id)}/files/copy`, { json: { location }, expect: "none", permission: "file.create", what: `copying ${location}` });
  }

  async createFolder(id: string, root: string, name: string): Promise<void> {
    await this.req("POST", `/servers/${enc(id)}/files/create-folder`, { json: { root, name }, expect: "none", idempotent: true, permission: "file.create", what: `creating folder ${name}` });
  }

  async compress(id: string, root: string, files: string[]): Promise<FileEntry> {
    const j = await this.req("POST", `/servers/${enc(id)}/files/compress`, { json: { root, files }, timeoutMs: LONG_TIMEOUT_MS, permission: "file.archive", what: "compressing" });
    return toFile(j);
  }

  async decompress(id: string, root: string, file: string): Promise<void> {
    await this.req("POST", `/servers/${enc(id)}/files/decompress`, { json: { root, file }, expect: "none", timeoutMs: LONG_TIMEOUT_MS, permission: "file.archive", what: `extracting ${file}` });
  }

  async deleteFiles(id: string, root: string, files: string[]): Promise<void> {
    await this.req("POST", `/servers/${enc(id)}/files/delete`, { json: { root, files }, expect: "none", idempotent: true, permission: "file.delete", what: "deleting" });
  }

  async uploadUrl(id: string): Promise<string> {
    const a = attrs(await this.req("GET", `/servers/${enc(id)}/files/upload`, { permission: "file.create", what: "upload link" }));
    return str(a.url);
  }

  async pull(id: string, o: PullOptions): Promise<void> {
    await this.req("POST", `/servers/${enc(id)}/files/pull`, {
      json: { url: o.url, directory: o.directory, ...(o.filename ? { filename: o.filename } : {}), use_header: true, foreground: o.foreground },
      expect: "none",
      timeoutMs: LONG_TIMEOUT_MS,
      permission: "file.create",
      what: "downloading from URL",
    });
  }

  async databases(id: string, withPasswords: boolean): Promise<Database[]> {
    const j = await this.req("GET", `/servers/${enc(id)}/databases`, {
      query: { include: withPasswords ? "password" : undefined },
      permission: withPasswords ? "database.view_password" : "database.read",
      what: "listing databases",
    });
    return list(j).map(toDatabase);
  }

  async createDatabase(id: string, name: string, remote: string): Promise<Database> {
    const j = await this.req("POST", `/servers/${enc(id)}/databases`, { json: { database: name, remote }, permission: "database.create", what: "creating a database" });
    return toDatabase(j);
  }

  async deleteDatabase(id: string, databaseId: string): Promise<void> {
    await this.req("DELETE", `/servers/${enc(id)}/databases/${enc(databaseId)}`, { expect: "none", permission: "database.delete", what: "deleting a database" });
  }

  async startup(id: string): Promise<Startup> {
    const j = obj(await this.req("GET", `/servers/${enc(id)}/startup`, { permission: "startup.read", what: "startup settings" }));
    const m = obj(j.meta);
    const images = obj(m.docker_images);
    return {
      variables: list(j).map(toVariable),
      startupCommand: str(m.startup_command),
      rawStartupCommand: str(m.raw_startup_command),
      dockerImages: Object.fromEntries(Object.entries(images).map(([k, v]) => [k, str(v)])),
    };
  }

  async setStartupVariable(id: string, key: string, value: string): Promise<StartupVariable> {
    return toVariable(await this.req("PUT", `/servers/${enc(id)}/startup/variable`, { json: { key, value }, permission: "startup.update", what: `setting ${key}` }));
  }

  async activity(id: string, perPage: number): Promise<ActivityEntry[]> {
    const j = await this.req("GET", `/servers/${enc(id)}/activity`, { query: { per_page: perPage, sort: "-timestamp", include: "actor" }, permission: "activity.read", what: "activity log" });
    return list(j).map((raw) => {
      const a = attrs(raw);
      const actor = attrs(obj(a.relationships).actor);
      return {
        event: str(a.event),
        description: typeof a.description === "string" ? a.description : null,
        actor: str(actor.username) || null,
        ip: typeof a.ip === "string" ? a.ip : null,
        isApi: a.is_api === true,
        timestamp: str(a.timestamp),
        properties: obj(a.properties),
      };
    });
  }

  async wingsDownload(url: string): Promise<{ body: ReadableStream<Uint8Array>; size?: number }> {
    let res: Response;
    try {
      res = await this.fetch(url, { headers: { "User-Agent": `t3m-mcp-hub/${VERSION}` }, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
    } catch (e) {
      throw networkError(e, "downloading from the node");
    }
    if (!res.ok || !res.body) {
      const { detail } = errorDetail(await res.text().catch(() => ""));
      throw new PanelError(res.status, detail, { what: "downloading from the node" });
    }
    const length = res.headers.get("content-length");
    const encoding = res.headers.get("content-encoding")?.toLowerCase();
    // Fetch decodes compressed responses, but the header describes the wire bytes.
    const size = length !== null && (!encoding || encoding === "identity") ? Number(length) : NaN;
    return { body: res.body, size: Number.isSafeInteger(size) && size >= 0 ? size : undefined };
  }

  async wingsUpload(url: string, directory: string, name: string, body: Readable | AsyncIterable<Uint8Array>, size: number): Promise<void> {
    const u = new URL(url);
    u.searchParams.set("directory", directory);
    const boundary = `----t3m${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name.replace(/[\r\n]/g, "_").replace(/["\\]/g, "\\$&")}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    async function* stream(): AsyncGenerator<Uint8Array> {
      yield head;
      let seen = 0;
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        seen += chunk.length;
        if (seen > size) throw new Error(`got more than the announced ${size} bytes`);
        yield chunk;
      }
      if (seen !== size) throw new Error(`the upload stopped after ${seen} of ${size} bytes`);
      yield tail;
    }
    let res: Response;
    try {
      res = await this.fetch(u, {
        method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(head.length + size + tail.length),
          "User-Agent": `t3m-mcp-hub/${VERSION}`,
        },
        body: stream() as unknown as BodyInit,
        duplex: "half",
        signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      } as RequestInit);
    } catch (e) {
      throw networkError(e, "uploading to the node");
    }
    if (!res.ok) {
      const { detail } = errorDetail(await res.text().catch(() => ""));
      throw new PanelError(res.status, detail, { what: "uploading to the node" });
    }
    await res.arrayBuffer().catch(() => undefined);
  }

  async wingsProbe(socketUrl: string): Promise<{ reachable: boolean; detail: string }> {
    let probe: URL;
    try {
      probe = new URL(socketUrl);
    } catch {
      return { reachable: false, detail: `the panel gave an invalid console URL (${socketUrl})` };
    }
    probe.protocol = probe.protocol === "ws:" ? "http:" : "https:";
    probe.pathname = "/api/system";
    probe.search = "";
    try {
      const res = await this.fetch(probe, { signal: AbortSignal.timeout(8000) });
      await res.arrayBuffer().catch(() => undefined);
      // Any answer (401 without a node token is normal) means it's reachable.
      return { reachable: true, detail: `${probe.host} answered ${res.status}` };
    } catch (e) {
      return { reachable: false, detail: `${probe.host}: ${networkError(e).message}` };
    }
  }
}
