/**
 * Worker environments: environments that belong to no one and exist for the
 * dashboard's own automation (the review bot, code maps), so it stops running
 * in someone's personal environment.
 *
 * - A worker is an ordinary environment with `role: "worker"` and no owner.
 *   Its own proxy key means its model use shows up as that worker in Usage
 *   and is never charged to a person's limits.
 * - The review bot and code maps can name one environment, or the worker pool
 *   (WORKER_POOL). For the pool, each review or mapping run goes to the
 *   running worker with the least work in flight; ties go to the same worker
 *   for the same repository, so its clone and T3 project are reused.
 * - A cleanup pass (hourly) removes what the bots leave behind in the
 *   environments they use: review worktrees and branches of reviews that are
 *   over, review clones unused for two weeks, and code map clones of
 *   repositories no longer tracked.
 */
import { createHash } from "node:crypto";
import { WORKER_POOL } from "./shared/workers.js";

export { WORKER_POOL, WORKER_POOL_LABEL } from "./shared/workers.js";
export const GC_EVERY_MS = 60 * 60_000;
/** A review worktree untouched this long, of a review that's over, is removed. */
export const REVIEW_WORKTREE_GRACE_MIN = 60;
/** A review clone with no worktrees left and no fetch for this many days is removed. */
export const STALE_CLONE_DAYS = 14;

export interface WorkerInfo {
  name: string;
  running: boolean;
}

export function isPool(choice: string): boolean {
  return choice === WORKER_POOL;
}

function stableRank(key: string, name: string): string {
  return createHash("sha256").update(`${key}\n${name}`).digest("hex");
}

/**
 * The worker for one job: running workers only, least load first, then a
 * stable choice per key (rendezvous hashing, so adding a worker moves few repos).
 */
export function pickWorker(workers: WorkerInfo[], load: Map<string, number>, key: string): string | undefined {
  const up = workers.filter((w) => w.running);
  if (!up.length) return undefined;
  return up
    .map((w) => ({ name: w.name, load: load.get(w.name) ?? 0, rank: stableRank(key, w.name) }))
    .sort((a, b) => a.load - b.load || (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))[0]!.name;
}

export class NoWorkerError extends Error {
  constructor(what: string) {
    super(`No worker environment is running for ${what}. Start one, or create one with "Worker" ticked on the Environments page.`);
  }
}

/** One environment for a job: the configured one, or a worker from the pool. */
export async function resolveEnv(
  choice: string,
  key: string,
  what: string,
  deps: { workers(): Promise<WorkerInfo[]>; load(): Promise<Map<string, number>> },
): Promise<string> {
  if (!isPool(choice)) return choice;
  const picked = pickWorker(await deps.workers(), await deps.load(), key);
  if (!picked) throw new NoWorkerError(what);
  return picked;
}

/**
 * Cleanup run as dev in an environment the bots use. Env vars:
 * T3M_REVIEW_ROOT, T3M_ACTIVE (review branches still in use, one per line),
 * T3M_CODEMAP_ROOT and T3M_TRACKED (code map repo ids still tracked, one per
 * line; empty T3M_CODEMAP_ROOT skips code maps). Prints one line per removal.
 */
export const GC_SCRIPT = `set -u
export GIT_TERMINAL_PROMPT=0
active="\${T3M_ACTIVE:-}"
in_list() { printf '%s\\n' "$2" | grep -Fxq -- "$1"; }
if [ -d "$T3M_REVIEW_ROOT" ]; then
  for clone in "$T3M_REVIEW_ROOT"/*/; do
    [ -d "$clone/.git" ] || continue
    clone="\${clone%/}"
    path=""
    git -C "$clone" worktree list --porcelain 2>/dev/null | while IFS= read -r line; do
      case "$line" in
        "worktree "*) path="\${line#worktree }" ;;
        "branch refs/heads/review/"*)
          branch="\${line#branch refs/heads/}"
          if [ "$path" != "$clone" ] && ! in_list "$branch" "$active" && [ -z "$(find "$path" -maxdepth 0 -mmin -${REVIEW_WORKTREE_GRACE_MIN} 2>/dev/null)" ]; then
            git -C "$clone" worktree remove --force "$path" >/dev/null 2>&1 && echo "removed worktree $path"
            git -C "$clone" branch -D "$branch" >/dev/null 2>&1 && echo "removed branch $branch"
          fi ;;
      esac
    done
    git -C "$clone" worktree prune >/dev/null 2>&1
    left=$(git -C "$clone" worktree list --porcelain 2>/dev/null | grep -c '^worktree ' || true)
    if [ "\${left:-1}" -le 1 ] && [ -z "$(find "$clone/.git" -maxdepth 1 -name FETCH_HEAD -mtime -${STALE_CLONE_DAYS} 2>/dev/null)" ] && [ -z "$(find "$clone/.git" -maxdepth 0 -mtime -${STALE_CLONE_DAYS} 2>/dev/null)" ]; then
      rm -rf -- "$clone" && echo "removed clone $clone"
    fi
  done
fi
if [ -n "\${T3M_CODEMAP_ROOT:-}" ] && [ -d "$T3M_CODEMAP_ROOT" ]; then
  for dir in "$T3M_CODEMAP_ROOT"/*/; do
    [ -d "$dir" ] || continue
    dir="\${dir%/}"
    id="\${dir##*/}"
    if ! in_list "$id" "\${T3M_TRACKED:-}"; then rm -rf -- "$dir" && echo "removed code map clone $dir"; fi
  done
fi
true`;

/** The review branch a review thread works on (stored with the review so cleanup knows it's in use). */
export function reviewBranch(ref: string, sha: string, now: number): string {
  return `review/${ref.toLowerCase()}-${sha.slice(0, 7)}-${now.toString(36)}`;
}
