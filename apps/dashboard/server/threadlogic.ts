/**
 * Pure helpers for the developer API's threads: turning T3 Code's MCP shapes
 * into our public DTOs, and diffing two reads of a thread into SSE events.
 * No I/O, covered by unit tests.
 */
import { DEFAULT_HOSTED_APP_URL } from "./logic.js";
import type { ApiItem, ApiRun, ApiThread } from "./shared/types.js";

// --- T3 shapes (only the fields we read) -----------------------------------

export interface T3Thread {
  threadId: string;
  projectId: string;
  title: string;
  link?: string;
  status: string;
  latestRunId?: string | null;
  activeRunId?: string | null;
  providerInstanceId?: string | null;
  model?: string | null;
  runtimeMode?: string | null;
  interactionMode?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  pendingRequestCount?: number;
  itemCount?: number;
  settled?: boolean;
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface T3Run {
  runId: string;
  ordinal: number;
  status: string;
  providerInstanceId?: string | null;
  model?: string | null;
  requestedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface T3Item {
  position: number;
  itemId: string;
  runId?: string | null;
  type: string;
  status: string;
  title?: string | null;
  text?: string | null;
  textTruncated?: boolean;
  nextTextOffset?: number | null;
  updatedAt: string;
}

export interface T3ReadResult {
  thread: T3Thread;
  recentRuns?: T3Run[];
  items: T3Item[];
  nextPosition?: number | null;
  hasMore?: boolean;
}

// --- DTOs -------------------------------------------------------------------

/** T3 links look like `[title](t3-thread://v2/<environmentId>/<threadId>)` or an app.t3.codes URL. */
export function threadUrl(link: string | undefined, threadId: string): string | undefined {
  if (!link) return undefined;
  const m = /t3-thread:\/\/v2\/([\w-]+)\/([\w-]+)/.exec(link) ?? /\/threads\/([\w-]+)\/([\w-]+)/.exec(link);
  if (!m || m[2] !== threadId) return undefined;
  return `${DEFAULT_HOSTED_APP_URL}/threads/${m[1]}/${m[2]}`;
}

export function toApiThread(t: T3Thread): ApiThread {
  return {
    id: t.threadId,
    projectId: t.projectId,
    title: t.title,
    status: t.status,
    url: threadUrl(t.link, t.threadId),
    provider: t.providerInstanceId ?? null,
    model: t.model ?? null,
    runtimeMode: t.runtimeMode ?? null,
    interactionMode: t.interactionMode ?? null,
    branch: t.branch ?? null,
    worktreePath: t.worktreePath ?? null,
    latestRunId: t.latestRunId ?? null,
    activeRunId: t.activeRunId ?? null,
    pendingRequestCount: t.pendingRequestCount ?? 0,
    itemCount: t.itemCount ?? 0,
    settled: t.settled ?? false,
    archived: t.archived ?? false,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

export function toApiRun(r: T3Run): ApiRun {
  return {
    id: r.runId,
    ordinal: r.ordinal,
    status: r.status,
    provider: r.providerInstanceId ?? null,
    model: r.model ?? null,
    requestedAt: r.requestedAt ?? null,
    startedAt: r.startedAt ?? null,
    completedAt: r.completedAt ?? null,
  };
}

export function toApiItem(i: T3Item): ApiItem {
  return {
    position: i.position,
    id: i.itemId,
    runId: i.runId ?? null,
    type: i.type,
    status: i.status,
    title: i.title ?? null,
    text: i.text ?? "",
    textTruncated: !!i.textTruncated,
    updatedAt: i.updatedAt,
  };
}

/** Thread statuses with no turn running. */
export const TERMINAL_THREAD_STATUSES = new Set(["idle", "completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/** No turn is running in the thread. */
export function threadIdle(t: { activeRunId: string | null; status: string }): boolean {
  return !t.activeRunId && TERMINAL_THREAD_STATUSES.has(String(t.status));
}

export const TITLE_MAX_CHARS = 80;

/** A thread title from the first line of its first message, like `t3 thread start`. */
export function titleFromMessage(message: string): string {
  const first = message.trim().split("\n")[0]?.trim() ?? "";
  if (first.length <= TITLE_MAX_CHARS) return first;
  let end = TITLE_MAX_CHARS - 1;
  const prev = first.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1; // don't split a surrogate pair
  return `${first.slice(0, end).trimEnd()}…`;
}

/** The appended part when `next` extends `prev`, else undefined. */
export function textDelta(prev: string, next: string): string | undefined {
  return next.length > prev.length && next.startsWith(prev) ? next.slice(prev.length) : undefined;
}

// --- event stream -----------------------------------------------------------

/** Statuses in which a thread is doing work (poll it fast). */
export const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
/** Item statuses that won't change any more. */
const FINAL_ITEM_STATUSES = new Set([
  "completed", "succeeded", "done", "failed", "error", "cancelled", "canceled", "interrupted",
  "declined", "denied", "rejected", "approved", "expired", "skipped", "rolled_back",
]);
const FINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);

export function itemSettled(i: Pick<ApiItem, "status">): boolean {
  return FINAL_ITEM_STATUSES.has(i.status);
}

/** What the stream remembers between polls. */
export interface StreamState {
  thread: ApiThread | null;
  /** Items by position, from the stream's start position on. */
  items: Map<number, ApiItem>;
  runs: Map<string, string>;
}

export function emptyStreamState(): StreamState {
  return { thread: null, items: new Map(), runs: new Map() };
}

export type StreamEvent =
  | { event: "thread"; data: ApiThread }
  | { event: "item.added"; id: string; data: ApiItem }
  | { event: "item.updated"; id: string; data: { position: number; id: string; status: string; title: string | null; text?: string; delta?: string; textTruncated: boolean; updatedAt: string } }
  | { event: "run.started"; data: { runId: string; status: string } }
  | { event: "run.completed"; data: { runId: string; status: string } }
  | { event: "input.required"; data: { threadId: string; pendingRequestCount: number } };

const THREAD_KEYS: (keyof ApiThread)[] = ["status", "activeRunId", "latestRunId", "pendingRequestCount", "title", "settled", "archived"];

/**
 * Diffs a fresh read (thread, runs, and the items it covered) against the
 * state, returning the events to send and the new state. Items not in the
 * read are kept as they were.
 */
export function diffThreadState(prev: StreamState, next: { thread: ApiThread; runs: ApiRun[]; items: ApiItem[] }): { events: StreamEvent[]; state: StreamState } {
  const events: StreamEvent[] = [];
  const items = new Map(prev.items);
  const runs = new Map(prev.runs);

  const t = next.thread;
  if (!prev.thread || THREAD_KEYS.some((k) => prev.thread![k] !== t[k])) events.push({ event: "thread", data: t });

  // Oldest first, so a run that started and finished between polls reads in order.
  for (const r of [...next.runs].sort((a, b) => a.ordinal - b.ordinal)) {
    const before = runs.get(r.id);
    if (before === r.status) continue;
    const isFinal = FINAL_RUN_STATUSES.has(r.status);
    if (before === undefined && prev.thread !== null) events.push({ event: "run.started", data: { runId: r.id, status: r.status } });
    if (isFinal && (before === undefined ? prev.thread !== null : !FINAL_RUN_STATUSES.has(before))) {
      events.push({ event: "run.completed", data: { runId: r.id, status: r.status } });
    }
    runs.set(r.id, r.status);
  }

  for (const item of [...next.items].sort((a, b) => a.position - b.position)) {
    const before = items.get(item.position);
    items.set(item.position, item);
    if (!before || before.id !== item.id) {
      events.push({ event: "item.added", id: String(item.position), data: item });
      continue;
    }
    if (before.status === item.status && before.text === item.text && before.title === item.title && before.updatedAt === item.updatedAt) continue;
    const delta = before.text !== item.text ? textDelta(before.text, item.text) : undefined;
    events.push({
      event: "item.updated",
      id: String(item.position),
      data: {
        position: item.position,
        id: item.id,
        status: item.status,
        title: item.title,
        ...(before.text === item.text ? {} : delta !== undefined ? { delta } : { text: item.text }),
        textTruncated: item.textTruncated,
        updatedAt: item.updatedAt,
      },
    });
  }

  const pending = t.pendingRequestCount;
  if (pending > 0 && (prev.thread?.pendingRequestCount ?? 0) === 0) {
    events.push({ event: "input.required", data: { threadId: t.id, pendingRequestCount: pending } });
  }

  return { events, state: { thread: t, items, runs } };
}

/**
 * Where the next poll should start reading: the first item that may still
 * change (unsettled), else just past the last item we know.
 */
export function nextReadPosition(state: StreamState, startAfter: number): number {
  let firstOpen: number | undefined;
  let last = startAfter;
  for (const [pos, item] of state.items) {
    if (pos > last) last = pos;
    if (!itemSettled(item) && (firstOpen === undefined || pos < firstOpen)) firstOpen = pos;
  }
  // Positions are read with afterPosition (exclusive).
  return firstOpen !== undefined ? firstOpen - 1 : last;
}

/** Drops settled items we no longer need to keep (before the read window). */
export function pruneStreamState(state: StreamState, keepFrom: number): void {
  for (const pos of [...state.items.keys()]) if (pos < keepFrom && itemSettled(state.items.get(pos)!)) state.items.delete(pos);
}
