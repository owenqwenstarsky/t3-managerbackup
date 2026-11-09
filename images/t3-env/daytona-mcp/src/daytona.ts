/**
 * A thin, testable layer over @daytona/sdk. The tools only use SandboxClient,
 * so tests run against a fake and an SDK upgrade only touches this file.
 */
import {
  Daytona,
  DaytonaAuthenticationError,
  DaytonaConnectionError,
  DaytonaError,
  DaytonaForbiddenError,
  DaytonaNotFoundError,
  DaytonaRateLimitError,
  type Sandbox,
} from "@daytona/sdk";
import type { DaytonaConfig } from "./config.js";

export interface SandboxInfo {
  id: string;
  name: string;
  state: string;
  labels: Record<string, string>;
  cpu: number;
  memory: number;
  disk: number;
  createdAt?: string;
  autoStopInterval?: number;
}

export interface CreateParams {
  name?: string;
  snapshot?: string;
  image?: string;
  resources?: { cpu?: number; memory?: number; disk?: number };
  envVars?: Record<string, string>;
  labels: Record<string, string>;
  autoStopInterval: number;
  autoDeleteInterval: number;
}

export interface SandboxClient {
  create(params: CreateParams): Promise<SandboxInfo>;
  list(labels: Record<string, string>): Promise<SandboxInfo[]>;
  get(id: string): Promise<SandboxInfo>;
  remove(id: string): Promise<void>;
  homeDir(id: string): Promise<string>;
  /** Short synchronous command (setup, git, reading logs). */
  run(id: string, command: string, timeoutSec: number): Promise<{ exitCode: number; output: string }>;
  /** Starts `command` in a new session in the background; returns the command id. */
  startCommand(id: string, sessionId: string, command: string): Promise<string>;
  /** undefined while the command is still running. */
  commandExitCode(id: string, sessionId: string, cmdId: string): Promise<number | undefined>;
  endSession(id: string, sessionId: string): Promise<void>;
  upload(id: string, localPath: string, remotePath: string): Promise<void>;
  fileSize(id: string, remotePath: string): Promise<number>;
  download(id: string, remotePath: string, localPath: string): Promise<void>;
}

/** Errors whose message is already meant for the agent. */
export class ToolError extends Error {}

const DEAD_STATES = new Set(["destroyed", "destroying"]);
export const isLive = (s: SandboxInfo) => !DEAD_STATES.has(s.state);

function info(s: Sandbox): SandboxInfo {
  return {
    id: s.id,
    name: s.name,
    state: String(s.state ?? "unknown"),
    labels: s.labels ?? {},
    cpu: s.cpu,
    memory: s.memory,
    disk: s.disk,
    createdAt: s.createdAt,
    autoStopInterval: s.autoStopInterval,
  };
}

function retryable(e: unknown): boolean {
  if (e instanceof DaytonaRateLimitError || e instanceof DaytonaConnectionError) return true;
  return e instanceof DaytonaError && (e.statusCode ?? 0) >= 500;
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

/** Turns SDK errors into text an agent can act on. */
export function describeError(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  if (e instanceof DaytonaAuthenticationError) {
    return "Daytona rejected the API key. An admin should check the key in the T3 Manager dashboard under Settings → Daytona.";
  }
  if (e instanceof DaytonaForbiddenError) return `Daytona refused the request: ${e.message}`;
  if (e instanceof DaytonaNotFoundError) {
    return `Not found: ${e.message}. A sandbox is deleted automatically once it stops (after its idle timeout); create a new one.`;
  }
  if (e instanceof DaytonaRateLimitError) return "Daytona rate limit reached. Wait a minute and try again.";
  if (e instanceof DaytonaConnectionError) return `Couldn't reach Daytona: ${e.message}`;
  if (e instanceof DaytonaError) return `Daytona error${e.statusCode ? ` (${e.statusCode})` : ""}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

/** The real client. One per (key, url, target); sandboxes are cached by id. */
export class SdkClient implements SandboxClient {
  private readonly daytona: Daytona;
  private readonly cache = new Map<string, Sandbox>();

  constructor(cfg: Pick<DaytonaConfig, "apiKey" | "apiUrl" | "target">) {
    this.daytona = new Daytona({ apiKey: cfg.apiKey, apiUrl: cfg.apiUrl, target: cfg.target, otelEnabled: false });
  }

  private async sandbox(id: string): Promise<Sandbox> {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const s = await withRetry(() => this.daytona.get(id));
    this.cache.set(s.id, s);
    return s;
  }

  async create(p: CreateParams): Promise<SandboxInfo> {
    const base = {
      name: p.name,
      envVars: p.envVars,
      labels: p.labels,
      autoStopInterval: p.autoStopInterval,
      autoDeleteInterval: p.autoDeleteInterval,
    };
    // Only rate limits are retried: a retried create after a 5xx could leave a
    // second sandbox behind (it would still be labelled and cleaned up on exit).
    const once = async () =>
      p.image
        ? this.daytona.create({ ...base, image: p.image, resources: p.resources }, { timeout: 300 })
        : this.daytona.create({ ...base, snapshot: p.snapshot }, { timeout: 180 });
    let s: Sandbox;
    for (let i = 1; ; i++) {
      try {
        s = await once();
        break;
      } catch (e) {
        if (i >= 3 || !(e instanceof DaytonaRateLimitError)) throw e;
        await sleep(2000 * i);
      }
    }
    this.cache.set(s.id, s);
    return info(s);
  }

  async list(labels: Record<string, string>): Promise<SandboxInfo[]> {
    return withRetry(async () => {
      const out: SandboxInfo[] = [];
      for await (const s of this.daytona.list({ labels, limit: 100 })) out.push(info(s));
      return out;
    });
  }

  async get(id: string): Promise<SandboxInfo> {
    const s = await this.sandbox(id);
    await withRetry(() => s.refreshData());
    return info(s);
  }

  async remove(id: string): Promise<void> {
    const s = await this.sandbox(id);
    await withRetry(() => s.delete(60));
    this.cache.delete(id);
  }

  async homeDir(id: string): Promise<string> {
    const s = await this.sandbox(id);
    return (await withRetry(() => s.getUserHomeDir())) || "/home/daytona";
  }

  async run(id: string, command: string, timeoutSec: number) {
    const s = await this.sandbox(id);
    const r = await s.process.executeCommand(command, undefined, undefined, timeoutSec);
    return { exitCode: r.exitCode, output: r.result ?? "" };
  }

  async startCommand(id: string, sessionId: string, command: string): Promise<string> {
    const s = await this.sandbox(id);
    await withRetry(() => s.process.createSession(sessionId));
    const r = await s.process.executeSessionCommand(sessionId, { command, runAsync: true });
    return r.cmdId;
  }

  async commandExitCode(id: string, sessionId: string, cmdId: string): Promise<number | undefined> {
    const s = await this.sandbox(id);
    const c = await withRetry(() => s.process.getSessionCommand(sessionId, cmdId));
    return c.exitCode ?? undefined;
  }

  async endSession(id: string, sessionId: string): Promise<void> {
    const s = await this.sandbox(id);
    await s.process.deleteSession(sessionId);
  }

  async upload(id: string, localPath: string, remotePath: string): Promise<void> {
    const s = await this.sandbox(id);
    await s.fs.uploadFileStream(localPath, remotePath, { timeout: 1800 });
  }

  async fileSize(id: string, remotePath: string): Promise<number> {
    const s = await this.sandbox(id);
    return (await withRetry(() => s.fs.getFileDetails(remotePath))).size;
  }

  async download(id: string, remotePath: string, localPath: string): Promise<void> {
    const s = await this.sandbox(id);
    await s.fs.downloadFile(remotePath, localPath, 1800);
  }
}
