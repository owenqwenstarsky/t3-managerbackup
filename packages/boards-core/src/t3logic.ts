import type { ThreadModel, ThreadModels } from "./boards.js";
import { byRank, rankBetween } from "./boards.js";
/** The newest pull request on a card that isn't closed (links come oldest first). */
export function latestPr<L extends { kind: string; state: string }>(links: readonly L[]): L | null {
  return links.findLast((l) => l.kind === "pull_request" && l.state !== "closed") ?? null;
}

/** The pull request number in a GitHub- or Gitea-style PR URL, even with a trailing path or hash. */
export function prNumber(url: string | null): string | null {
  return url?.match(/\/pulls?\/(\d+)(?:[/?#]|$)/)?.[1] ?? null;
}

const PRIORITY_NAMES: Record<string, string> = {
  none: "none",
  low: "Low",
  medium: "Medium",
  high: "High",
  urgent: "Urgent",
};

const show = (v: unknown): string =>
  v === null || v === undefined || v === ""
    ? "nothing"
    : Array.isArray(v)
      ? v.length
        ? v.join(", ")
        : "none"
      : String(v);

/** What a non-comment activity entry did, after its actor's name ("moved it to In review"). */
export function activityText(kind: string, data: Record<string, unknown>): string {
  switch (kind) {
    case "created":
      return "created the card";
    case "status_change":
      return `moved it ${data.from ? `from ${show(data.from)} ` : ""}to ${show(data.to)}${
        data.reason ? ` (${show(data.reason)})` : ""
      }`;
    case "field_change": {
      const field = String(data.field ?? "a field");
      if (field === "description") return "changed the description";
      if (field === "title") return `renamed it to "${show(data.to)}"`;
      if (field === "assignee")
        return data.to ? `assigned it to ${show(data.to)}` : "unassigned it";
      if (field === "priority")
        return `set the priority to ${PRIORITY_NAMES[String(data.to)] ?? show(data.to)}`;
      if (field === "labels") return `set the labels to ${show(data.to)}`;
      if (field === "repo") return `set the repository to ${show(data.to)}`;
      return `changed ${field}`;
    }
    case "link": {
      const what =
        data.kind === "thread"
          ? `thread ${show(data.title)}`
          : `${data.kind === "pull_request" ? "PR" : "issue"} ${show(data.url ?? data.title)}`;
      return `${data.action === "removed" ? "unlinked" : "linked"} ${what}`;
    }
    case "plan":
      return `proposed plan v${show(data.version)}`;
    case "plan_feedback":
      return `requested changes to plan v${show(data.version)}`;
    case "implement":
      return `approved plan v${show(data.version)}${data.via ? ` in ${show(data.via)}` : ""}${
        data.model ? ` (${show(data.model)})` : ""
      }`;
    case "run":
      return `${data.mode === "plan" ? "started planning in a thread" : "started a thread"}${
        data.model ? ` (${show(data.model)})` : ""
      }`;
    default:
      return kind.replace(/_/g, " ");
  }
}


/**
 * Colour names stored on statuses, select options and labels → CSS colours. Fixed hues
 * (they're data, like a label's colour), mixed with the theme's own surfaces where shown.
 */
export const COLOR_VALUES: Record<string, string> = {
  gray: "var(--color-zinc-500, oklch(55.2% 0.016 285.938))",
  blue: "var(--color-blue-500, oklch(62.3% 0.214 259.815))",
  orange: "var(--color-orange-500, oklch(70.5% 0.213 47.604))",
  teal: "var(--color-teal-500, oklch(70.4% 0.14 182.503))",
  yellow: "var(--color-yellow-500, oklch(79.5% 0.184 86.047))",
  pink: "var(--color-pink-500, oklch(65.6% 0.241 354.308))",
  green: "var(--color-green-500, oklch(72.3% 0.219 149.579))",
  purple: "var(--color-violet-500, oklch(60.6% 0.25 292.717))",
  red: "var(--color-red-500, oklch(63.7% 0.237 25.331))",
};

export const colorValue = (name: string): string => COLOR_VALUES[name] ?? COLOR_VALUES.gray!;

/** Labels get a stable colour from their text. */
export function labelColorName(label: string): string {
  let h = 0;
  for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ["blue", "orange", "teal", "yellow", "pink", "green", "purple", "red"][h % 8]!;
}


/** A key suggested from a board's name: initials of several words, or the first four letters. */
export function suggestKey(title: string): string {
  const words = title
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const k = words.length > 1 ? words.map((w) => w[0]).join("") : (words[0] ?? "").slice(0, 4);
  return /^[A-Z]/.test(k) ? k.slice(0, 10) : "";
}


/** A column's cards, in board order. */
export function columnItems<T extends { statusId: string; rank: string; number: number }>(
  items: readonly T[],
  statusId: string,
): T[] {
  return items.filter((i) => i.statusId === statusId).sort(byRank);
}

export interface BoardFilter {
  q: string;
  assignee: string;
  label: string;
  priority: string;
}

interface FilterableItem {
  ref: string;
  title: string;
  labels: readonly string[];
  repo: string | null;
  assigneeId: string | null;
  priority: string;
}

/** Whether a card passes the board's filters. `assignee` is "", "me", "none" or a user id. */
export function matches(item: FilterableItem, f: BoardFilter, meId: string | null): boolean {
  if (f.q) {
    const hay =
      `${item.ref} ${item.title} ${item.labels.join(" ")} ${item.repo ?? ""}`.toLowerCase();
    if (
      !f.q
        .toLowerCase()
        .split(/\s+/)
        .every((w) => hay.includes(w))
    )
      return false;
  }
  if (f.assignee === "me" && (!meId || item.assigneeId !== meId)) return false;
  if (f.assignee === "none" && item.assigneeId) return false;
  if (f.assignee && !["me", "none"].includes(f.assignee) && item.assigneeId !== f.assignee)
    return false;
  if (f.label && !item.labels.includes(f.label)) return false;
  if (f.priority && item.priority !== f.priority) return false;
  return true;
}


/** The board's statuses in column order. */
export function sortedStatuses<T extends { position: number }>(statuses: readonly T[]): T[] {
  return [...statuses].sort((a, b) => a.position - b.position);
}

/**
 * What a card's Plan section shows: `done` (a summary; starting over is tucked away), `start`
 * (no plan, no live thread), `working` (a thread works without a plan), `planning` (the first
 * plan is being written) or `plan` (ready, being revised, or being implemented).
 */
export type PlanView = "done" | "start" | "working" | "planning" | "plan";

const ENDED = new Set(["settled", "archived", "deleted"]);

/** Whether a card's thread has ended (or it has none), so the card can start over. */
export function threadEnded(thread: { state: string } | null | undefined): boolean {
  return !thread || ENDED.has(thread.state);
}

export function planView(
  item: {
    plan: { state: string };
    links: readonly { kind: string; primary: boolean; state: string }[];
  },
  category: string | undefined,
): PlanView {
  const thread = item.links.find((l) => l.kind === "thread" && l.primary) ?? null;
  const ended = threadEnded(thread);
  // A finished card isn't something to plan: say how it ended. A live thread still shows its work.
  if (category === "done" && (ended || thread?.state !== "running")) return "done";
  if (item.plan.state === "none") return ended ? "start" : "working";
  if (item.plan.state === "planning") return "planning";
  return "plan";
}

/** The dashboard's answer when a content edit lost to someone else's (HTTP 409). */
export function isConflictMessage(message: string): boolean {
  return /^Someone else changed /.test(message);
}

/** A content field (title, description, repository, custom field) as an edit of it began. */
export interface EditStart {
  value: string;
  version: number | undefined;
}

/**
 * The content version a field's save sends. If someone else changed this field since the edit
 * began, the version it began from, so the save is refused instead of overwriting them; otherwise
 * the card's current one (another field's change moved it, which this save leaves alone).
 */
export function editVersion(start: EditStart | null, current: EditStart): number | undefined {
  return start !== null && start.value !== current.value ? start.version : current.version;
}

export type CardMove = { afterId: string | null } | { beforeId: string };

/**
 * Where a card lands at `index` of a column (counted without the card itself): the `move` the
 * dashboard takes, a rank to show until the board answers, and whether nothing changes.
 */
export function placeInColumn<T extends { id: string; rank: string }>(
  column: readonly T[],
  item: { id: string; rank: string },
  index: number,
): { move: CardMove; rank: string; unchanged: boolean } {
  const others = column.filter((i) => i.id !== item.id);
  const after = others[index - 1] ?? null;
  const before = others[index] ?? null;
  const at = column.findIndex((i) => i.id === item.id);
  const unchanged =
    at >= 0 && column[at - 1]?.id === after?.id && column[at + 1]?.id === before?.id;
  let rank = item.rank;
  try {
    rank =
      after && before && after.rank >= before.rank
        ? rankBetween(after.rank, null)
        : rankBetween(after?.rank, before?.rank);
  } catch {
    // Ranks out of order: keep the old one on screen; the dashboard decides.
  }
  const move: CardMove = after
    ? { afterId: after.id }
    : before
      ? { beforeId: before.id }
      : { afterId: null };
  return { move, rank, unchanged };
}

/** Labels typed as "bug, ui", trimmed and without repeats. */
export function parseLabels(text: string): string[] {
  return [
    ...new Set(
      text
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ];
}


/** The model Implement switches to: the thread's chosen model, then the board default. */
export function implementModel(models: ThreadModels | undefined, defaults: ThreadModels | undefined): ThreadModel | null { return models ? models.implement : (defaults?.implement ?? null); }
