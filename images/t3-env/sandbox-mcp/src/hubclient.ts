/**
 * SandboxClient over the MCP hub (POST <hub>/api/sandbox/<route>, this
 * environment's token). The hub holds the provider key and decides what this
 * environment may do; file contents go straight to and from the provider
 * through short-lived URLs the hub signs, so they never pass through the hub.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { ConfigError, type HubAccess, parseConfig, readHubAccess, type SandboxConfig } from "./config.js";
import { type CreateParams, type FileInfo, ProviderError, type SandboxClient, type SandboxInfo, ToolError, withRetry } from "./provider.js";
import { LABEL_SESSION } from "./labels.js";

/** Long enough for a create, which waits until the sandbox is ready (up to 5 minutes). */
const CALL_TIMEOUT_MS = 6 * 60_000;

type Fetch = typeof fetch;

export async function hubCall<T>(hub: HubAccess, route: string, body: Record<string, unknown>, fetchImpl: Fetch = fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(`${hub.url}/api/sandbox/${route}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (e) {
    const err = e as Error & { cause?: Error };
    throw new ProviderError(0, "hub", err.cause?.message ?? err.message);
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = undefined;
  }
  if (res.ok) return data as T;
  const message = (data as { error?: unknown } | undefined)?.error;
  // The hub's messages are written for agents (and never name the provider).
  if (typeof message === "string") {
    if (res.status === 401 || res.status === 403 || res.status === 503) throw new ConfigError(message);
    if (res.status === 400) throw new ToolError(message);
    throw new ProviderError(res.status, "hub", message);
  }
  throw new ProviderError(res.status, "hub", res.statusText || `HTTP ${res.status}`);
}

/** Reads hub.json and asks the hub for this environment's limits. */
export async function loadConfig(fetchImpl: Fetch = fetch): Promise<SandboxConfig> {
  const hub = readHubAccess();
  return parseConfig(await withRetry(() => hubCall(hub, "config", {}, fetchImpl), 2, 500), hub);
}

export class HubClient implements SandboxClient {
  constructor(
    private readonly cfg: Pick<SandboxConfig, "hub" | "home" | "transferRoots" | "staging">,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private call<T>(route: string, body: Record<string, unknown>): Promise<T> {
    return hubCall<T>(this.cfg.hub, route, body, this.fetchImpl);
  }

  /** Reads that are safe to repeat. */
  private read<T>(route: string, body: Record<string, unknown>): Promise<T> {
    return withRetry(() => this.call<T>(route, body));
  }

  async create(p: CreateParams): Promise<SandboxInfo> {
    // The hub sets the labels, auto-stop time and provider environment itself; only the session is ours.
    const session = p.labels[LABEL_SESSION];
    if (!session) throw new ToolError("internal: no session label");
    const r = await this.call<{ sandbox: SandboxInfo }>("create", { name: p.name, size: p.size, fromSnapshot: p.fromSnapshot, envVars: p.envVars, session });
    return r.sandbox;
  }

  async list(labels: Record<string, string>): Promise<SandboxInfo[]> {
    const session = labels[LABEL_SESSION];
    const r = await this.read<{ sandboxes: SandboxInfo[] }>("list", session ? { session } : {});
    return r.sandboxes;
  }

  async get(id: string): Promise<SandboxInfo> {
    return (await this.read<{ sandbox: SandboxInfo }>("get", { id })).sandbox;
  }

  async remove(id: string): Promise<void> {
    await this.call("remove", { id });
  }

  async extend(id: string): Promise<void> {
    await this.call("extend", { id });
  }

  async homeDir(): Promise<string> {
    return this.cfg.home;
  }

  async transferDirs(): Promise<{ roots: string[]; staging: string }> {
    return { roots: this.cfg.transferRoots, staging: this.cfg.staging };
  }

  run(id: string, command: string, timeoutSec: number): Promise<{ exitCode: number; output: string }> {
    return this.call("run", { id, command, timeoutSec: Math.max(1, Math.round(timeoutSec)) });
  }

  async startCommand(id: string, command: string): Promise<string> {
    return (await this.call<{ processId: string }>("start", { id, command })).processId;
  }

  async commandExitCode(id: string, processId: string): Promise<number | undefined> {
    const r = await this.read<{ exitCode: number | null }>("status", { id, processId });
    return r.exitCode ?? undefined;
  }

  async stopCommand(id: string, processId: string): Promise<void> {
    await this.call("stop", { id, processId });
  }

  async upload(id: string, localPath: string, remotePath: string): Promise<void> {
    const { size } = await stat(localPath);
    const url = await this.read<{ url: string; method: string }>("uploadUrl", { id, path: remotePath });
    let res: Response;
    try {
      res = await this.fetchImpl(url.url, {
        method: url.method,
        headers: { "content-length": String(size), "content-type": "application/octet-stream" },
        body: Readable.toWeb(createReadStream(localPath)) as ReadableStream,
        duplex: "half",
      } as RequestInit);
    } catch (e) {
      throw new ProviderError(0, undefined, (e as Error & { cause?: Error }).cause?.message ?? (e as Error).message);
    }
    if (!res.ok) throw new ProviderError(res.status, undefined, `upload failed: ${(await res.text().catch(() => "")).slice(0, 300) || res.statusText}`);
  }

  async fileInfo(id: string, remotePath: string): Promise<FileInfo> {
    return this.read<FileInfo>("fileInfo", { id, path: remotePath });
  }

  async download(id: string, remotePath: string, localPath: string): Promise<void> {
    const url = await this.read<{ url: string; method: string }>("downloadUrl", { id, path: remotePath });
    let res: Response;
    try {
      res = await this.fetchImpl(url.url, { method: url.method || "GET" });
    } catch (e) {
      throw new ProviderError(0, undefined, (e as Error & { cause?: Error }).cause?.message ?? (e as Error).message);
    }
    if (!res.ok || !res.body) throw new ProviderError(res.status, undefined, `download failed: ${(await res.text().catch(() => "")).slice(0, 300) || res.statusText}`);
    await pipeline(Readable.fromWeb(res.body as WebReadableStream), createWriteStream(localPath));
  }
}
