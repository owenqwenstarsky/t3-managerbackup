/**
 * Card watches: a card's thread is woken when someone else changes the card,
 * the way T3 Code wakes a thread that watches a pull request.
 *
 * - A thread watches its card once it's linked as the card's one thread (Plan,
 *   Run, Add to board, an agent's board_item_create / board_item_watch). The
 *   agent stops with board_item_unwatch, a person with the thread chip.
 * - Changes by people and by other agents wake it. The thread's own writes,
 *   reactor snapshots of that thread and automation moves don't.
 * - Changes are coalesced per thread: one message 15 s after the last change,
 *   at most 60 s after the first.
 * - The message is sent with `t3_thread_send` and a notification: T3 Code shows
 *   it as a notification row and queues it behind a running turn or starts one,
 *   like a PR watch's wake. Images without the argument get a plain message
 *   (mode "auto", which steers a running turn).
 * - Sends run on one queue per thread, so a slow or hung environment never
 *   delays other threads' wakes.
 * - After 10 wakes in a row caused only by agents, the watch stops (a loop
 *   guard, like T3 Code's PR watch) and the thread is told.
 */
import type { ActorInput, ItemChange } from "./boards.js";
import type { Queryable } from "./db.js";
import { reviewBotLines } from "./boardprompts.js";
import type { BoardItem } from "./shared/boards.js";

export const WATCH_QUIET_MS = 15_000;
export const WATCH_MAX_WAIT_MS = 60_000;
/** Consecutive agent-only wakes before the watch stops. */
export const WATCH_AGENT_WAKE_LIMIT = 10;
const SNIPPET = 200;
const PRIORITY_NAMES: Record<string, string> = { none: "none", low: "Low", medium: "Medium", high: "High", urgent: "Urgent" };

/** Activity a thread already knows about, because a person started it from the card (it sent its own prompt). */
const SILENT_KINDS = new Set(["created", "plan", "plan_feedback", "implement", "run"]);

export interface WatchNotification {
  summary: string;
  outcome?: "updated" | "completed" | "failed";
}

export interface BoardWatchDeps {
  db(): Queryable;
  /** Sends a message to a thread (`threads.send`, mode "auto"). */
  send(env: string, threadId: string, input: { message: string; notification?: WatchNotification }): Promise<void>;
  /** Display names for people. */
  userName(id: string | null): string;
  /** The review bot's name, for changes its threads make (default "Review bot"). */
  reviewBotName?(): string;
  quietMs?: number;
  maxWaitMs?: number;
}

interface Pending {
  env: string;
  threadId: string;
  itemId: string;
  ref: string;
  title: string;
  lines: string[];
  summaries: string[];
  agentsOnly: boolean;
  /** The review bot's name, when it made some of these changes. */
  reviewBot: string | null;
  first: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface WatchLink {
  env: string;
  thread_id: string;
}

const snippet = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= SNIPPET ? flat : `${flat.slice(0, SNIPPET - 3)}...`;
};

const show = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "nothing";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  return String(v);
};

/** Who made a change, as the agent should read it. `reviewBot`: the bot's name when its thread made it. */
export function actorLabel(actor: ActorInput, userName: (id: string | null) => string, reviewBot?: string | null): string {
  if (actor.kind === "user") return userName(actor.userId);
  if (actor.kind === "agent" && reviewBot) return `${reviewBot} (review bot)`;
  if (actor.kind === "agent") return `${userName(actor.userId)}'s agent${actor.threadId ? " (another thread)" : ""}`;
  return "Automation";
}

/** One line per activity entry, or null for entries the thread doesn't need to hear about. */
export function changeLine(who: string, a: ItemChange["activity"][number]): { line: string; summary: string } | null {
  const d = a.data;
  switch (a.kind) {
    case "comment":
      return { line: `${who} commented: "${snippet(String(d.body ?? ""))}"`, summary: `${who} commented` };
    case "status_change":
      return { line: `${who} moved it to ${show(d.to)}.`, summary: `moved to ${show(d.to)}` };
    case "link":
      if (d.kind === "thread") return null;
      return d.action === "removed"
        ? { line: `${who} unlinked ${show(d.title || d.url)}.`, summary: "link removed" }
        : { line: `${who} linked ${show(d.url)}${d.title ? ` (${String(d.title)})` : ""}.`, summary: "link added" };
    case "field_change": {
      const field = String(d.field ?? "a field");
      if (field === "description") return { line: `${who} changed the description.`, summary: "description changed" };
      if (field === "title") return { line: `${who} renamed it to "${show(d.to)}".`, summary: "renamed" };
      if (field === "assignee")
        return d.to ? { line: `${who} assigned it to ${show(d.to)}.`, summary: `assigned to ${show(d.to)}` } : { line: `${who} unassigned it.`, summary: "unassigned" };
      if (field === "priority") {
        const label = (p: unknown) => PRIORITY_NAMES[String(p)] ?? show(p);
        return { line: `${who} set the priority to ${label(d.to)}.`, summary: `priority ${label(d.to)}` };
      }
      if (field === "labels") return { line: `${who} changed the labels to ${show(d.to)}.`, summary: "labels changed" };
      if (field === "repo") return { line: `${who} set the repository to ${show(d.to)}.`, summary: "repository changed" };
      return { line: `${who} changed the ${field} field.`, summary: `${field} changed` };
    }
    default:
      return null;
  }
}

export const WATCH_CLOSING =
  "Look into each item and act on it as your task requires; board_item_current reads the whole card. This card stays linked and watched, so don't link or watch it again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call board_item_unwatch first.";

/** The wake message for one thread. */
export function watchMessage(p: Pick<Pending, "ref" | "title" | "lines"> & { reviewBot?: string | null }, stopped: boolean): string {
  return [
    `Update on board card ${p.ref} "${p.title}", which T3 Code is watching for you:`,
    ...p.lines.map((l) => `- ${l}`),
    "",
    ...(p.reviewBot
      ? [
          `${p.reviewBot} audits this card's pull request and may have pushed fixes to your PR branch: run \`git pull --rebase\` before your next push, reply on the card (board_comment) if you disagree with a fix, and fix here what it reported but couldn't fix. If nothing needs doing, end your turn.`,
          "",
        ]
      : []),
    stopped
      ? `T3 Code stopped watching ${p.ref} after ${WATCH_AGENT_WAKE_LIMIT} updates in a row that only came from agents. Call board_item_watch to watch it again.`
      : WATCH_CLOSING,
  ].join("\n");
}

/** A message that tells the thread a card was just linked to it. */
export function linkedMessage(input: { who: string; ref: string; title: string; board: string; status: string; created: boolean; review?: { name: string } | null }): string {
  return [
    `${input.who} ${input.created ? "created" : "linked"} board card ${input.ref} "${input.title}" (${input.board} · ${input.status}) for this thread. T3 Code links and watches it, and wakes you when someone else changes it.`,
    "",
    "Keep the card current as you work:",
    "- Read it with board_item_current.",
    "- Move it with board_item_update (status), and keep its description accurate (board_item_update description) when the scope becomes clear.",
    "- Post progress, questions and findings with board_comment.",
    "- One card is one change: one thread (this one), one branch and one pull request.",
    ...reviewBotLines(input.review),
    "",
    "If you were in the middle of something, carry on; just keep the card in step with it. When you hand the work back to the user, call board_item_unwatch first.",
  ].join("\n");
}

const key = (env: string, threadId: string) => `${env}\u0000${threadId}`;

/**
 * T3 Code says the thread is gone (deleted: 404 for a thread; archived: refused). Anything else,
 * such as an environment that's stopped or a failed sign-in, leaves the watch on.
 */
export function threadGone(e: unknown): boolean {
  const status = (e as { status?: unknown }).status;
  const text = (e as Error).message ?? "";
  if (status === 404) return /thread/i.test(text);
  if (status === 422) return /thread/i.test(text) && /archived/i.test(text);
  return false;
}

export function createBoardWatcher(deps: BoardWatchDeps) {
  let disposed = false;
  const quietMs = deps.quietMs ?? WATCH_QUIET_MS;
  const maxWaitMs = deps.maxWaitMs ?? WATCH_MAX_WAIT_MS;
  const pending = new Map<string, Pending>();
  /** Consecutive agent-only wakes per thread. */
  const agentWakes = new Map<string, number>();
  /** Card lookups and buffering, in the order changes commit. Fast: no environment calls. */
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => Promise<void>) => {
    if (disposed) return Promise.resolve();
    chain = chain.then(fn).catch((e: unknown) => console.error("[boards] card watch failed:", e));
    return chain;
  };
  /** Sends, one queue per thread: a hung environment only holds up its own threads. */
  const sends = new Map<string, Promise<void>>();
  const enqueueSend = (k: string, fn: () => Promise<void>) => {
    if (disposed) return Promise.resolve();
    const next = (sends.get(k) ?? Promise.resolve())
      .then(fn)
      .catch((e: unknown) => console.error("[boards] card watch send failed:", e));
    sends.set(k, next);
    void next.then(() => {
      if (sends.get(k) === next) sends.delete(k);
    });
    return next;
  };
  const allSends = () => Promise.all([...sends.values()]).then(() => undefined);

  async function watchers(itemId: string): Promise<WatchLink[]> {
    return deps
      .db()
      .query<WatchLink>(
        "SELECT env, thread_id FROM board_item_links WHERE item_id = $1 AND kind = 'thread' AND is_primary AND watching AND state NOT IN ('settled', 'archived', 'deleted')",
        [itemId],
      );
  }

  /** Whether a thread is a card's review-bot thread. */
  async function isReviewer(env: string, threadId: string): Promise<boolean> {
    const rows = await deps
      .db()
      .query("SELECT 1 FROM board_item_links WHERE kind = 'thread' AND env = $1 AND thread_id = $2 AND role = 'reviewer'", [env, threadId]);
    return rows.length > 0;
  }

  async function stopWatching(env: string, threadId: string): Promise<void> {
    await deps.db().query("UPDATE board_item_links SET watching = false WHERE kind = 'thread' AND env = $1 AND thread_id = $2", [env, threadId]);
  }

  /** Sends with the notification row, and once more without it for images that don't know the argument. */
  async function deliver(env: string, threadId: string, message: string, notification: WatchNotification): Promise<void> {
    try {
      await deps.send(env, threadId, { message, notification });
    } catch (e) {
      const text = (e as Error).message ?? "";
      if (/notification/i.test(text) && /(unrecognized|unknown|unexpected|invalid|not allowed|is not)/i.test(text)) {
        await deps.send(env, threadId, { message });
        return;
      }
      throw e;
    }
  }

  /** Takes a thread's buffered changes and sends them on that thread's own queue. */
  function flushOne(k: string): void {
    const p = pending.get(k);
    if (!p) return;
    pending.delete(k);
    if (p.timer) clearTimeout(p.timer);
    void enqueueSend(k, () => sendOne(k, p));
  }

  async function sendOne(k: string, p: Pending): Promise<void> {
    // Still watching? (An unwatch or unlink while changes were buffered wins.)
    const still = (await watchers(p.itemId)).some((w) => w.env === p.env && w.thread_id === p.threadId);
    if (!still) return;
    const count = p.agentsOnly ? (agentWakes.get(k) ?? 0) + 1 : 0;
    agentWakes.set(k, count);
    const stopped = count >= WATCH_AGENT_WAKE_LIMIT;
    const summary = `${p.ref}: ${[...new Set(p.summaries)].join(", ")}`.slice(0, 200);
    try {
      await deliver(p.env, p.threadId, watchMessage(p, stopped), { summary: stopped ? `${p.ref}: stopped watching` : summary, outcome: "updated" });
      if (stopped) {
        agentWakes.delete(k);
        await stopWatching(p.env, p.threadId);
      }
    } catch (e) {
      if (threadGone(e)) await stopWatching(p.env, p.threadId);
      else console.error(`[boards] couldn't wake thread ${p.threadId} in ${p.env} about ${p.ref}: ${(e as Error).message}`);
    }
  }

  function schedule(k: string, p: Pending, now: number): void {
    if (p.timer) clearTimeout(p.timer);
    const wait = Math.max(0, Math.min(quietMs, p.first + maxWaitMs - now));
    if (disposed) return;
    p.timer = setTimeout(() => void enqueue(async () => flushOne(k)), wait);
    p.timer.unref?.();
  }

  return {
    /** BoardDeps.onItemChange: a committed change to a card. */
    changed(item: BoardItem, actor: ActorInput, activity: ItemChange["activity"]): Promise<void> {
      if (actor.kind === "system") return chain;
      const relevant = activity.filter((a) => !SILENT_KINDS.has(a.kind));
      if (!relevant.length) return chain;
      return enqueue(async () => {
        const links = await watchers(item.id);
        const bot = actor.kind === "agent" && actor.threadId && (await isReviewer(actor.env, actor.threadId)) ? deps.reviewBotName?.().trim() || "Review bot" : null;
        const who = actorLabel(actor, deps.userName, bot);
        const lines = relevant.flatMap((a) => changeLine(who, a) ?? []);
        if (!lines.length) return;
        const now = Date.now();
        for (const w of links) {
          // Its own writes (tools, snapshots) never wake a thread.
          if (actor.kind === "agent" && actor.env === w.env && actor.threadId === w.thread_id) continue;
          const k = key(w.env, w.thread_id);
          const p = pending.get(k) ?? {
            env: w.env,
            threadId: w.thread_id,
            itemId: item.id,
            ref: item.ref,
            title: item.title,
            lines: [],
            summaries: [],
            agentsOnly: true,
            reviewBot: null,
            first: now,
            timer: null,
          };
          p.title = item.title;
          p.lines.push(...lines.map((l) => l.line));
          p.summaries.push(...lines.map((l) => l.summary));
          if (actor.kind === "user") p.agentsOnly = false;
          if (bot) p.reviewBot = bot;
          pending.set(k, p);
          schedule(k, p, now);
        }
      });
    },

    /** A card was just linked to a thread by someone (Add to board): tell it now. */
    linked(env: string, threadId: string, input: Parameters<typeof linkedMessage>[0]): Promise<void> {
      return enqueueSend(key(env, threadId), async () => {
        agentWakes.delete(key(env, threadId));
        try {
          await deliver(env, threadId, linkedMessage(input), { summary: `${input.created ? "Created" : "Added to"} ${input.ref}`.slice(0, 200), outcome: "updated" });
        } catch (e) {
          console.error(`[boards] couldn't tell thread ${threadId} in ${env} about ${input.ref}: ${(e as Error).message}`);
        }
      });
    },

    /** Sends everything buffered now and waits for the sends (tests). */
    async flush(): Promise<void> {
      // Queued after any change still being looked up, so those are included.
      await enqueue(async () => {
        for (const k of [...pending.keys()]) flushOne(k);
      });
      await allSends();
    },

    async dispose(): Promise<void> {
      disposed = true;
      for (const p of pending.values()) if (p.timer) clearTimeout(p.timer);
      pending.clear();
      await chain;
      for (const p of pending.values()) if (p.timer) clearTimeout(p.timer);
      pending.clear();
      await allSends();
    },

    /** Waits for queued lookups and sends (tests). */
    async idle(): Promise<void> {
      await chain;
      await allSends();
    },
  };
}

export type BoardWatcher = ReturnType<typeof createBoardWatcher>;
