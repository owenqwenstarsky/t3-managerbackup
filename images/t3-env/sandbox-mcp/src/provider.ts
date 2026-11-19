/**
 * The sandbox provider: a thin, testable layer over boat.dev's SDK
 * (@boatdev/sdk). The tools only use SandboxClient, so tests run against a
 * fake, and switching provider or upgrading the SDK only touches this file.
 *
 * Nothing in here that reaches an agent names the provider: errors say
 * "the sandbox provider".
 */
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { BoatApi, Configuration, FetchError, ResponseError, type Sandbox } from "@boatdev/sdk";
import type { SandboxConfig } from "./config.js";

export const DEFAULT_API_URL = "https://boat.dev/api/v1";

/** Machine sizes, smallest first. Disk isn't in the API's sandbox object. */
export const SIZES = {
  small: { cpu: 2, memory: 4, disk: 51 },
  default: { cpu: 4, memory: 8, disk: 51 },
  large: { cpu: 8, memory: 16, disk: 111 },
  xlarge: { cpu: 16, memory: 32, disk: 251 },
} as const;
export type Size = keyof typeof SIZES;
export const SIZE_NAMES = Object.keys(SIZES) as Size[];
export const sizeRank = (s: Size) => SIZE_NAMES.indexOf(s);
export const describeSize = (s: Size) => `${SIZES[s].cpu} vCPU, ${SIZES[s].memory} GB RAM, ${SIZES[s].disk} GB disk`;

export interface SandboxInfo {
  id: string;
  name: string;
  state: string;
  labels: Record<string, string>;
  size?: string;
  cpu: number;
  memory: number;
  disk: number;
  createdAt?: string;
  /** Why it stopped or failed, when it did. */
  error?: string;
}

export interface CreateParams {
  name?: string;
  size: Size;
  fromSnapshot?: string;
  envVars?: Record<string, string>;
  labels: Record<string, string>;
  ttlSeconds: number;
  /** A named provider environment; undefined: none of the account's secrets. */
  environment?: string;
}

export interface FileInfo {
  size: number;
  isDir: boolean;
}

export interface SandboxClient {
  create(params: CreateParams): Promise<SandboxInfo>;
  list(labels: Record<string, string>): Promise<SandboxInfo[]>;
  get(id: string): Promise<SandboxInfo>;
  remove(id: string): Promise<void>;
  /** Moves the auto-stop deadline to now + ttlSeconds. */
  extend(id: string, ttlSeconds: number): Promise<void>;
  homeDir(id: string): Promise<string>;
  /** Directories files can be uploaded to and downloaded from, and where to stage other files. */
  transferDirs(id: string): Promise<{ roots: string[]; staging: string }>;
  /** Short synchronous command (setup, git, reading logs), at most 600 s. */
  run(id: string, command: string, timeoutSec: number): Promise<{ exitCode: number; output: string }>;
  /** Starts `command` in the background; returns its process id. */
  startCommand(id: string, command: string): Promise<string>;
  /** undefined while the command is still running. */
  commandExitCode(id: string, processId: string): Promise<number | undefined>;
  /** Stops a background command and everything it started. */
  stopCommand(id: string, processId: string): Promise<void>;
  upload(id: string, localPath: string, remotePath: string): Promise<void>;
  fileInfo(id: string, remotePath: string): Promise<FileInfo>;
  download(id: string, remotePath: string, localPath: string): Promise<void>;
}

/** Errors whose message is already meant for the agent. */
export class ToolError extends Error {}

/** A failed provider call. status 0: the provider couldn't be reached. */
export class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

/** Starting or usable. */
const LIVE_STATES = new Set(["init", "provisioning", "provisioned", "cloning", "ready", "idle", "running"]);
/** Commands and file transfers work. */
const USABLE_STATES = new Set(["ready", "idle", "running"]);
export const isLive = (s: SandboxInfo) => LIVE_STATES.has(s.state);
export const isUsable = (s: SandboxInfo) => USABLE_STATES.has(s.state);
/** Stopped, failed or cancelled: nothing left to use, only the record to delete. */
export const isDead = (s: SandboxInfo) => !LIVE_STATES.has(s.state) && s.state !== "archiving";

export function retryable(e: unknown): boolean {
  return e instanceof ProviderError && (e.status === 0 || e.status === 429 || e.status >= 500);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries rate limits, 5xx and connection errors with backoff. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 1000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts || !retryable(e)) throw e;
      await sleep(baseMs * 3 ** (i - 1));
    }
  }
}

const SETTINGS = "Settings → Cloud sandboxes in the T3 Manager dashboard";

// The provider's own text (error bodies, network errors like "getaddrinfo
// ENOTFOUND <its host>") can name it; agents must only ever see "the provider".
const PROVIDER_NAME = /[a-z0-9.-]*\bboat(?:dev|\.dev)?\b[a-z0-9.-]*/gi;

/** Removes the provider's name and hosts from text an agent will see. */
export function scrubProvider(text: string): string {
  return text.replace(PROVIDER_NAME, "the sandbox provider");
}

/** Turns provider errors into text an agent can act on. */
export function describeError(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  if (e instanceof ProviderError) return scrubProvider(describeProviderError(e));
  return scrubProvider(e instanceof Error ? e.message : String(e));
}

function describeProviderError(e: ProviderError): string {
  const detail = `${e.message}${e.code ? ` (${e.code})` : ""}`;
  switch (true) {
    case e.status === 0:
      return `Couldn't reach the sandbox provider: ${e.message}`;
    case e.status === 401:
      return `The sandbox provider rejected the API key. An admin should check the key under ${SETTINGS}.`;
    case e.status === 402:
      return `The sandbox provider account has run out of included time or credit: ${detail}. Tell the user; an admin has to top it up.`;
    case e.status === 403:
      return `The sandbox provider refused the request: ${detail}. If this is about permissions, an admin should check the API key under ${SETTINGS}.`;
    case e.status === 404:
      return `Not found: ${detail}. A sandbox is deleted once it stops (after its idle timeout) or when the session that created it ends; create a new one.`;
    case e.status === 429:
      return `The sandbox provider's rate or start limit was reached: ${detail}. Wait a minute and try again.`;
    default:
      return `Sandbox provider error (${e.status}): ${detail}`;
  }
}

/** Converts SDK and fetch errors into ProviderError (reads the JSON error body). */
async function normalize(e: unknown): Promise<unknown> {
  if (e instanceof ResponseError) {
    const status = e.response.status;
    let code: string | undefined;
    let message = e.response.statusText || `HTTP ${status}`;
    try {
      const body = (await e.response.json()) as { code?: unknown; message?: unknown; error?: unknown };
      if (typeof body.code === "string") code = body.code;
      const m = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : undefined;
      if (m) message = m;
    } catch {
      // not JSON
    }
    return new ProviderError(status, code, message);
  }
  if (e instanceof FetchError) return new ProviderError(0, undefined, e.cause?.message ?? e.message);
  if (e instanceof TypeError && /fetch/i.test(e.message)) return new ProviderError(0, undefined, e.message);
  return e;
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw await normalize(e);
  }
}

function info(s: Sandbox): SandboxInfo {
  const size = s.type && s.type in SIZES ? SIZES[s.type as Size] : undefined;
  return {
    id: s.id,
    name: s.name,
    state: String(s.state ?? "unknown"),
    labels: s.labels ?? {},
    size: s.type,
    cpu: s.vcpu ?? size?.cpu ?? 0,
    memory: s.memoryGB ?? size?.memory ?? 0,
    disk: size?.disk ?? 0,
    createdAt: s.createdAt ? new Date(s.createdAt).toISOString() : undefined,
    error: s.error ? scrubProvider(s.error) : undefined,
  };
}

const HOME = "/home/user";
const READY_TIMEOUT_MS = 300_000;

/** The real client. One per (key, url). */
export class SdkClient implements SandboxClient {
  private readonly api: BoatApi;

  constructor(cfg: Pick<SandboxConfig, "apiKey" | "apiUrl">) {
    this.api = new BoatApi(new Configuration({ basePath: cfg.apiUrl || DEFAULT_API_URL, accessToken: cfg.apiKey }));
  }

  async create(p: CreateParams): Promise<SandboxInfo> {
    // The idempotency key makes a retried create return the same sandbox
    // instead of starting a second one.
    const idempotencyKey = randomUUID();
    const created = await withRetry(
      () =>
        call(() =>
          this.api.create({
            idempotencyKey,
            type: p.size,
            from: p.fromSnapshot,
            name: p.name,
            env: p.envVars,
            labels: p.labels,
            ttlSeconds: p.ttlSeconds,
            ...(p.environment ? { environment: p.environment } : { noEnv: true }),
            // No background snapshots: a stop erases the disk, so an idle or
            // orphaned sandbox leaves nothing behind but its record.
            snapshots: false,
          }),
        ),
      3,
      2000,
    );
    const id = created.sandbox.id;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      const s = await this.get(id);
      if (isUsable(s)) return s;
      if (!isLive(s) && s.state !== "archiving") {
        throw new ToolError(`Sandbox ${id} failed to start (${s.state}${s.error ? `: ${s.error}` : ""}). Try again, or try another size.`);
      }
      if (Date.now() > deadline) {
        throw new ToolError(`Sandbox ${id} is still ${s.state} after ${READY_TIMEOUT_MS / 60_000} minutes. Check sandbox_list in a minute, or delete it and try again.`);
      }
      await sleep(2000);
    }
  }

  async list(labels: Record<string, string>): Promise<SandboxInfo[]> {
    const label = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
    const out: SandboxInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await withRetry(() => call(() => this.api.sandboxes({ label, limit: 100, cursor })));
      for (const s of r.sandboxes) {
        const i = info(s);
        // The API filters by label already; check again in case an old API ignores the filter.
        if (Object.entries(labels).every(([k, v]) => i.labels[k] === v)) out.push(i);
      }
      if (!r.pageInfo?.hasMore || !r.pageInfo.nextCursor) break;
      cursor = r.pageInfo.nextCursor;
    }
    return out;
  }

  async get(id: string): Promise<SandboxInfo> {
    return info((await withRetry(() => call(() => this.api.get({ sandboxId: id })))).sandbox);
  }

  async remove(id: string): Promise<void> {
    try {
      await withRetry(() => call(() => this.api.deleteSandbox({ sandboxId: id, xAsciiConfirmDelete: id })));
    } catch (e) {
      if (e instanceof ProviderError && e.status === 404) return;
      throw e;
    }
  }

  async extend(id: string, ttlSeconds: number): Promise<void> {
    await withRetry(() => call(() => this.api.update({ sandboxId: id, ttlSeconds })));
  }

  async homeDir(): Promise<string> {
    return HOME;
  }

  async transferDirs(): Promise<{ roots: string[]; staging: string }> {
    return { roots: [HOME, "/tmp"], staging: "/tmp" };
  }

  async run(id: string, command: string, timeoutSec: number) {
    const timeoutSeconds = Math.min(600, Math.max(1, Math.round(timeoutSec)));
    const r = await call(() => this.api.command({ sandboxId: id, command, timeoutSeconds }));
    if (!("stdout" in r)) throw new ProviderError(500, undefined, "expected a command result, got a background process");
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    return { exitCode: r.timedOut ? 124 : (r.exitCode ?? 1), output };
  }

  async startCommand(id: string, command: string): Promise<string> {
    const r = await call(() => this.api.command({ sandboxId: id, command, detached: true }));
    if (!("processId" in r)) throw new ProviderError(500, undefined, "expected a background process, got a command result");
    return String(r.processId);
  }

  async commandExitCode(id: string, processId: string): Promise<number | undefined> {
    const s = await withRetry(() => call(() => this.api.commandStatus({ sandboxId: id, processId: Number(processId), tailBytes: 0 })));
    if (s.running) return undefined;
    // Not running and no exit code (lost or killed by a signal): report a failure.
    return s.exitCode ?? (s.signal ? 128 + 15 : 1);
  }

  async stopCommand(id: string, processId: string): Promise<void> {
    await call(() => this.api.stopCommand({ sandboxId: id, processId: Number(processId) }));
  }

  async upload(id: string, localPath: string, remotePath: string): Promise<void> {
    const { size } = await stat(localPath);
    const url = await withRetry(() => call(() => this.api.createUploadUrl({ sandboxId: id, path: remotePath, ttlSeconds: 3600 })));
    const res = await call(() =>
      fetch(url.url, {
        method: url.method,
        headers: { "content-length": String(size), "content-type": "application/octet-stream" },
        body: Readable.toWeb(createReadStream(localPath)) as ReadableStream,
        duplex: "half",
      } as RequestInit),
    );
    if (!res.ok) throw new ProviderError(res.status, undefined, `upload failed: ${(await res.text().catch(() => "")).slice(0, 300) || res.statusText}`);
  }

  async fileInfo(id: string, remotePath: string): Promise<FileInfo> {
    const r = await withRetry(() => call(() => this.api.getFileInfo({ sandboxId: id, path: remotePath })));
    return { size: r.size, isDir: r.isDir };
  }

  async download(id: string, remotePath: string, localPath: string): Promise<void> {
    const url = await withRetry(() => call(() => this.api.createDownloadUrl({ sandboxId: id, path: remotePath, ttlSeconds: 3600 })));
    const res = await call(() => fetch(url.url, { method: url.method || "GET" }));
    if (!res.ok || !res.body) throw new ProviderError(res.status, undefined, `download failed: ${(await res.text().catch(() => "")).slice(0, 300) || res.statusText}`);
    await pipeline(Readable.fromWeb(res.body as WebReadableStream), createWriteStream(localPath));
  }
}
