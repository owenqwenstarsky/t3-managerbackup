// Boards: types and pure helpers shared by the dashboard server and web UI.

export type StatusCategory = "todo" | "in_progress" | "review" | "done";
export const STATUS_CATEGORIES: StatusCategory[] = ["todo", "in_progress", "review", "done"];
export const CATEGORY_LABELS: Record<StatusCategory, string> = { todo: "To do", in_progress: "In progress", review: "In review", done: "Done" };

export type Priority = "none" | "low" | "medium" | "high" | "urgent";
export const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];

export type FieldKind = "text" | "number" | "select" | "date";
export type PlanState = "none" | "planning" | "ready" | "revising" | "approved";
export type LinkKind = "thread" | "pull_request" | "issue";
export type LinkState = "running" | "idle" | "settled" | "archived" | "deleted" | "open" | "merged" | "closed" | "unknown";

/** Each automation rule, switchable per board. */
export interface BoardAutomation {
  /** An implementation run starts in the card's thread → In progress. Planning runs never move a card. */
  runToInProgress: boolean;
  /** A PR is linked or opened → In review. */
  prToReview: boolean;
  /** The PR is merged → Done. */
  mergedToDone: boolean;
  /** The PR is closed without merging → back to In progress. */
  closedToInProgress: boolean;
  /** The thread is settled and no PR is open → Done. */
  settledToDone: boolean;
}
export const DEFAULT_AUTOMATION: BoardAutomation = {
  runToInProgress: true,
  prToReview: true,
  mergedToDone: true,
  closedToInProgress: true,
  settledToDone: false,
};
export const AUTOMATION_LABELS: Record<keyof BoardAutomation, { label: string; hint: string }> = {
  runToInProgress: { label: "Implementation starts → In progress", hint: "When the card's thread starts working outside plan mode." },
  prToReview: { label: "PR opened → In review", hint: "When a pull request is linked to the card or its thread." },
  mergedToDone: { label: "PR merged → Done", hint: "Checked by the thread and by the Gitea sweep about once a minute." },
  closedToInProgress: { label: "PR closed without merging → In progress", hint: "Moves the card back so the work isn't lost." },
  settledToDone: { label: "Thread settled without a PR → Done", hint: "For cards that don't produce code." },
};

export interface BoardStatus {
  id: string;
  name: string;
  color: string;
  category: StatusCategory;
  position: number;
}

export interface SelectOption {
  id: string;
  name: string;
  color: string;
}

export interface BoardField {
  id: string;
  name: string;
  kind: FieldKind;
  options: SelectOption[];
  position: number;
}

/**
 * The model a board thread runs on. `provider` is a T3 provider instance id (e.g. "claudeAgent"),
 * `effort` "" is the provider's default, `fastMode` applies where the model offers it.
 */
export interface ThreadModel {
  provider: string;
  model: string;
  effort: string;
  fastMode: boolean;
}

/** Models for a card's thread: planning, then implementing (also "Run without plan"). null: the environment's default. */
export interface ThreadModels {
  plan: ThreadModel | null;
  implement: ThreadModel | null;
}

export const NO_THREAD_MODELS: ThreadModels = { plan: null, implement: null };

/** Fills in a stored value (jsonb, possibly from an older dashboard). */
export function threadModelsOf(v: Partial<ThreadModels> | null | undefined): ThreadModels {
  return { plan: v?.plan ?? null, implement: v?.implement ?? null };
}

/** Whether two selections run the same thread setup (null is the environment's default). */
export function sameThreadModel(a: ThreadModel | null | undefined, b: ThreadModel | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.fastMode === b.fastMode;
}

/** "claude-opus-5-5 · high · fast", or "Environment default". */
export function threadModelLabel(m: ThreadModel | null | undefined): string {
  if (!m) return "Environment default";
  return [m.model, m.effort || null, m.fastMode ? "fast" : null].filter(Boolean).join(" · ");
}

/** One environment's providers and models, read from its T3 Code (GET /boards/models?env=). */
export interface ModelCatalog {
  providers: CatalogProvider[];
  /** Set when the environment couldn't be read; pickers fall back to typed fields. */
  error?: string;
}
export interface CatalogProvider {
  id: string;
  driverKind: string;
  label: string;
  /** Why it can't run threads right now (e.g. not signed in). */
  unavailable?: string;
  models: CatalogModel[];
}
export interface CatalogModel {
  id: string;
  label: string;
  /** Effort levels the model takes; empty: no effort option. */
  efforts: string[];
  effortDefault?: string;
  fastMode: boolean;
}

export interface BoardSummary {
  id: string;
  key: string;
  title: string;
  description: string;
  itemCount: number;
  openCount: number;
  /** New cards start with this repository (owner/name). */
  defaultRepo: string | null;
  /** Default models for the board's threads. */
  threadModels: ThreadModels;
  createdAt: string;
}

export interface BoardLink {
  id: string;
  kind: LinkKind;
  /** The card's one thread. */
  primary: boolean;
  env: string | null;
  environmentId: string | null;
  threadId: string | null;
  url: string | null;
  title: string;
  state: LinkState;
  /** Thread links: the interaction mode last reported ("plan" while planning). */
  mode: "plan" | "default" | null;
  /** Thread links: T3 Code wakes this thread when someone else changes the card. */
  watching: boolean;
  /** "reviewer": the review bot's thread on this card. */
  role?: "reviewer";
  /** Thread links started from the board: the models chosen for planning and implementing. */
  models?: ThreadModels;
  updatedAt: string;
}

export interface PlanInfo {
  state: PlanState;
  version: number;
  updatedAt: string | null;
  /** The card's description changed after this plan was made. */
  stale: boolean;
}

export type CustomValue = string | number | null;

/** A card as listed on a board (no description, plan text or activity). */
export interface BoardItem {
  id: string;
  boardId: string;
  /** "T3M-12" */
  ref: string;
  number: number;
  title: string;
  statusId: string;
  assigneeId: string | null;
  priority: Priority;
  labels: string[];
  repo: string | null;
  rank: string;
  custom: Record<string, CustomValue>;
  /** Goes up on every change (moves, comments, links, automation). */
  version: number;
  /**
   * Goes up only when the title, description, repository or custom values change.
   * Content edits send this as `contentVersion`; a stale one gets 409 with the current card.
   */
  contentVersion: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  plan: PlanInfo;
  links: BoardLink[];
  /** e.g. "2 PRs linked, expected one". */
  warnings: string[];
  /** Refs of the unfinished cards this one waits for. */
  blockedBy?: string[];
  /** Archived cards are left out of the board's views (ISO time). */
  archivedAt?: string | null;
}

/** A card another card depends on, or that depends on it. */
export interface DepRef {
  id: string;
  ref: string;
  title: string;
  done: boolean;
}

export type ActivityKind = "created" | "comment" | "field_change" | "status_change" | "link" | "plan" | "plan_feedback" | "implement" | "run" | "dependency" | "archive";

export interface Actor {
  kind: "user" | "agent" | "system";
  userId: string | null;
  /** A person's display name; for an agent, its environment owner's (shown as "<name>'s agent", never as the person). */
  name: string;
  env: string | null;
  threadId: string | null;
  /** "reviewer": the review bot's thread (then `name` is the bot's name). */
  role?: "reviewer";
}

export interface Activity {
  id: string;
  kind: ActivityKind;
  actor: Actor;
  data: Record<string, unknown>;
  at: string;
}

/** A card with everything the card panel shows. */
export interface BoardItemDetail extends BoardItem {
  body: string;
  planMd: string | null;
  activity: Activity[];
  /** The review bot's latest review of this card's pull request, if it has one. */
  review: ReviewInfo | null;
  /** Cards this one is blocked by, and the cards it blocks. */
  deps: { blockedBy: DepRef[]; blocks: DepRef[] };
}

// --- review bot --------------------------------------------------------------

/**
 * auditing: a turn is running; idle: waiting for new commits; ending: settles once its turn ends;
 * settled: the PR merged; closed: the PR closed; stopped: by a person or the round limit; failed.
 */
export type ReviewState = "auditing" | "idle" | "ending" | "settled" | "closed" | "stopped" | "failed";
export const ACTIVE_REVIEW_STATES: ReviewState[] = ["auditing", "idle", "ending"];

export interface ReviewInfo {
  id: string;
  /** The bot's name (settings). */
  bot: string;
  state: ReviewState;
  prUrl: string;
  env: string;
  threadUrl: string | null;
  /** The last head commit the bot audited. */
  auditedSha: string | null;
  rounds: number;
  /** Fork PRs: the bot can't push, so it suggests fixes in comments. */
  canPush: boolean;
  lastError: string | null;
  updatedAt: string;
  /** The bot's last verdict (the "Verdict:" line of its summary comment). */
  verdict: ReviewVerdict | null;
}

export const REVIEW_VERDICTS = ["approved", "fixed", "changes-requested", "needs-human"] as const;
export type ReviewVerdictKind = (typeof REVIEW_VERDICTS)[number];

export interface ReviewVerdict {
  kind: ReviewVerdictKind;
  /** The rest of the summary comment, cut short. */
  summary: string;
  at: string;
  /** The head commit it was given for. */
  sha: string | null;
}

/** One board's own review settings, on top of the bot's. */
export interface ReviewBoardProfile {
  /** Added to the bot's instructions for this board's cards. */
  instructions?: string;
  /** Instead of the bot's model. */
  model?: ThreadModel;
}

/** settings.json → reviewBot (admin-only; nothing secret). */
export interface ReviewBotSettings {
  enabled: boolean;
  /** The environment review threads run in. */
  env: string;
  /** Shown in comments and prompts. */
  name: string;
  /** effort "" is the provider's default. */
  model: ThreadModel;
  /** Extra audit focus from the admin (markdown). */
  instructions: string;
  /** Board keys it reviews; empty: every board. */
  boards: string[];
  /** Audits per PR (the first one included) before it stops. */
  maxRounds: number;
  /** New commits wait this long for more pushes before a follow-up audit. */
  debounceSeconds: number;
  /** One audit turn may run this long. */
  turnTimeoutMinutes: number;
  /**
   * Audits in a row that end in changes-requested before the bot stops and
   * asks for a person (implementer and reviewer going back and forth). 0: never.
   */
  stopAfterRejections: number;
  /** Wait for the PR's CI to finish before auditing, and tell the bot how it went. */
  waitForCi: boolean;
  /** Post each verdict on the PR as a Gitea review (approve or request changes). */
  postPrReview: boolean;
  /** Per board key. */
  profiles: Record<string, ReviewBoardProfile>;
  /** Signs Gitea's push and pull request webhooks (POST /api/hooks/gitea). */
  webhookSecret: string;
}

/** The bot, when it reviews cards on `boardKey`. */
export function reviewBotFor(s: ReviewBotSettings | undefined, boardKey: string): { name: string } | null {
  if (!s?.enabled || !s.env) return null;
  if (s.boards.length && !s.boards.includes(boardKey.toUpperCase())) return null;
  return { name: s.name.trim() || "Review bot" };
}

/** "T3M" from "T3M-12". */
export function boardKeyOfRef(ref: string): string {
  return ref.slice(0, Math.max(0, ref.lastIndexOf("-")));
}

export interface BoardUser {
  id: string;
  username: string;
  displayName: string;
}

export interface BoardDetail {
  id: string;
  key: string;
  title: string;
  description: string;
  /** New cards start with this repository (owner/name) unless they name another. */
  defaultRepo: string | null;
  /** Default models for threads started from the board's cards. */
  threadModels: ThreadModels;
  automation: BoardAutomation;
  statuses: BoardStatus[];
  fields: BoardField[];
  items: BoardItem[];
  /** Done cards are archived this many days after they last changed; null: never. */
  archiveAfterDays: number | null;
  /** Active users, for assignee pickers. */
  users: BoardUser[];
  /** The review bot, when it audits this board's PRs. */
  reviewBot?: { name: string } | null;
  /** A small model is set up, so cards' descriptions can be refined (POST /items/:id/refine). */
  refine?: boolean;
  /** The stream's current sequence: pass it as Last-Event-ID to resume from here. */
  seq: number;
}

export type BoardEvent =
  | { type: "item"; item: BoardItem }
  | { type: "item.deleted"; id: string }
  /** Statuses, fields, settings or the board itself changed: refetch it. */
  | { type: "board" };

// --- inputs ----------------------------------------------------------------

export interface ItemPatch {
  /**
   * The card's `contentVersion` the edit started from. Content edits (title, description,
   * repository, fields) need it or the legacy `version`; moves and quick edits may omit both.
   */
  contentVersion?: number;
  /** Legacy: the card's `version` (any change bumps it). Prefer `contentVersion`. */
  version?: number;
  title?: string;
  body?: string;
  statusId?: string;
  assigneeId?: string | null;
  priority?: Priority;
  labels?: string[];
  repo?: string | null;
  custom?: Record<string, CustomValue>;
  /** Place the card between two neighbours in its (new) column. */
  move?: { afterId?: string | null; beforeId?: string | null };
}

export const BOARD_LIMITS = {
  title: 300,
  body: 64_000,
  comment: 16_000,
  labels: 20,
  label: 40,
  statuses: 20,
  fields: 30,
  options: 50,
  textValue: 2_000,
};

/** Board keys: 2–10 capitals and digits, starting with a letter ("T3M"). */
export function isBoardKey(key: string): boolean {
  return /^[A-Z][A-Z0-9]{1,9}$/.test(key);
}

export function itemRef(key: string, number: number): string {
  return `${key}-${number}`;
}

// --- fractional ranks --------------------------------------------------------
// Order within a column is a string that sorts between its neighbours, so a move
// writes one row. Digits are 0-9A-Za-z (ASCII order), and ranks never end in "0".

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length;

function digit(s: string, i: number, fallback: number): number {
  return i < s.length ? DIGITS.indexOf(s[i]) : fallback;
}

/** A rank strictly between `a` and `b` (either may be missing: the start or end of the column). */
export function rankBetween(a: string | null | undefined, b: string | null | undefined): string {
  const lo = a ?? "";
  const hi = b ?? "";
  if (hi && lo >= hi) throw new Error(`rankBetween: ${lo} is not before ${hi}`);
  let out = "";
  for (let i = 0; ; i++) {
    const x = digit(lo, i, 0);
    const y = hi ? digit(hi, i, BASE) : BASE;
    if (x === y) {
      out += DIGITS[x];
      continue;
    }
    if (y - x > 1) return out + DIGITS[Math.floor((x + y) / 2)];
    // Adjacent digits: keep lo's digit and find room after it.
    out += DIGITS[x];
    const rest = lo.slice(i + 1);
    for (let j = 0; ; j++) {
      const d = digit(rest, j, 0);
      if (d < BASE - 1) return out + DIGITS[Math.ceil((d + BASE) / 2)];
      out += DIGITS[d];
    }
  }
}

/** Sorts cards the way a column shows them. */
export function byRank<T extends { rank: string; number: number }>(a: T, b: T): number {
  return a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.number - b.number;
}

/** A thread's linked card, for the T3 header and sidebar chip. */
export interface ThreadCard {
  itemId: string;
  ref: string;
  title: string;
  boardKey: string;
  status: string;
  category: StatusCategory;
  color: string;
  planState: PlanState;
  primary: boolean;
  watching?: boolean;
}


export const PLAN_LABEL: Record<PlanState, string | null> = {
  none: null,
  planning: "Planning…",
  ready: "Plan ready",
  revising: "Revising plan…",
  approved: null,
};
