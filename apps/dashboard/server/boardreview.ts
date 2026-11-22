import type { RuntimeSupervisor } from "./runtime/supervisor.js";
import { allow, defineRoutes } from "./http/policy.js";
/**
 * The review bot: audits the pull request of every board card that's In review.
 *
 * - An admin turns it on once for every board and repository (settings.json →
 *   reviewBot): the environment its threads run in, the model and effort, extra
 *   instructions and which boards it covers.
 * - A card in a review-category status with an open PR gets one review thread
 *   for that PR, in the reviewer environment. The repository is cloned there
 *   once (/home/dev/reviews/<repo>) and the thread works in a worktree at the
 *   PR's head. It pushes fixes to the PR branch (each commit carries a
 *   `T3-Review-Fix: <ref>` trailer) and comments on the card for each fix,
 *   which wakes the card's implementing thread through its card watch.
 * - New commits on the PR wake the bot again once pushes settle
 *   (`debounceSeconds`), unless they're all its own fixes. It stops after
 *   `maxRounds` audits.
 * - When the PR is merged or closed (or someone presses Stop) the thread is
 *   settled once its turn ends.
 *
 * The bot's thread is linked to the card as a non-primary thread link with
 * role 'reviewer': it may comment on the card, but card changes never wake it
 * (watches only wake primary threads) and it can't take the card over.
 */
import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import type { AuthEnv } from "./auth.js";
import {
  fetchGiteaCompare,
  fetchGiteaPull,
  fetchGiteaStatus,
  parseGiteaLink,
  postGiteaReview,
  type Fetcher,
  type GiteaCiStatus,
  type GiteaCommit,
  type GiteaPull,
  type GiteaReviewEvent,
  type ParsedGiteaLink,
} from "./boardgitea.js";
import { REVIEW_FIX_TRAILER, reviewFollowUpPrompt, reviewPrompt, type ReviewPromptInput } from "./boardprompts.js";
import type { BoardRoutes, BoardStore, ReviewRow } from "./boards.js";
import { threadGone } from "./boardwatch.js";
import { BRANCH_NAME, normalizeRemote, validateCloneUrl } from "./codemaps.js";
import type { Queryable } from "./db.js";
import { reviewBranch } from "./workers.js";
import type { GiteaServer } from "./gitea.js";
import { HttpError } from "./httperror.js";
import { modelOptions, parseVerdict, reviewSettingsFor } from "./reviewbot.js";
import { boardKeyOfRef, reviewBotFor, type BoardItemDetail, type ReviewBotSettings, type ReviewState, type ReviewVerdictKind } from "./shared/boards.js";
import type { ApiProject, ApiThreadPage } from "./shared/types.js";
import { threadIdle } from "./threadlogic.js";
import type { CreateThreadInput } from "./threads.js";

export const REVIEW_ROOT = "/home/dev/reviews";
export const REVIEW_TICK_MS = 30_000;
/** A thread that was just sent a turn may not show it running yet. */
export const TURN_GRACE_MS = 90_000;
/** Settling waits for the thread's turn to end at most this long. */
export const SETTLE_GIVE_UP_MS = 6 * 3600_000;
/** New reviews started per tick (each clones or fetches a repository first). */
const STARTS_PER_TICK = 3;

const ACTIVE: ReviewState[] = ["auditing", "idle", "ending"];

export interface ReviewDeps {
  db(): Queryable;
  store: BoardStore;
  load(): ReviewBotSettings;
  giteaServers(): GiteaServer[];
  fetcher?: Fetcher;
  /** Posts PR reviews (postPrReview); defaults to fetch. */
  poster?: Parameters<typeof postGiteaReview>[2];
  /** Runs a script as dev in an environment (git uses the tokens from Settings → Git). */
  shell(env: string, script: string, vars: Record<string, string>, timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /**
   * The environment for a new review: `choice` (the settings' env) itself, or
   * a worker from the pool (workers.ts). `key` keeps a repository on the same
   * worker when it can. Without it, `choice` is used as is.
   */
  resolveEnv?(choice: string, key: string): Promise<string>;
  threads: {
    projects(env: string): Promise<ApiProject[]>;
    createProject(env: string, input: { title: string; workspaceRoot: string }): Promise<ApiProject>;
    create(env: string, input: CreateThreadInput): Promise<{ threadId: string; url?: string }>;
    read(env: string, threadId: string, opts?: { limit?: number; runLimit?: number }): Promise<ApiThreadPage>;
    send(env: string, threadId: string, input: { message: string; mode?: "queue" | "auto"; clientRequestId?: string }): Promise<unknown>;
    interrupt(env: string, threadId: string, reason?: string): Promise<void>;
    settle(env: string, threadId: string): Promise<void>;
  };
  now?(): number;
  log?(msg: string): void;
}

/**
 * Makes or updates the reviewer clone and fetches the PR's head. Vars: T3M_DIR, T3M_URL,
 * T3M_PR (number), T3M_SHA (the head commit). The pull ref also covers fork PRs.
 */
export const REVIEW_PREPARE_SCRIPT = `set -eu
export GIT_TERMINAL_PROMPT=0
mkdir -p "${REVIEW_ROOT}"
if [ ! -d "$T3M_DIR/.git" ]; then
  rm -rf "$T3M_DIR"
  git clone --quiet --no-checkout -- "$T3M_URL" "$T3M_DIR"
fi
cd "$T3M_DIR"
git remote set-url origin "$T3M_URL"
git fetch --quiet --prune origin
git fetch --quiet origin "+refs/pull/$T3M_PR/head:refs/remotes/origin/pr/$T3M_PR" || true
git cat-file -e "$T3M_SHA^{commit}" 2>/dev/null || git fetch --quiet origin "$T3M_SHA"
git checkout --quiet --detach --force "$T3M_SHA"
echo ok`;

/** The reviewer clone's folder for a repository ("git.example.com/owner/name" → "git.example.com-owner-name"). */
export function reviewDir(remote: string): string {
  const id = remote.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 100) || "repo";
  return `${REVIEW_ROOT}/${id}`;
}

/** Whether a commit message carries the bot's trailer for this card. */
export function isBotCommit(message: string, ref: string): boolean {
  const re = new RegExp(`^${REVIEW_FIX_TRAILER}:\\s*${ref.replace(/[^A-Za-z0-9-]/g, "")}\\s*$`, "mi");
  return re.test(message);
}

export type FollowUp =
  /** Nothing new, or pushes are still coming in. */
  | { kind: "wait"; seen?: { sha: string; at: number } }
  /** Only the bot's own fixes: mark them audited. */
  | { kind: "mark"; sha: string }
  /** Audit the new commits (null: the history changed, audit everything). */
  | { kind: "audit"; sha: string; commits: GiteaCommit[] | null }
  /** The round limit is reached. */
  | { kind: "stop" };

/**
 * What to do about an idle review given the PR's head. `compare` is only called once the
 * head has held still for the debounce. Pure apart from `compare`.
 */
export async function decideFollowUp(
  row: Pick<ReviewRow, "audited_sha" | "seen_sha" | "seen_at" | "rounds">,
  headSha: string,
  ref: string,
  s: Pick<ReviewBotSettings, "debounceSeconds" | "maxRounds">,
  now: number,
  compare: (base: string, head: string) => Promise<GiteaCommit[]>,
): Promise<FollowUp> {
  if (headSha === row.audited_sha) return { kind: "wait" };
  if (headSha !== row.seen_sha || row.seen_at === null) return { kind: "wait", seen: { sha: headSha, at: now } };
  if (now - Number(row.seen_at) < s.debounceSeconds * 1000) return { kind: "wait" };
  let commits: GiteaCommit[] | null = null;
  if (row.audited_sha) {
    try {
      const list = await compare(row.audited_sha, headSha);
      // A continuation of what was audited has the audited commit as a parent; anything else is a rewrite.
      commits = list.length && list.some((c) => c.parents.includes(row.audited_sha!)) ? list : null;
    } catch {
      commits = null; // the audited commit is gone (force-push): audit it all
    }
  }
  if (commits?.every((c) => isBotCommit(c.message, ref))) return { kind: "mark", sha: headSha };
  if (row.rounds >= s.maxRounds) return { kind: "stop" };
  return { kind: "audit", sha: headSha, commits };
}

function errText(e: unknown): string {
  return ((e as Error)?.message ?? String(e)).slice(0, 500);
}

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "?");

export class ReviewRunner {
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kickTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ticks and manual actions run one at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  private ticking = false;
  private supervisor?: RuntimeSupervisor;
  private cancelLoop?: () => void;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(private readonly d: ReviewDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((m) => console.log(`[review-bot] ${m}`));
  }

  start(everyMs = REVIEW_TICK_MS, supervisor?: RuntimeSupervisor): void {
    if (this.timer || this.cancelLoop) return;
    this.supervisor = supervisor;
    this.stopped = false;
    if (supervisor) {
      this.cancelLoop = supervisor.loop({ name: "review-runner", everyMs, initialDelayMs: 5_000, run: () => this.tick() });
      return;
    }
    this.timer = setInterval(() => void this.tickSoon(0), everyMs);
    this.timer.unref?.();
    void this.tickSoon(5_000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelLoop?.();
    this.cancelLoop = undefined;
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.timer) clearInterval(this.timer);
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.timer = null;
    this.kickTimer = null;
    await this.chain;
  }

  /**
   * A card changed (BoardDeps.onItemChange): look for cards to start soon, so a card moved to
   * review starts at once. Only discovery: active reviews are followed by the regular tick.
   */
  kick(): void {
    if (this.stopped || (!this.timer && !this.cancelLoop) || this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      if (this.ticking) return;
      const work = this.exclusive(async () => {
        const s = this.d.load();
        if (s.enabled && s.env) await this.discover(s);
      });
      if (this.supervisor) void this.supervisor.run("review-discovery", () => work);
      else void work.catch((e) => this.log(`discovery failed: ${errText(e)}`));
    }, 2_000);
    this.kickTimer.unref?.();
  }

  private tickSoon(delay: number): void {
    const run = () => {
      if (this.ticking) return;
      void this.tick().catch((e) => this.log(`tick failed: ${errText(e)}`));
    };
    if (delay <= 0) return run();
    this.initialTimer = setTimeout(run, delay);
    this.initialTimer.unref?.();
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.catch(() => undefined).then(fn);
    this.chain = run;
    return run;
  }

  /** One pass: follows active reviews, then starts reviews for cards that need one. */
  tick(): Promise<void> {
    this.ticking = true;
    return this.exclusive(async () => {
      try {
        const s = this.d.load();
        const rows = await this.d.db().query<ReviewRow>("SELECT * FROM board_reviews WHERE state = ANY($1::text[]) ORDER BY updated_at", [ACTIVE]);
        for (const row of rows) {
          try {
            await this.step(row, s);
          } catch (e) {
            this.log(`review of ${row.pr_url} failed a step: ${errText(e)}`);
            await this.setError(row.id, errText(e));
          }
        }
        if (s.enabled && s.env) await this.discover(s);
      } finally {
        this.ticking = false;
      }
    });
  }

  // --- discovery and start -----------------------------------------------------------

  private async discover(s: ReviewBotSettings): Promise<void> {
    const due = await this.d.db().query<{ item_id: string; pr_url: string; board_key: string }>(
      `SELECT i.id AS item_id, l.url AS pr_url, b.key AS board_key
       FROM board_items i
       JOIN boards b ON b.id = i.board_id
       JOIN board_statuses st ON st.id = i.status_id
       JOIN board_item_links l ON l.item_id = i.id AND l.kind = 'pull_request' AND l.state = 'open' AND l.url IS NOT NULL
       LEFT JOIN board_reviews r ON r.item_id = i.id AND r.pr_url = l.url
       WHERE st.category = 'review' AND (r.id IS NULL OR r.state = 'closed')
       ORDER BY i.updated_at
       LIMIT 50`,
    );
    let started = 0;
    for (const c of due) {
      if (started >= STARTS_PER_TICK) break;
      if (!reviewBotFor(s, c.board_key)) continue;
      try {
        await this.startReview(c.item_id, c.pr_url, s);
      } catch (e) {
        this.log(`couldn't start a review of ${c.pr_url}: ${errText(e)}`);
      }
      started++;
    }
  }

  /**
   * Starts (or restarts) the review of one PR: reads it, prepares the clone, launches the thread
   * and links it to the card. A failure before the thread exists leaves a failed review that
   * says why (Run review tries again).
   */
  private async startReview(itemId: string, prUrl: string, s: ReviewBotSettings, opts: { manual?: boolean } = {}): Promise<void> {
    const item = await this.d.store.getItem(itemId);
    const parsed = parseGiteaLink(prUrl, this.d.giteaServers());
    if (!parsed || parsed.kind !== "pull_request") throw new HttpError(400, "The bot reviews Gitea pull requests, and this link isn't one");
    const [existing] = await this.d.db().query<ReviewRow>("SELECT * FROM board_reviews WHERE item_id = $1 AND pr_url = $2", [itemId, prUrl]);
    if (existing && ACTIVE.includes(existing.state)) return;
    // Read the PR before claiming anything: a lookup that fails is simply tried again on the next
    // tick, and a PR whose link is stale (closed or merged, not swept yet) never starts a review.
    const pr = await fetchGiteaPull(parsed, this.d.fetcher);
    if (pr.state !== "open") {
      if (opts.manual) throw new HttpError(409, `The pull request is ${pr.state}.`);
      return;
    }
    // The board's own instructions and model, if it has a profile.
    s = reviewSettingsFor(s, boardKeyOfRef(item.ref));
    const ci = await this.ciFor(parsed, pr.headSha, s);
    if (ci?.state === "pending") {
      if (opts.manual) throw new HttpError(409, "The pull request's CI is still running; the bot starts once it has finished.");
      return; // tried again on the next tick
    }
    const now = this.now();
    const id = existing?.id ?? randomUUID();
    const rounds = 1;
    // The worker pool picks one environment for the whole review; follow-ups use the row's env.
    const env = this.d.resolveEnv ? await this.d.resolveEnv(s.env, `${parsed.owner}/${parsed.repo}`) : s.env;
    // Claim the review first, so a second tick or click never starts a second thread.
    if (existing) {
      const claimed = await this.d.db().query(
        `UPDATE board_reviews SET state = 'auditing', env = $2, thread_id = NULL, thread_url = NULL, link_id = NULL, end_reason = NULL, audited_sha = NULL,
           seen_sha = NULL, seen_at = NULL, rounds = $3, turn_started_at = $4, ending_since = NULL, last_error = NULL, updated_at = $4
         WHERE id = $1 AND state = $5 RETURNING id`,
        [id, env, rounds, now, existing.state],
      );
      if (!claimed.length) return;
    } else {
      try {
        await this.d.db().query(
          `INSERT INTO board_reviews (id, item_id, pr_url, env, state, rounds, turn_started_at, created_at, updated_at) VALUES ($1,$2,$3,$4,'auditing',$5,$6,$6,$6)`,
          [id, itemId, prUrl, env, rounds, now],
        );
      } catch (e) {
        if ((e as { code?: string }).code === "23505") return; // started meanwhile
        throw e;
      }
    }
    let threadId: string | null = null;
    try {
      // Branch names end up in the git commands the bot runs: only plain ones.
      for (const b of [pr.headRef, pr.baseRef]) if (!BRANCH_NAME.test(b)) throw new Error(`The bot only reviews PRs whose branch names use letters, digits and . _ / - (got "${b.slice(0, 80)}")`);
      const checked = validateCloneUrl(pr.cloneUrl);
      if ("error" in checked) throw new Error(`Can't clone ${pr.cloneUrl}: ${checked.error}`);
      const dir = reviewDir(normalizeRemote(checked.url) ?? checked.remote);
      const prep = await this.d.shell(env, REVIEW_PREPARE_SCRIPT, { T3M_DIR: dir, T3M_URL: checked.url, T3M_PR: String(parsed.number), T3M_SHA: pr.headSha }, 15 * 60_000);
      if (prep.exitCode !== 0) throw new Error(`Couldn't fetch the pull request in ${env}: ${(prep.stderr || prep.stdout).trim().slice(-400)}`);
      const projectId = await this.projectFor(env, dir, `${parsed.owner}/${parsed.repo}`);
      const baseRef = pr.sameRepo && pr.headRef ? `origin/${pr.headRef}` : `origin/pr/${parsed.number}`;
      const input = { ...this.promptInput(item, s, pr, prUrl), ci };
      const branch = reviewBranch(item.ref, pr.headSha, this.now());
      await this.d.db().query("UPDATE board_reviews SET branch = $2 WHERE id = $1", [id, branch]);
      const thread = await this.d.threads.create(env, {
        projectId,
        title: `${s.name || "Review bot"}: ${item.ref} PR #${parsed.number}`.slice(0, 200),
        message: reviewPrompt(input),
        model: { provider: s.model.provider, model: s.model.model, options: modelOptions(s.model) },
        runtimeMode: "full-access",
        interactionMode: "default",
        worktree: { baseRef, branch, startFromOrigin: true },
        clientRequestId: `review-${id}-${now}`,
      });
      threadId = thread.threadId;
      const linkId = randomUUID();
      const bot = s.name.trim() || "Review bot";
      await this.d.store.withItem(itemId, { kind: "system" }, async (q) => {
        await q.query(
          `INSERT INTO board_item_links (id, item_id, kind, is_primary, watching, role, env, thread_id, url, title, state, mode, created_at, updated_at)
           VALUES ($1,$2,'thread',false,false,'reviewer',$3,$4,$5,$6,'running','default',$7,$7)`,
          [linkId, itemId, env, thread.threadId, thread.url ?? null, `${bot}: ${item.ref}`.slice(0, 500), this.now()],
        );
        await q.query(
          `UPDATE board_reviews SET thread_id = $2, thread_url = $3, link_id = $4, head_ref = $5, base_ref = $6, can_push = $7, audited_sha = $8, turn_started_at = $9, updated_at = $9 WHERE id = $1`,
          [id, thread.threadId, thread.url ?? null, linkId, pr.headRef, pr.baseRef, pr.sameRepo, pr.headSha, this.now()],
        );
        return {
          set: {},
          activity: [
            {
              kind: "comment",
              data: {
                body: `${bot} started auditing ${prUrl} at ${short(pr.headSha)}${opts.manual ? " (asked for on the card)" : ""}.${pr.sameRepo ? "" : " It comes from a fork, so the bot suggests fixes in comments instead of pushing them."}`,
              },
            },
          ],
        };
      });
      this.log(`${item.ref}: auditing ${prUrl} at ${short(pr.headSha)} in ${env}`);
    } catch (e) {
      const detail = errText(e);
      await this.d.db().query("UPDATE board_reviews SET state = 'failed', thread_id = COALESCE(thread_id, $3), last_error = $2, updated_at = $4 WHERE id = $1", [id, detail, threadId, this.now()]);
      await this.systemComment(itemId, `${s.name || "Review bot"} couldn't start auditing ${prUrl}: ${detail}`);
      throw e;
    }
  }

  private async projectFor(env: string, dir: string, title: string): Promise<string> {
    const projects = await this.d.threads.projects(env);
    const existing = projects.find((p) => p.workspaceRoot.replace(/\/+$/, "") === dir);
    return existing?.id ?? (await this.d.threads.createProject(env, { title: `Review: ${title}`, workspaceRoot: dir })).id;
  }

  private promptInput(item: BoardItemDetail, s: ReviewBotSettings, pr: Pick<GiteaPull, "title" | "headRef" | "baseRef" | "headSha" | "sameRepo">, prUrl: string): ReviewPromptInput {
    return {
      card: { ref: item.ref, title: item.title, body: item.body, repo: item.repo, links: item.links, planMd: item.plan.state === "approved" ? item.planMd : null },
      bot: { name: s.name.trim() || "Review bot", instructions: s.instructions },
      pr: { url: prUrl, title: pr.title, headRef: pr.headRef, baseRef: pr.baseRef, headSha: pr.headSha, canPush: pr.sameRepo },
    };
  }

  // --- following a review -------------------------------------------------------------

  private async step(row: ReviewRow, s: ReviewBotSettings): Promise<void> {
    if (!row.thread_id) {
      // Claimed but never launched (the dashboard restarted mid-start): give up on it after the grace.
      if (this.now() - Number(row.updated_at) > 15 * 60_000 + TURN_GRACE_MS) await this.finish(row, "failed", "The review thread was never started (the dashboard may have restarted). Use Run review to try again.");
      return;
    }
    if (row.state === "ending") return this.trySettle(row);
    // Someone removed the bot's thread from the card: stop.
    const [link] = await this.d.db().query("SELECT 1 FROM board_item_links WHERE kind = 'thread' AND env = $1 AND thread_id = $2", [row.env, row.thread_id]);
    if (!link) return this.beginEnd(row, "stopped", "Its thread was unlinked from the card, so it stopped.", { interrupt: true });
    const parsed = parseGiteaLink(row.pr_url, this.d.giteaServers());
    if (!parsed) return this.finish(row, "failed", "The pull request's server is no longer set up in Settings → Gitea CLI");
    let pr: GiteaPull;
    try {
      pr = await fetchGiteaPull(parsed, this.d.fetcher);
    } catch (e) {
      return this.setError(row.id, `Couldn't read the pull request: ${errText(e)}`);
    }
    if (pr.state === "merged") return this.beginEnd(row, "merged", "The PR was merged.");
    if (pr.state === "closed") return this.beginEnd(row, "closed", "The PR was closed.");

    let page: ApiThreadPage;
    try {
      page = await this.d.threads.read(row.env, row.thread_id, { limit: 1, runLimit: 1 });
    } catch (e) {
      if (threadGone(e)) return this.finish(row, "failed", "The review thread was deleted or archived.");
      return; // the environment may be restarting
    }
    const t = page.thread;
    if (t.settled || t.archived) return this.finish(row, "stopped", "Someone settled the review thread, so it stopped.");
    const now = this.now();
    const started = Number(row.turn_started_at ?? 0);
    if (!threadIdle(t)) {
      if (row.state === "auditing" && now - started > s.turnTimeoutMinutes * 60_000) {
        await this.d.threads.interrupt(row.env, row.thread_id, "The review bot's turn ran past its time limit").catch(() => undefined);
        await this.finish(row, "failed", `The audit ran past ${s.turnTimeoutMinutes} minutes, so it was interrupted. The thread stays open for a look; Run review starts a new one.`);
      }
      return;
    }
    if (row.state === "auditing") {
      // Just sent: the turn may not have shown up yet.
      if (now - started < TURN_GRACE_MS) return;
      await this.update(row.id, "auditing", { state: "idle" });
      row = { ...row, state: "idle" };
      // The turn is over: what did it conclude?
      if (await this.takeVerdict(row, s, parsed, pr.headSha, started)) return;
    }
    if (!s.enabled) return;
    s = reviewSettingsFor(s, boardKeyOfRef(await this.refOf(row.item_id)));
    const decision = await decideFollowUp(row, pr.headSha, await this.refOf(row.item_id), s, now, (base, head) => fetchGiteaCompare(parsed, base, head, this.d.fetcher));
    if (decision.kind === "wait") {
      if (decision.seen) await this.update(row.id, row.state, { seen_sha: decision.seen.sha, seen_at: decision.seen.at });
      return;
    }
    if (decision.kind === "mark") {
      await this.update(row.id, row.state, { audited_sha: decision.sha, seen_sha: null, seen_at: null, last_error: null });
      return;
    }
    if (decision.kind === "stop") {
      return this.beginEnd(row, "stopped", `New commits landed, but the bot already audited this PR ${row.rounds} times (the limit in its settings), so it stopped. Run review audits it again.`);
    }
    const ci = await this.ciFor(parsed, pr.headSha, s);
    if (ci?.state === "pending") return; // audited once CI has finished
    await this.sendFollowUp(row, s, pr, { commits: decision.commits, ci });
  }

  /** The PR head's CI result, when the bot waits for CI (undefined otherwise, or when it can't be read). */
  private async ciFor(link: ParsedGiteaLink, sha: string, s: ReviewBotSettings): Promise<GiteaCiStatus | undefined> {
    if (!s.waitForCi) return undefined;
    try {
      return await fetchGiteaStatus(link, sha, this.d.fetcher);
    } catch (e) {
      this.log(`couldn't read CI of ${sha.slice(0, 12)}: ${errText(e)}`);
      return undefined;
    }
  }

  /**
   * Reads the verdict line of the bot's last summary comment since the turn
   * started, records it, posts it on the PR (postPrReview), and stops the
   * review when it needs a person. Returns whether the review stopped.
   */
  private async takeVerdict(row: ReviewRow, s: ReviewBotSettings, link: ParsedGiteaLink, headSha: string, since: number): Promise<boolean> {
    const comments = await this.d.db().query<{ data: unknown; at: number }>(
      `SELECT data, at FROM board_activity WHERE item_id = $1 AND kind = 'comment' AND actor_kind = 'agent' AND actor_env = $2 AND actor_thread_id = $3 AND at >= $4
       ORDER BY seq DESC LIMIT 10`,
      [row.item_id, row.env, row.thread_id, since],
    );
    let verdict: { kind: ReviewVerdictKind; summary: string } | null = null;
    for (const c of comments) {
      const d = (typeof c.data === "string" ? JSON.parse(c.data) : c.data) as { body?: unknown };
      verdict = typeof d?.body === "string" ? parseVerdict(d.body) : null;
      if (verdict) break;
    }
    if (!verdict) return false;
    const rejections = verdict.kind === "changes-requested" ? row.rejections + 1 : verdict.kind === "needs-human" ? row.rejections : 0;
    await this.update(row.id, row.state, { verdict: verdict.kind, verdict_summary: verdict.summary, verdict_at: this.now(), verdict_sha: headSha, rejections });
    if (s.postPrReview && link.kind === "pull_request") {
      const event: GiteaReviewEvent = verdict.kind === "changes-requested" ? "REQUEST_CHANGES" : verdict.kind === "needs-human" ? "COMMENT" : "APPROVED";
      const bot = s.name.trim() || "Review bot";
      await postGiteaReview(link, { event, body: `**${bot}: ${verdict.kind}**\n\n${verdict.summary}`.slice(0, 60_000), commitId: headSha }, this.d.poster).catch((e) =>
        this.setError(row.id, `Couldn't post the review on the PR: ${errText(e)}`),
      );
    }
    if (verdict.kind === "needs-human") {
      await this.beginEnd(row, "stopped", "The bot asked for a person to decide (see its last comment), so it stopped following the PR. Run review starts it again.");
      return true;
    }
    if (s.stopAfterRejections > 0 && rejections >= s.stopAfterRejections) {
      await this.update(row.id, row.state, { verdict: "needs-human" });
      await this.beginEnd(
        row,
        "stopped",
        `${rejections} audits in a row asked for changes, so the bot stopped to keep the implementing thread and itself from going back and forth. A person should look at its last comments; Run review starts it again.`,
      );
      return true;
    }
    return false;
  }

  private async sendFollowUp(row: ReviewRow, s: ReviewBotSettings, pr: GiteaPull, opts: { commits: GiteaCommit[] | null; manual?: boolean; ci?: GiteaCiStatus }): Promise<void> {
    const item = await this.d.store.getItem(row.item_id);
    const message = reviewFollowUpPrompt({ ...this.promptInput(item, s, pr, row.pr_url), ci: opts.ci, fromSha: row.audited_sha, commits: opts.commits, manual: opts.manual });
    await this.d.threads.send(row.env, row.thread_id!, { message, mode: "queue", clientRequestId: `review-${row.id}-${pr.headSha.slice(0, 12)}-${row.rounds + 1}` });
    const now = this.now();
    await this.update(row.id, row.state, { state: "auditing", audited_sha: pr.headSha, seen_sha: null, seen_at: null, rounds: row.rounds + 1, turn_started_at: now, last_error: null });
    await this.setLinkState(row, "running");
    this.log(`${item.ref}: follow-up audit ${row.rounds + 1} of ${row.pr_url} at ${short(pr.headSha)}`);
  }

  /** The PR ended or someone stopped the bot: settle once its turn is over. */
  private async beginEnd(row: ReviewRow, reason: "merged" | "closed" | "stopped", why: string, opts: { interrupt?: boolean } = {}): Promise<void> {
    const ok = await this.update(row.id, row.state, { state: "ending", end_reason: reason, ending_since: this.now(), last_error: null });
    if (!ok) return;
    if (opts.interrupt && row.thread_id) await this.d.threads.interrupt(row.env, row.thread_id, why).catch(() => undefined);
    await this.trySettle({ ...row, state: "ending", end_reason: reason, ending_since: this.now() }, why);
  }

  private async trySettle(row: ReviewRow, why?: string): Promise<void> {
    const reason = (row.end_reason ?? "stopped") as "merged" | "closed" | "stopped";
    const done: ReviewState = reason === "merged" ? "settled" : reason === "closed" ? "closed" : "stopped";
    const bot = this.d.load().name.trim() || "Review bot";
    const text = why ?? (reason === "merged" ? "The PR was merged." : reason === "closed" ? "The PR was closed." : "It was stopped.");
    const message = `${text} ${bot} settled its review thread.`;
    if (!row.thread_id) return this.finish(row, done, message);
    try {
      const t = (await this.d.threads.read(row.env, row.thread_id, { limit: 1, runLimit: 1 })).thread;
      const giveUp = this.now() - Number(row.ending_since ?? row.updated_at) > SETTLE_GIVE_UP_MS;
      if (!t.settled && !t.archived) {
        if (!threadIdle(t) && !giveUp) return; // its turn is still running: next tick
        await this.d.threads.settle(row.env, row.thread_id);
      }
    } catch (e) {
      if (!threadGone(e)) {
        await this.setError(row.id, `Couldn't settle the review thread yet: ${errText(e)}`);
        return;
      }
    }
    await this.finish(row, done, message, { settled: true });
  }

  /** Ends a review in a final state, with a comment on the card. */
  private async finish(row: ReviewRow, state: ReviewState, message: string, opts: { settled?: boolean } = {}): Promise<void> {
    const ok = await this.update(row.id, row.state, { state, ending_since: null, ...(state === "failed" ? { last_error: message } : { last_error: null }) });
    if (!ok) return;
    if (opts.settled) await this.setLinkState(row, "settled");
    await this.systemComment(row.item_id, state === "failed" ? `${this.d.load().name.trim() || "Review bot"} stopped: ${message}` : message);
    this.log(`${row.pr_url}: ${state} (${message})`);
  }

  // --- manual controls ----------------------------------------------------------------

  /**
   * Run review on a card: starts a review of its open PR, or asks a running one for a full
   * re-audit. Works on any board and column (someone asked), but needs the bot to be on.
   */
  run(itemId: string): Promise<void> {
    return this.exclusive(async () => {
      const s = this.d.load();
      if (!s.enabled || !s.env) throw new HttpError(409, "The review bot is off. An admin turns it on from the Boards page (Review bot).");
      const item = await this.d.store.getItem(itemId);
      const prs = item.links.filter((l) => l.kind === "pull_request" && l.state === "open" && l.url);
      if (!prs.length) throw new HttpError(409, `${item.ref} has no open pull request to review.`);
      for (const link of prs) {
        const [row] = await this.d.db().query<ReviewRow>("SELECT * FROM board_reviews WHERE item_id = $1 AND pr_url = $2", [itemId, link.url]);
        if (!row || !ACTIVE.includes(row.state)) {
          await this.startReview(itemId, link.url!, s, { manual: true });
          continue;
        }
        if (row.state === "ending") throw new HttpError(409, "The review is ending (its PR closed or it was stopped). Try again once it has settled.");
        const parsed = parseGiteaLink(row.pr_url, this.d.giteaServers());
        if (!parsed) throw new HttpError(409, "The pull request's server isn't set up in Settings → Gitea CLI");
        const pr = await fetchGiteaPull(parsed, this.d.fetcher);
        await this.sendFollowUp(row, s, pr, { commits: null, manual: true });
      }
    });
  }

  /** Stop on a card: interrupts the bot's turn and settles its thread. It won't start again by itself. */
  async stopReview(itemId: string): Promise<void> {
    const rows = await this.d.db().query<ReviewRow>("SELECT * FROM board_reviews WHERE item_id = $1 AND state = ANY($2::text[])", [itemId, ACTIVE]);
    if (!rows.length) throw new HttpError(409, "The review bot isn't working on this card.");
    for (const row of rows) {
      if (row.thread_id) await this.d.threads.interrupt(row.env, row.thread_id, "Stopped from the board card").catch(() => undefined);
      const ok = await this.update(row.id, row.state, { state: "ending", end_reason: "stopped", ending_since: this.now() });
      if (!ok) continue;
      // Interrupted, so it's idle (or about to be): settle now rather than waiting for a tick.
      await this.trySettle({ ...row, state: "ending", end_reason: "stopped", ending_since: this.now() }, "Someone stopped the review from the card.");
    }
  }

  // --- helpers ------------------------------------------------------------------------

  /** Updates a review if it's still in `from` (a manual action may have moved it). */
  private async update(id: string, from: ReviewState, set: Partial<Record<keyof ReviewRow, unknown>>): Promise<boolean> {
    const cols = Object.keys(set);
    const rows = await this.d.db().query(
      `UPDATE board_reviews SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = $${cols.length + 3} WHERE id = $1 AND state = $2 RETURNING id`,
      [id, from, ...cols.map((c) => set[c as keyof ReviewRow]), this.now()],
    );
    return rows.length > 0;
  }

  private async setError(id: string, detail: string): Promise<void> {
    await this.d.db().query("UPDATE board_reviews SET last_error = $2 WHERE id = $1", [id, detail.slice(0, 500)]);
  }

  private async refOf(itemId: string): Promise<string> {
    const [r] = await this.d.db().query<{ key: string; number: number }>("SELECT b.key, i.number FROM board_items i JOIN boards b ON b.id = i.board_id WHERE i.id = $1", [itemId]);
    return r ? `${r.key}-${r.number}` : "";
  }

  private async setLinkState(row: ReviewRow, state: "running" | "settled"): Promise<void> {
    if (!row.link_id) return;
    try {
      await this.d.store.withItem(row.item_id, { kind: "system" }, async (q) => {
        await q.query("UPDATE board_item_links SET state = $2, updated_at = $3 WHERE id = $1", [row.link_id, state, this.now()]);
        return null;
      });
    } catch (e) {
      this.log(`couldn't update the review link of ${row.pr_url}: ${errText(e)}`);
    }
  }

  private async systemComment(itemId: string, body: string): Promise<void> {
    try {
      await this.d.store.withItem(itemId, { kind: "system" }, async () => ({ set: {}, activity: [{ kind: "comment", data: { body: body.slice(0, 16_000) } }] }));
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) this.log(`couldn't comment on card ${itemId}: ${errText(e)}`);
    }
  }
}

/** Run review / Stop on a card (mounted into /api/boards; everyone may use them, like other card actions). */
export function reviewRoutes(runner: () => ReviewRunner | null): BoardRoutes {
  return (api: Hono<AuthEnv>, store: BoardStore) => {
    const get = () => {
      const r = runner();
      if (!r) throw new HttpError(409, "The review bot isn't available");
      return r;
    };
    defineRoutes(api).post("/items/:id/review", allow("user"), async (c) => {
      await get().run(c.req.param("id"));
      return c.json(await store.getItem(c.req.param("id")));
    });
    defineRoutes(api).post("/items/:id/review/stop", allow("user"), async (c) => {
      await get().stopReview(c.req.param("id"));
      return c.json(await store.getItem(c.req.param("id")));
    });
  };
}

