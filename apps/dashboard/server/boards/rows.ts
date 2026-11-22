import type { ItemChange } from "./store.js";
import { createHash } from "node:crypto";
import { type Fetcher } from "../boardgitea.js";
import { boardStreams, type BoardStreams } from "../boardstream.js";
import { db, type Db, type Queryable } from "../db.js";
import { type GiteaServer } from "../gitea.js";
import { settings } from "../settings.js";
import { CATEGORY_LABELS, DEFAULT_AUTOMATION, itemRef, threadModelsOf, type ActivityKind, type BoardAutomation, type BoardField, type BoardItem, type BoardLink, type BoardStatus, type CustomValue, type FieldKind, type LinkKind, type LinkState, type PlanState, type Priority, type ReviewBotSettings, type ReviewVerdict, type DepRef, REVIEW_VERDICTS, type ReviewInfo, type ReviewState, type SelectOption, type StatusCategory, type ThreadModels } from "../shared/boards.js";
import { directory } from "../users.js";

export interface BoardDeps {
  db(): Db;
  /** Called after every committed card change (card watches wake threads from here). */
  onItemChange?: (item: BoardItem, actor: ActorInput, activity: ItemChange["activity"]) => void;
  /** Called after a person links a card to a thread (Add to board), so the thread is told. */
  onThreadLinked?: (env: string, threadId: string, info: ThreadLinkedInfo) => void;
  directory: Pick<typeof directory, "ensureLoaded" | "users" | "user">;
  streams: BoardStreams;
  giteaServers(): GiteaServer[];
  fetcher?: Fetcher;
  now(): number;
  /** The review bot's settings (none: no bot). */
  reviewBot?(): ReviewBotSettings;
  /** The small model's id ("" or none: off), so the UI offers Refine only when it works. */
  smallModel?(): string;
}

export const defaultBoardDeps: BoardDeps = {
  db,
  directory,
  streams: boardStreams,
  giteaServers: () => settings.raw.giteaServers,
  now: Date.now,
  reviewBot: () => settings.raw.reviewBot,
  smallModel: () => settings.raw.smallModel.model,
};

/** What a thread is told when a person links a card to it. */
export interface ThreadLinkedInfo {
  who: string;
  ref: string;
  title: string;
  board: string;
  status: string;
  created: boolean;
  /** The review bot audits this board's PRs. */
  review?: { name: string } | null;
}

/** Who made a change. Agents act for their environment's owner. */
export type ActorInput =
  | { kind: "user"; userId: string }
  | { kind: "agent"; userId: string | null; env: string; threadId?: string | null }
  | { kind: "system" };

export const COLORS = ["gray", "blue", "orange", "green", "yellow", "pink", "purple", "red", "teal"] as const;
export type BoardColor = (typeof COLORS)[number];

export const DEFAULT_STATUSES: { name: string; color: BoardColor; category: StatusCategory }[] = [
  { name: "Todo", color: "gray", category: "todo" },
  { name: "In progress", color: "blue", category: "in_progress" },
  { name: "In review", color: "purple", category: "review" },
  { name: "Done", color: "green", category: "done" },
];

// --- rows --------------------------------------------------------------------

export interface BoardRow {
  id: string;
  key: string;
  title: string;
  description: string;
  item_seq: number;
  automation: Partial<BoardAutomation>;
  default_repo: string | null;
  thread_models: Partial<ThreadModels> | null;
  archive_after_days?: number | null;
  created_at: number;
}

export interface StatusRow {
  id: string;
  board_id: string;
  name: string;
  color: string;
  category: StatusCategory;
  position: number;
}

export interface FieldRow {
  id: string;
  board_id: string;
  name: string;
  kind: FieldKind;
  options: SelectOption[];
  position: number;
}

export interface ItemRow {
  id: string;
  board_id: string;
  number: number;
  title: string;
  body?: string;
  status_id: string;
  assignee_user_id: string | null;
  priority: Priority;
  labels: string[];
  repo: string | null;
  rank: string;
  custom: Record<string, CustomValue>;
  version: number;
  content_version: number;
  plan_md?: string | null;
  plan_version: number;
  plan_state: PlanState;
  plan_body_hash: string | null;
  plan_updated_at: number | null;
  plan_source_id: string | null;
  manual_move_at: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  archived_at?: number | null;
  body_hash: string;
  board_key: string;
}

export interface LinkRow {
  id: string;
  item_id: string;
  kind: LinkKind;
  is_primary: boolean;
  env: string | null;
  environment_id: string | null;
  thread_id: string | null;
  url: string | null;
  title: string;
  state: LinkState;
  mode: "plan" | "default" | null;
  watching: boolean;
  role?: string | null;
  models?: Partial<ThreadModels> | null;
  created_at: number;
  updated_at: number;
}

export interface ReviewRow {
  id: string;
  item_id: string;
  pr_url: string;
  env: string;
  thread_id: string | null;
  thread_url: string | null;
  link_id: string | null;
  /** The review thread's branch (migration 15), for the worker cleanup. */
  branch: string | null;
  head_ref: string;
  base_ref: string;
  can_push: boolean;
  state: ReviewState;
  end_reason: string | null;
  audited_sha: string | null;
  seen_sha: string | null;
  seen_at: number | null;
  rounds: number;
  turn_started_at: number | null;
  ending_since: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  /** The last verdict (migration 16). */
  verdict: string | null;
  verdict_summary: string | null;
  verdict_at: number | null;
  verdict_sha: string | null;
  /** Audits in a row that ended in changes-requested. */
  rejections: number;
}

export function toReview(r: ReviewRow, bot: string): ReviewInfo {
  return {
    id: r.id,
    bot,
    state: r.state,
    prUrl: r.pr_url,
    env: r.env,
    threadUrl: r.thread_url,
    auditedSha: r.audited_sha,
    rounds: r.rounds,
    canPush: r.can_push,
    lastError: r.last_error,
    updatedAt: iso(r.updated_at),
    verdict:
      r.verdict && (REVIEW_VERDICTS as readonly string[]).includes(r.verdict)
        ? { kind: r.verdict as ReviewVerdict["kind"], summary: r.verdict_summary ?? "", at: iso(Number(r.verdict_at ?? r.updated_at)), sha: r.verdict_sha }
        : null,
  };
}

export interface ActivityRow {
  id: string;
  item_id: string;
  actor_kind: "user" | "agent" | "system";
  actor_user_id: string | null;
  actor_env: string | null;
  actor_thread_id: string | null;
  kind: ActivityKind;
  data: Record<string, unknown>;
  at: number;
}

/**
 * Ranks compare by code point (rankBetween uses JavaScript's string order), so SQL must sort them
 * byte-wise too: under a database's linguistic collation (en_US) "k" sorts before "V".
 */
export const RANK_ORDER = `i.rank COLLATE "C", i.number`;

export const iso = (n: number) => new Date(Number(n)).toISOString();
export const bodyHash = (body: string) => createHash("md5").update(body, "utf8").digest("hex");

/** Columns whose change is a content edit (bumps `content_version`, checked against `contentVersion`). */
export const CONTENT_COLUMNS = ["title", "body", "custom", "repo"];

/** Card columns without the large text ones; `body_hash` drives "changed since plan". */
export const ITEM_COLUMNS = `i.id, i.board_id, i.number, i.title, i.status_id, i.assignee_user_id, i.priority, i.labels, i.repo, i.rank,
  i.custom, i.version, i.content_version, i.plan_version, i.plan_state, i.plan_body_hash, i.plan_updated_at, i.plan_source_id, i.manual_move_at, i.created_by,
  i.created_at, i.updated_at, i.closed_at, i.archived_at, md5(i.body) AS body_hash, b.key AS board_key`;

export function toStatus(r: StatusRow): BoardStatus {
  return { id: r.id, name: r.name, color: r.color, category: r.category, position: r.position };
}
export function toField(r: FieldRow): BoardField {
  return { id: r.id, name: r.name, kind: r.kind, options: r.options ?? [], position: r.position };
}
export function toLink(r: LinkRow): BoardLink {
  return {
    id: r.id, kind: r.kind, primary: r.is_primary, env: r.env, environmentId: r.environment_id, threadId: r.thread_id,
    url: r.url, title: r.title, state: r.state, mode: r.mode, watching: r.kind === "thread" && r.watching === true,
    ...(r.kind === "thread" && r.role === "reviewer" ? { role: "reviewer" as const } : {}),
    ...(r.kind === "thread" && r.models ? { models: threadModelsOf(r.models) } : {}), updatedAt: iso(r.updated_at),
  };
}

/** Pull requests that count against "one card, one PR": anything not closed without merging. */
export function livePrCount(links: Pick<LinkRow, "kind" | "state">[]): number {
  return links.filter((l) => l.kind === "pull_request" && l.state !== "closed").length;
}

export function toItem(r: ItemRow, links: LinkRow[]): BoardItem {
  const prs = livePrCount(links);
  return {
    id: r.id,
    boardId: r.board_id,
    ref: itemRef(r.board_key, r.number),
    number: r.number,
    title: r.title,
    statusId: r.status_id,
    assigneeId: r.assignee_user_id,
    priority: r.priority,
    labels: r.labels ?? [],
    repo: r.repo,
    rank: r.rank,
    custom: r.custom ?? {},
    version: r.version,
    contentVersion: r.content_version ?? 0,
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    closedAt: r.closed_at === null ? null : iso(r.closed_at),
    plan: {
      state: r.plan_state,
      version: r.plan_version,
      updatedAt: r.plan_updated_at === null ? null : iso(r.plan_updated_at),
      stale: r.plan_state !== "none" && r.plan_version > 0 && r.plan_body_hash !== null && r.plan_body_hash !== r.body_hash,
    },
    links: links.sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || a.created_at - b.created_at).map(toLink),
    warnings: prs > 1 ? [`${prs} PRs linked, expected one`] : [],
    ...(r.archived_at ? { archivedAt: iso(Number(r.archived_at)) } : {}),
  };
}

/** Cards a set of cards wait for that aren't done yet, as refs, per card. */
export async function openBlockers(q: Queryable, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const rows = await q.query<{ item_id: string; ref: string }>(
    `SELECT d.item_id, b.key || '-' || i.number AS ref
     FROM board_item_deps d
     JOIN board_items i ON i.id = d.blocked_by
     JOIN boards b ON b.id = i.board_id
     JOIN board_statuses st ON st.id = i.status_id
     WHERE d.item_id = ANY($1) AND st.category <> 'done' AND i.archived_at IS NULL
     ORDER BY b.key, i.number`,
    [ids],
  );
  for (const r of rows) out.set(r.item_id, [...(out.get(r.item_id) ?? []), r.ref]);
  return out;
}

/** One card's dependencies in both directions. */
export async function depsOf(q: Queryable, id: string): Promise<{ blockedBy: DepRef[]; blocks: DepRef[] }> {
  const rows = await q.query<{ dir: string; id: string; ref: string; title: string; done: boolean }>(
    `SELECT 'by' AS dir, i.id, b.key || '-' || i.number AS ref, i.title, st.category = 'done' AS done
     FROM board_item_deps d JOIN board_items i ON i.id = d.blocked_by JOIN boards b ON b.id = i.board_id JOIN board_statuses st ON st.id = i.status_id
     WHERE d.item_id = $1
     UNION ALL
     SELECT 'blocks', i.id, b.key || '-' || i.number, i.title, st.category = 'done'
     FROM board_item_deps d JOIN board_items i ON i.id = d.item_id JOIN boards b ON b.id = i.board_id JOIN board_statuses st ON st.id = i.status_id
     WHERE d.blocked_by = $1`,
    [id],
  );
  const pick = (dir: string) => rows.filter((r) => r.dir === dir).map((r) => ({ id: r.id, ref: r.ref, title: r.title, done: r.done === true }));
  return { blockedBy: pick("by"), blocks: pick("blocks") };
}

export function automationOf(r: Pick<BoardRow, "automation">): BoardAutomation {
  return { ...DEFAULT_AUTOMATION, ...(r.automation ?? {}) };
}

/** Status names by category, for messages. */
export function categoryLabel(c: StatusCategory): string {
  return CATEGORY_LABELS[c];
}
