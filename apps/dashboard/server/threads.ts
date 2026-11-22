/**
 * The developer API's thread operations, run against each environment's T3
 * Code through its orchestrator MCP endpoint (see t3mcp.ts).
 */
import { openExecStream } from "./docker.js";
import { envs, HttpError } from "./envs.js";
import { parsePairingOutput } from "./logic.js";
import { settings } from "./settings.js";
import {
  exchangePairingCode,
  McpClient,
  scopesForAccess,
  T3AuthError,
  T3ToolError,
  T3UnreachableError,
  type Credentials,
  type McpAccess,
  type T3Link,
} from "./t3mcp.js";
import { titleFromMessage, toApiItem, toApiRun, toApiThread, type T3ReadResult, type T3Thread } from "./threadlogic.js";
import type { CapabilitiesResult } from "./threadmodels.js";
import type { ApiProject, ApiThread, ApiThreadPage } from "./shared/types.js";

/** Label of the dashboard's MCP client session in each environment's device list. */
export const API_CLIENT_NAME = "T3 Manager API";
/** Threads started through the API may use any runtime mode up to this. */
const API_ACCESS: McpAccess = "full-access";
const RENEW_BEFORE_MS = 7 * 24 * 3600_000;

/** The T3 session the dashboard uses in one environment, kept in its EnvRecord. */
class EnvCredentials implements Credentials {
  private issuing: Promise<string> | null = null;

  constructor(
    private readonly env: string,
    private readonly target: () => Promise<{ id: string; link: T3Link }>,
  ) {}

  async get(): Promise<string> {
    const rec = settings.env(this.env)?.apiSession;
    if (rec && rec.expiresAt - Date.now() > RENEW_BEFORE_MS) return rec.token;
    if (!this.issuing) {
      this.issuing = this.issue().finally(() => {
        this.issuing = null;
      });
    }
    return this.issuing;
  }

  async invalidate(token: string): Promise<void> {
    if (settings.env(this.env)?.apiSession?.token === token) await settings.patchEnv(this.env, { apiSession: undefined });
  }

  /** Pairing code (t3 CLI) → T3's MCP OAuth flow → session; then revokes our older sessions. */
  private async issue(): Promise<string> {
    const { id, link } = await this.target();
    const res = await envs.t3(id, [
      "auth", "pairing", "create",
      "--label", API_CLIENT_NAME,
      "--ttl", "5m",
      ...scopesForAccess(API_ACCESS).flatMap((s) => ["--scope", s]),
      "--json",
    ]);
    if (res.exitCode !== 0) throw new HttpError(502, `Could not sign in to T3 Code in ${this.env}: ${(res.stderr || res.stdout).trim().slice(-300)}`);
    const { credential } = parsePairingOutput(res.stdout);
    const issued = await exchangePairingCode(link, { code: credential, clientName: API_CLIENT_NAME, access: API_ACCESS });
    await settings.patchEnv(this.env, { apiSession: { token: issued.token, expiresAt: issued.expiresAt, issuedAt: Date.now() } });
    void revokeOlderSessions(id).catch((e) => console.warn(`Could not revoke old API sessions in ${this.env}: ${(e as Error).message}`));
    return issued.token;
  }
}

/** Keeps only the newest of the dashboard's MCP sessions in an environment. */
async function revokeOlderSessions(containerId: string): Promise<void> {
  const res = await envs.t3(containerId, ["auth", "session", "list", "--json"]);
  const start = res.stdout.indexOf("[");
  if (res.exitCode !== 0 || start < 0) return;
  const sessions = JSON.parse(res.stdout.slice(start)) as { sessionId: string; subject?: string; issuedAt?: string; client?: { label?: string } }[];
  const ours = sessions
    .filter((s) => s.subject === "mcp-client" && s.client?.label === API_CLIENT_NAME)
    .sort((a, b) => Date.parse(b.issuedAt ?? "") - Date.parse(a.issuedAt ?? ""));
  for (const s of ours.slice(1)) {
    if (/^[\w-]+$/.test(s.sessionId)) await envs.t3(containerId, ["auth", "session", "revoke", s.sessionId]);
  }
}

interface EnvClient {
  containerId: string;
  client: McpClient;
}
const clients = new Map<string, EnvClient>();

/** The MCP client for a running environment (one per container). */
async function clientFor(env: string): Promise<McpClient> {
  const { id, port } = await envs.apiTarget(env);
  const cached = clients.get(env);
  if (cached?.containerId === id) return cached.client;
  const link: T3Link = {
    origin: `http://127.0.0.1:${port}`,
    connect: () => openExecStream(id, ["socat", "-", `TCP:127.0.0.1:${port}`], { user: "dev" }),
  };
  const creds = new EnvCredentials(env, async () => ({ id, link }));
  const client = new McpClient(link, creds, API_CLIENT_NAME);
  clients.set(env, { containerId: id, client });
  return client;
}

/** Calls a T3 tool in an environment, mapping T3's failures to HTTP errors. */
export async function callTool<T>(env: string, tool: string, args: Record<string, unknown>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  const client = await clientFor(env);
  try {
    return (await client.callTool(tool, args, opts)) as T;
  } catch (e) {
    throw toHttpError(e);
  }
}

export function toHttpError(e: unknown): unknown {
  if (e instanceof T3ToolError) {
    const status = /not_found|no_longer_available|unknown/.test(e.code) ? 404 : 422;
    return new HttpError(status, e.message);
  }
  if (e instanceof T3AuthError) return new HttpError(502, `${e.message}. Try again; the dashboard signs in again on the next request.`);
  if (e instanceof T3UnreachableError) return new HttpError(502, e.message);
  return e;
}

// --- operations ---------------------------------------------------------------

export interface CreateThreadInput {
  projectId?: string;
  scratch?: boolean;
  message: string;
  title?: string;
  /** `options` are T3 model options, e.g. [{ id: "fastMode", value: true }]. */
  model?: { provider: string; model: string; options?: { id: string; value: string | boolean }[] };
  runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  interactionMode?: "default" | "plan";
  worktree?: { baseRef: string; branch?: string; startFromOrigin?: boolean };
  clientRequestId?: string;
}

export interface ListThreadsInput {
  projectId?: string;
  statuses?: string[];
  cursor?: number;
  limit?: number;
}

/** Calls one T3 tool in an environment. */
export type ToolCaller = <T>(env: string, tool: string, args: Record<string, unknown>, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<T>;

/** The API's thread operations over any tool caller (callTool in production). */
export function makeThreadOps(callTool: ToolCaller) {
  const ops = {
    async projects(env: string): Promise<ApiProject[]> {
      const out: ApiProject[] = [];
      let cursor: number | null = 0;
      for (let page = 0; cursor !== null && page < 50; page++) {
        const r: { projects: ApiProject[]; nextCursor: number | null } = await callTool(env, "t3_project_list", { cursor, limit: 100 });
        out.push(...r.projects.map((p) => ({ id: p.id, title: p.title, workspaceRoot: p.workspaceRoot })));
        cursor = r.nextCursor;
      }
      return out;
    },

    /** Registers an existing folder as a T3 project. */
    async createProject(env: string, input: { title: string; workspaceRoot: string }): Promise<ApiProject> {
      const p = await callTool<ApiProject>(env, "t3_project_create", { title: input.title, workspaceRoot: input.workspaceRoot });
      return { id: p.id, title: p.title, workspaceRoot: p.workspaceRoot };
    },

    async list(env: string, input: ListThreadsInput): Promise<{ threads: ApiThread[]; nextCursor: number | null }> {
      const r = await callTool<{ threads: T3Thread[]; nextCursor: number | null }>(env, "t3_thread_list", {
        ...(input.projectId ? { projectId: input.projectId } : { allProjects: true }),
        includeSubagents: false,
        limit: input.limit ?? 50,
        cursor: input.cursor ?? 0,
        ...(input.statuses?.length ? { statuses: input.statuses } : {}),
      });
      return { threads: r.threads.map(toApiThread), nextCursor: r.nextCursor ?? null };
    },

    async create(env: string, input: CreateThreadInput): Promise<{ threadId: string; projectId: string; runId: string | null; url?: string }> {
      const launched = await callTool<{ threadId: string; projectId: string; runId: string | null; link?: string }>(env, "t3_thread_launch", {
        ...(input.scratch ? { scratch: true } : { projectId: input.projectId }),
        title: input.title?.trim() || titleFromMessage(input.message),
        message: input.message,
        ...(input.model
          ? { modelSelection: { instanceId: input.model.provider, model: input.model.model, ...(input.model.options?.length ? { options: input.model.options } : {}) } }
          : {}),
        ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
        ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
        ...(input.worktree
          ? { workspaceStrategy: { type: "worktree", baseRef: input.worktree.baseRef, ...(input.worktree.branch ? { branch: input.worktree.branch } : {}), ...(input.worktree.startFromOrigin !== undefined ? { startFromOrigin: input.worktree.startFromOrigin } : {}) } }
          : {}),
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      });
      let url: string | undefined;
      try {
        url = (await ops.read(env, launched.threadId, { limit: 1 })).thread.url;
      } catch {
        // the thread exists; the link is a nicety
      }
      return { threadId: launched.threadId, projectId: launched.projectId, runId: launched.runId ?? null, url };
    },

    /** One page of a thread's timeline. */
    async read(env: string, threadId: string, opts: { view?: "messages" | "activity"; after?: number; limit?: number; fullText?: boolean; runLimit?: number; maxCharsPerItem?: number; signal?: AbortSignal } = {}): Promise<ApiThreadPage> {
      const r = await callTool<T3ReadResult>(
        env,
        "t3_thread_read",
        {
          threadId,
          view: opts.view ?? "messages",
          limit: opts.limit ?? 50,
          runLimit: opts.runLimit ?? 5,
          ...(opts.maxCharsPerItem ? { maxCharsPerItem: opts.maxCharsPerItem } : {}),
          ...(opts.after !== undefined && opts.after >= 0 ? { afterPosition: opts.after } : {}),
        },
        { signal: opts.signal },
      );
      const items = r.items.map(toApiItem);
      if (opts.fullText) {
        for (const [i, raw] of r.items.entries()) {
          if (!raw.textTruncated) continue;
          items[i] = { ...items[i], ...(await readFullText(callTool, env, threadId, raw.itemId, raw.text ?? "", raw.nextTextOffset ?? null, opts.signal)) };
        }
      }
      return {
        thread: toApiThread(r.thread),
        runs: (r.recentRuns ?? []).map(toApiRun),
        items,
        nextPosition: r.nextPosition ?? null,
        hasMore: !!r.hasMore,
      };
    },

    async send(
      env: string,
      threadId: string,
      input: {
        message: string;
        mode?: "queue" | "auto" | "steer" | "restart";
        clientRequestId?: string;
        interactionMode?: "default" | "plan";
        /** Shown as a notification row (like T3 Code's PR watch wakes) instead of a message bubble. */
        notification?: { summary: string; outcome?: "updated" | "completed" | "failed" };
      },
    ): Promise<{ runId: string | null; delivery: string | null }> {
      const r = await callTool<{ runId?: string | null; delivery?: string }>(env, "t3_thread_send", {
        threadId,
        message: input.message,
        mode: input.mode ?? "queue",
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        // Need T3 Code with the boards patches (older images reject these arguments).
        ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
        ...(input.notification ? { notification: input.notification } : {}),
      });
      return { runId: r.runId ?? null, delivery: r.delivery ?? null };
    },

    /** Providers, models and their options in an environment (T3's orchestrator_capabilities). */
    async capabilities(env: string): Promise<CapabilitiesResult> {
      return callTool<CapabilitiesResult>(env, "orchestrator_capabilities", {}, { timeoutMs: 20_000 });
    },

    /** Switches a thread's provider, model and options; the next turn uses them. */
    async configure(env: string, threadId: string, model: { provider: string; model: string; options?: { id: string; value: string | boolean }[] }): Promise<void> {
      await callTool(env, "t3_thread_configure", {
        threadId,
        modelSelection: { instanceId: model.provider, model: model.model, ...(model.options?.length ? { options: model.options } : {}) },
      });
    },

    /** Interrupts the thread's running turn (nothing happens when it's idle). */
    async interrupt(env: string, threadId: string, reason?: string): Promise<void> {
      await callTool(env, "t3_thread_interrupt", { threadId, ...(reason ? { reason: reason.slice(0, 2000) } : {}) });
    },

    /** Settles a thread (moves it out of the active list). Applies right away, even mid-turn. */
    async settle(env: string, threadId: string): Promise<void> {
      await callTool(env, "t3_thread_organize", { threadId, action: "settle" });
    },
  };
  return ops;
}

export const threads = makeThreadOps(callTool);

const MAX_FULL_TEXT = 2_000_000;
const MAX_FULL_TEXT_PAGES = 200;

/** Follows textOffset until an item's whole text is read, like the t3 CLI. */
async function readFullText(callTool: ToolCaller, env: string, threadId: string, itemId: string, text: string, offset: number | null, signal?: AbortSignal): Promise<{ text: string; textTruncated: boolean }> {
  // The environment answers these reads: stop on a page that doesn't move forward, or it could loop forever.
  for (let pages = 0; offset !== null && text.length < MAX_FULL_TEXT && pages < MAX_FULL_TEXT_PAGES; pages++) {
    const r = await callTool<T3ReadResult>(env, "t3_thread_read", { threadId, itemId, textOffset: offset, runLimit: 1 }, { signal });
    const chunk = r.items.find((i) => i.itemId === itemId);
    if (!chunk) break;
    text += chunk.text ?? "";
    const next = chunk.textTruncated ? (chunk.nextTextOffset ?? null) : null;
    if (next !== null && (!chunk.text || !(typeof next === "number" && next > offset))) break;
    offset = next;
  }
  return { text, textTruncated: offset !== null };
}
