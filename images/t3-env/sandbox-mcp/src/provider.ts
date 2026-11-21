/**
 * Sandbox types and helpers shared by the manager and the hub client. The
 * provider itself (and its key) lives in the MCP hub; this process only
 * talks to the hub (hubclient.ts) and to the signed URLs it hands out.
 *
 * Nothing that reaches an agent names the provider: errors say "the sandbox
 * provider".
 */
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

// The provider's own text (error bodies, network errors like "getaddrinfo
// ENOTFOUND <its host>") can name it; agents must only ever see "the provider".
const PROVIDER_NAME = /[a-z0-9.-]*\bboat(?:dev|\.dev)?\b[a-z0-9.-]*/gi;

/** Removes the provider's name and hosts from text an agent will see. */
export function scrubProvider(text: string): string {
  return text.replace(PROVIDER_NAME, "the sandbox provider");
}

/** Turns errors into text an agent can act on. The hub's own messages are already written for agents. */
export function describeError(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  if (e instanceof ProviderError) return scrubProvider(describeProviderError(e));
  return scrubProvider(e instanceof Error ? e.message : String(e));
}

function describeProviderError(e: ProviderError): string {
  if (e.status === 0) return `Couldn't reach ${e.code === "hub" ? "the T3 Manager MCP hub" : "the sandbox provider"}: ${e.message}`;
  return `${e.code === "hub" ? "MCP hub" : "Sandbox provider"} error (${e.status}): ${e.message}`;
}
