import type { RuntimeSupervisor } from "./runtime/supervisor.js";
/**
 * Code maps: one shared map per tracked repository, kept current by the
 * dashboard and served to every agent by the MCP hub's codemap module.
 *
 * The dashboard is the orchestrator:
 *   1. It polls each repo's default branch (`git ls-remote` as dev in the
 *      mapper environment, so the git tokens from Settings → Git apply), and a
 *      Gitea webhook can ask for a poll right away.
 *   2. A new head waits `debounceSeconds` (bursts of pushes become one run).
 *   3. It checks the commit out in a dedicated clone in the mapper
 *      environment (/home/dev/codemaps/<id>), registers that folder as a T3
 *      project, asks the hub for a run token, and starts a thread there with
 *      the mapping prompt (fast model by default).
 *   4. It watches the hub's run status and the thread: a publish is success;
 *      a thread that stops without publishing, or a timeout, is a failure.
 *      At most one run per repo; pushes during a run are mapped by one
 *      follow-up run aimed at the newest head.
 *
 * The map itself never passes through the dashboard: the agent edits the
 * hub's copy with codemap_edit and publishes it.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ApiProject, ApiThreadPage, PublicCodemaps } from "./shared/types.js";
import type { CreateThreadInput } from "./threads.js";
import { TERMINAL_THREAD_STATUSES as TERMINAL_STATUSES } from "./threadlogic.js";

export const MAX_CODEMAP_REPOS = 50;
export const CODEMAP_ROOT = "/home/dev/codemaps";
/** Failed runs for one head before the dashboard waits for a newer head. */
export const MAX_FAILURES = 3;
const RUN_HISTORY = 20;
/** A thread that's idle this soon after launch may not have started its run yet. */
const START_GRACE_MS = 90_000;
/** How often running maps are checked. */
export const TICK_MS = 30_000;
/** A published run's thread that's still busy (or unreachable) this long is left as it is. */
export const SETTLE_GIVE_UP_MS = 6 * 3600_000;

export interface CodemapModel {
  /** T3 provider instance, e.g. "claudeAgent" or "codex". */
  provider: string;
  model: string;
  fastMode: boolean;
}

export interface CodemapRunRecord {
  runId: string;
  threadId?: string;
  threadUrl?: string;
  env: string;
  targetSha: string;
  baseSha?: string;
  rebuild: boolean;
  startedAt: number;
}

export interface CodemapRunLog {
  targetSha: string;
  env: string;
  threadId?: string;
  threadUrl?: string;
  result: "published" | "failed" | "cancelled";
  detail?: string;
  rebuild?: boolean;
  at: number;
}

export interface CodemapRepoSetting {
  /** Lowercase id, also the hub's folder name. */
  id: string;
  title: string;
  /** HTTPS clone URL. */
  cloneUrl: string;
  /** Normalized "host/owner/name" (see normalizeRemote). */
  remote: string;
  /** Branch to map; empty: the remote's HEAD. */
  defaultBranch?: string;
  /** The branch the last poll resolved (the remote's HEAD when defaultBranch is empty). */
  branch?: string;
  /** T3 project for the clone, in projectEnv. */
  projectId?: string;
  projectEnv?: string;
  headSha?: string;
  headSeenAt?: number;
  /** When the current unmapped head was first seen (debounce). */
  pendingSince?: number;
  /** The commit the published map describes. */
  mappedSha?: string;
  run?: CodemapRunRecord;
  /** The admin asked for a rebuild from scratch; the next run rewrites the map. */
  rebuildRequested?: boolean;
  /** Skip the debounce once (Map now). */
  forceNext?: boolean;
  /** The last check of the paths the published map cites against its commit. */
  pathCheck?: { commit: string; checkedAt: number; total: number; missing: string[] };
  /** Cited paths that don't exist, for the next run to fix (a fix-up run is started once per commit). */
  fixPaths?: { commit: string; paths: string[] };
  /** The commit a fix-up run was already started for, so a map that can't be fixed doesn't loop. */
  fixedPathsFor?: string;
  failures: number;
  /** The head the failures are counted for. */
  failedSha?: string;
  lastError?: string;
  lastErrorAt?: number;
  runs: CodemapRunLog[];
  /** Threads of published runs, settled once their last turn ends. */
  toSettle?: CodemapThreadToSettle[];
  addedAt: number;
}

export interface CodemapThreadToSettle {
  env: string;
  threadId: string;
  /** When the run published. */
  since: number;
}

export interface CodemapSettings {
  enabled: boolean;
  /** The environment mapping runs happen in. */
  mapperEnv: string;
  model: CodemapModel;
  pollMinutes: number;
  debounceSeconds: number;
  runTimeoutMinutes: number;
  /** HMAC secret for the Gitea webhook (shown to admins to paste into Gitea). */
  webhookSecret: string;
  repos: CodemapRepoSetting[];
  /** Why the last poll couldn't run (e.g. the mapper environment is stopped). */
  pollError?: string;
  lastPollAt?: number;
  updatedAt?: number;
}

export const DEFAULT_CODEMAP_MODEL: CodemapModel = { provider: "claudeAgent", model: "claude-opus-5-5", fastMode: true };

export const DEFAULT_CODEMAPS: CodemapSettings = {
  enabled: false,
  mapperEnv: "",
  model: DEFAULT_CODEMAP_MODEL,
  pollMinutes: 5,
  debounceSeconds: 120,
  runTimeoutMinutes: 45,
  webhookSecret: "",
  repos: [],
};

export const CODEMAP_LIMITS = {
  pollMinutes: [1, 120],
  debounceSeconds: [0, 3600],
  runTimeoutMinutes: [5, 180],
} as const;

export function newWebhookSecret(): string {
  return randomBytes(24).toString("hex");
}

/** Fills in defaults for settings saved by an older dashboard. */
export function loadCodemaps(stored: Partial<CodemapSettings> | undefined): CodemapSettings {
  return {
    ...DEFAULT_CODEMAPS,
    ...stored,
    model: { ...DEFAULT_CODEMAP_MODEL, ...stored?.model },
    repos: (stored?.repos ?? []).map((r) => ({ ...r, failures: r.failures ?? 0, runs: r.runs ?? [] })),
  };
}

// ------------------------------------------------------------ remotes --

/**
 * "host/owner/name" for a clone URL or scp-style remote: lowercase, without
 * scheme, user, port or ".git". Same rules as the hub's codemap/remote.ts.
 */
export function normalizeRemote(input: string): string | undefined {
  const s = input.trim();
  if (!s) return undefined;
  let host: string;
  let rawPath: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return undefined;
    }
    if (!u.hostname) return undefined;
    host = u.hostname.toLowerCase();
    rawPath = decodeURIComponent(u.pathname);
  } else {
    const m = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(s);
    if (!m?.[1] || !m[2] || !m[1].includes(".")) return undefined;
    host = m[1].toLowerCase();
    rawPath = m[2];
  }
  const segs = (rawPath.split(/[?#]/)[0] ?? "")
    .split("/")
    .filter((x) => x && x !== ".")
    .map((x) => x.toLowerCase());
  if (segs.some((x) => x === ".." || !/^[a-z0-9._~-]+$/.test(x))) return undefined;
  const last = segs.length - 1;
  if (last >= 0) segs[last] = (segs[last] as string).replace(/\.git$/, "");
  if (segs[last] === "") segs.pop();
  return segs.length >= 2 ? `${host}/${segs.join("/")}` : undefined;
}

/** Checks a clone URL: HTTP(S), no credentials in it, a real repo path. */
export function validateCloneUrl(input: string): { url: string; remote: string } | { error: string } {
  const s = input.trim();
  if (!/^https?:\/\//i.test(s)) return { error: "Use the repository's HTTPS clone URL, like https://git.example.com/owner/repo.git. Fetching uses the tokens from Settings → Git." };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: "That clone URL isn't a valid URL" };
  }
  if (u.username || u.password) return { error: "Leave credentials out of the URL; the tokens from Settings → Git are used" };
  if (u.search || u.hash) return { error: "Leave the ?query and #fragment out of the clone URL" };
  const remote = normalizeRemote(s);
  if (!remote) return { error: "That URL doesn't name a repository (expected https://host/owner/repo)" };
  return { url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`, remote };
}

/** A repo id from its remote: "owner-name", lowercase, unique among `taken`. */
export function repoIdFor(remote: string, taken: Set<string>): string {
  const segs = remote.split("/").slice(1);
  const base =
    segs
      .slice(-2)
      .join("-")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 56) || "repo";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

export const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]{1,200}(?<![./])$/;

// ------------------------------------------------------------- webhook --

/** Checks Gitea's X-Gitea-Signature (hex HMAC-SHA256 of the raw body); X-Hub-Signature-256 works too. */
export function verifyWebhookSignature(secret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  const given = header.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-f]{64}$/i.test(given)) return false;
  const want = createHmac("sha256", secret).update(rawBody).digest();
  const got = Buffer.from(given, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

// --------------------------------------------------------------- shell --

/**
 * Prints the remote's head as "head <sha> <branch>". Vars: T3M_URL, T3M_BRANCH
 * (empty: the remote's HEAD).
 */
export const LS_REMOTE_SCRIPT = `set -eu
export GIT_TERMINAL_PROMPT=0
if [ -n "$T3M_BRANCH" ]; then
  out=$(git ls-remote -- "$T3M_URL" "refs/heads/$T3M_BRANCH")
  sha=$(printf '%s\\n' "$out" | awk -v r="refs/heads/$T3M_BRANCH" '$2 == r { print $1; exit }')
  branch=$T3M_BRANCH
else
  out=$(git ls-remote --symref -- "$T3M_URL" HEAD)
  branch=$(printf '%s\\n' "$out" | awk '$1 == "ref:" && $3 == "HEAD" { sub("^refs/heads/", "", $2); print $2; exit }')
  sha=$(printf '%s\\n' "$out" | awk '$2 == "HEAD" && $1 != "ref:" { print $1; exit }')
fi
[ -n "$sha" ] || { echo "nohead"; exit 0; }
echo "head $sha $branch"`;

export function parseLsRemote(stdout: string): { sha: string; branch: string } | undefined {
  const m = /^head ([0-9a-f]{40,64}) ?(\S*)$/m.exec(stdout);
  return m?.[1] ? { sha: m[1], branch: m[2] ?? "" } : undefined;
}

/**
 * Makes the dedicated clone and checks out the target commit. Vars: T3M_DIR,
 * T3M_URL, T3M_SHA, T3M_BASE (may be empty). Prints "base ok" when the base
 * commit is there to diff against.
 */
export const PREPARE_SCRIPT = `set -eu
export GIT_TERMINAL_PROMPT=0
mkdir -p "${CODEMAP_ROOT}"
if [ ! -d "$T3M_DIR/.git" ]; then
  rm -rf "$T3M_DIR"
  git clone --quiet --no-checkout -- "$T3M_URL" "$T3M_DIR"
fi
cd "$T3M_DIR"
git remote set-url origin "$T3M_URL"
git fetch --quiet --prune origin
git cat-file -e "$T3M_SHA^{commit}" 2>/dev/null || git fetch --quiet origin "$T3M_SHA"
git checkout --quiet --detach --force "$T3M_SHA"
git clean -fdqx
if [ -n "$T3M_BASE" ] && git cat-file -e "$T3M_BASE^{commit}" 2>/dev/null; then echo "base ok"; else echo "base missing"; fi`;

/** Every file and folder at a commit, one per line (for the cited path check). */
export const TREE_SCRIPT = `set -eu
cd "$T3M_DIR"
git cat-file -e "$T3M_SHA^{commit}" 2>/dev/null || git fetch --quiet origin "$T3M_SHA"
git ls-tree -r -t --name-only "$T3M_SHA"`;

export const MAX_REPORTED_PATHS = 50;

/**
 * Cited paths that aren't in the tree. A path counts as present when it's a
 * file or folder at the root or below a folder (maps often cite paths
 * relative to the component they describe).
 */
export function missingPaths(cited: string[], tree: string[]): string[] {
  // Every run of path segments: "a/b/c.ts" gives a, a/b, a/b/c.ts, b, b/c.ts, c.ts.
  const known = new Set<string>();
  for (const entry of tree) {
    const segs = entry.trim().split("/").filter(Boolean);
    for (let i = 0; i < segs.length; i++) for (let j = i + 1; j <= segs.length; j++) known.add(segs.slice(i, j).join("/"));
  }
  return cited.filter((p) => !known.has(p.replace(/\/+$/, "")));
}

export function repoDir(id: string): string {
  return `${CODEMAP_ROOT}/${id}`;
}

// -------------------------------------------------------------- prompt --

export const MAP_FORMAT = `Map format (markdown). Use these "## " headings exactly, in this order:

# <repo title>
## Purpose
What the repository is and does, in 3–6 lines.
## Layout
The top-level tree, one line per important directory or file.
## Components
One "### <name>" per area: its paths, responsibility, key files ("path: what it does"), entry points, and how it talks to other components.
## Data and state
Databases, schemas, migrations, files, caches: where state lives and who owns it.
## Interfaces
HTTP APIs, MCP tools, CLIs, environment variables, ports, external services.
## Build, test, run
Exact commands, toolchain versions, CI, deployment.
## Conventions and gotchas
Patterns to follow, invariants, things that bite.
## Where to start for common tasks
"To add/change X: start in A, then B."

Content rules:
- Write what an agent needs to plan a change without exploring the repo again. Prefer paths and real names (files, functions, types) to prose.
- No commit hashes, dates, line numbers, file counts or anything else that churns. The hub records the commit.
- Keep it compact: aim for under 60 KB (the hard limit is 256 KB).
- A big repository (a monorepo with many packages) gets parts: keep this main map an overview (every "## " section, each package listed in Layout with the part that covers it), and write each large package's detail as its own part with codemap_write and \`part: "<package>"\` (lowercase, e.g. "apps-dashboard"). Each part is also limited to 256 KB.
- Write repository paths in backticks, from the repository root (e.g. \`apps/dashboard/server/index.ts\`). T3 Manager checks every cited path against the commit after you publish.
- Keep wording and order stable: later runs edit the map in place.`;

export interface PromptInput {
  title: string;
  cloneUrl: string;
  branch: string;
  dir: string;
  token: string;
  targetSha: string;
  /** Set for an incremental run: the commit the published map describes. */
  baseSha?: string;
  rebuild: boolean;
  /** Paths the published map cites that don't exist at baseSha. */
  fixPaths?: string[];
}

export function codemapPrompt(p: PromptInput): string {
  const head = `You are T3 Manager's code map updater for ${p.title} (${p.cloneUrl}).
Other agents read this map instead of exploring the repository themselves, so it has to be accurate, compact and stable.

Checkout: ${p.dir}, detached at ${p.targetSha} (the tip of ${p.branch || "the default branch"}).
Run token: ${p.token}
Pass the token as \`run\` to the codemap_* tools. It only works for this run.

Rules:
- Don't change files in the checkout, commit, push or open pull requests.
- Don't start subagents (Task, Explore, research agents or delegate_task). Do the reading yourself: saving everyone else that work is the point of the map.
- If a codemap tool says the run expired or is no longer active, stop.`;

  const fix = p.fixPaths?.length
    ? `\n\nThe published map cites these paths, which don't exist at ${p.baseSha ?? p.targetSha} (checked against \`git ls-tree\`):
${p.fixPaths.map((x) => `- ${x}`).join("\n")}
For each one, find the real path (\`git ls-files | grep <name>\`) and correct the reference with codemap_edit, or remove it if the thing is gone. Search the map and its parts for each with codemap_read_draft.`
    : "";
  const fixOnly = !!p.fixPaths?.length && !!p.baseSha && p.baseSha === p.targetSha && !p.rebuild;
  const steps = fixOnly
    ? `The map describes ${p.targetSha} already; nothing new was committed. Only fix the references below, with targeted codemap_edit calls, then call codemap_publish with a one-line summary.${fix}`
    : (p.rebuild || !p.baseSha
      ? `There is no map yet, or the admin asked for a rebuild from scratch. Write the whole map:
1. Explore efficiently: README and docs, manifests and build files, \`git ls-files\`, entry points, then each component's key files.
2. Call codemap_write once with the whole map, in the format below.
3. Check it with codemap_read_draft and fix mistakes with codemap_edit.
4. Call codemap_publish with a short summary.`
      : `The published map describes ${p.baseSha}. Update it to ${p.targetSha}, editing only what the changes made wrong or incomplete:
1. Run \`git log --oneline ${p.baseSha}..${p.targetSha}\` and \`git diff --stat ${p.baseSha} ${p.targetSha}\`.
2. Read the changes (\`git diff ${p.baseSha} ${p.targetSha} -- <path>\`) and, only where you need to, the files that depend on them. Don't re-read the rest of the repository.
3. Read the map with codemap_read_draft, then make targeted codemap_edit calls in the sections the changes affect. Don't reword, reorder or reformat anything else. Revisit Layout and "Where to start for common tasks" only when files were added, removed or moved.
4. If nothing in the map is affected (only tests, content or formatting changed, for example), make no edits.
5. Call codemap_publish with a one-paragraph summary of what changed in the map (or that nothing needed to). Never rewrite the whole map: codemap_write is refused for an existing map.`) + fix;

  return `${head}\n\n${steps}\n\n${MAP_FORMAT}\n`;
}

// --------------------------------------------------------- the runner --

export interface ShellResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type RunStatus = { state: "running" | "expired" | "published" | "cancelled" | "unknown"; commit?: string; revision?: number; edits?: number };

export interface HubMapList {
  repos: { id: string; meta: { commit: string; revision: number; mappedAt: number; summary: string; bytes: number } | null; run: unknown }[];
}

export interface CodemapDeps {
  load(): CodemapSettings;
  save(next: CodemapSettings): void | Promise<void>;
  patchRepo?(id:string,change:(repo:CodemapRepoSetting)=>CodemapRepoSetting):Promise<CodemapRepoSetting|undefined>;
  patchState?(patch:Pick<Partial<CodemapSettings>,"pollError"|"lastPollAt">):Promise<void>;
  /** Runs `script` with sh as dev in a running environment; throws if it isn't running. */
  shell(env: string, script: string, vars: Record<string, string>, timeoutMs: number): Promise<ShellResult>;
  /**
   * The environment for one repository's work: `choice` (mapperEnv) itself,
   * or a worker from the pool (workers.ts), the same one for a repository
   * while it can be. Without it, `choice` is used as is.
   */
  resolveEnv?(choice: string, key: string): Promise<string>;
  /** POST /admin/modules/codemap/<route> on the hub. */
  hub<T>(route: string, args: Record<string, unknown>): Promise<T>;
  /** Pushes the hub state (heads, running runs). */
  pushHub(): Promise<void>;
  threads: {
    projects(env: string): Promise<ApiProject[]>;
    createProject(env: string, input: { title: string; workspaceRoot: string }): Promise<ApiProject>;
    create(env: string, input: CreateThreadInput): Promise<{ threadId: string; projectId: string; runId: string | null; url?: string }>;
    read(env: string, threadId: string, opts: { limit?: number; runLimit?: number }): Promise<ApiThreadPage>;
    settle(env: string, threadId: string): Promise<void>;
  };
  now?: () => number;
  log?: (msg: string) => void;
}

function errText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).trim().slice(0, 500);
}

/** The repo state shown in the dashboard. */
export function repoStatus(r: CodemapRepoSetting): "mapping" | "current" | "pending" | "failed" | "no-map" | "unknown" {
  if (r.run) return "mapping";
  if (r.failures >= MAX_FAILURES && r.failedSha === r.headSha) return "failed";
  if (!r.headSha) return r.mappedSha ? "unknown" : "no-map";
  if (r.mappedSha === r.headSha && !r.rebuildRequested) return "current";
  return r.mappedSha ? "pending" : "no-map";
}

export class CodemapRunner {
  private supervisor?: RuntimeSupervisor;
  private stopped = false;
  private cancelLoop?: () => void;
  private readonly kicks = new Set<NodeJS.Timeout>();
  private ticking: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly pollNow = new Set<string>();
  private pollAll = false;
  /** Repos whose run is being set up (checkout, project, hub run, thread). */
  private readonly starting = new Set<string>();
  /** Of those, the ones cancelled (or removed) before the run was recorded. */
  private readonly cancelledStarts = new Set<string>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly d: CodemapDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((m) => console.log(`[codemaps] ${m}`));
  }

  start(supervisor?: RuntimeSupervisor): void {
    if (this.timer || this.cancelLoop) return;
    this.stopped = false;
    this.supervisor = supervisor;
    if (supervisor) {
      this.cancelLoop = supervisor.loop({ name: "codemap-runner", everyMs: TICK_MS, run: () => this.tick() });
      this.kick({ poll: true });
      return;
    }
    this.timer = setInterval(() => void this.tick().catch((e) => this.log(`tick failed: ${errText(e)}`)), TICK_MS);
    this.timer.unref();
    this.kick({ poll: true });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelLoop?.();
    this.cancelLoop = undefined;
    for (const timer of this.kicks) clearTimeout(timer);
    this.kicks.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.ticking;
  }

  /** Runs a tick soon; `poll` re-reads the heads first (all repos, or `repo`). */
  kick(opts: { poll?: boolean; repo?: string } = {}): void {
    if (this.stopped || this.supervisor?.signal.aborted) return;
    if (opts.repo) this.pollNow.add(opts.repo);
    else if (opts.poll) this.pollAll = true;
    if (this.supervisor) {
      this.supervisor.timeout({ name: "codemap-kick", delayMs: 0, run: () => this.tick() });
    } else {
      const timer = setTimeout(() => { this.kicks.delete(timer); if (!this.stopped) void this.tick().catch((e) => this.log(`tick failed: ${errText(e)}`)); }, 0);
      this.kicks.add(timer);
      timer.unref();
    }
  }

  /** One pass: poll heads when due, check running maps, start runs that are due. Never overlaps itself. */
  async tick(): Promise<void> {
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      do {
        this.again = false;
        await this.pass();
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async patch(id: string, fn: (r: CodemapRepoSetting) => CodemapRepoSetting): Promise<CodemapRepoSetting | undefined> {
    if (this.d.patchRepo) return this.d.patchRepo(id,fn);
    const s = this.d.load();
    const i = s.repos.findIndex((r) => r.id === id);
    if (i < 0) return undefined;
    const next = fn(s.repos[i] as CodemapRepoSetting);
    const repos = s.repos.slice();
    repos[i] = next;
    await this.d.save({ ...s, repos });
    return next;
  }

  private async patchSettings(p: Partial<CodemapSettings>): Promise<void> {
    if (this.d.patchState) await this.d.patchState(p);
    else await this.d.save({ ...this.d.load(), ...p });
  }

  private async pass(): Promise<void> {
    const s = this.d.load();
    const now = this.now();
    const due = s.enabled && (this.pollAll || !s.lastPollAt || now - s.lastPollAt >= s.pollMinutes * 60_000);
    const which = due ? s.repos.map((r) => r.id) : s.enabled ? [...this.pollNow] : [];
    this.pollAll = false;
    this.pollNow.clear();
    let headsChanged = false;
    if (which.length) headsChanged = await this.poll(which, due);

    for (const id of this.d.load().repos.map((r) => r.id)) {
      const r = this.d.load().repos.find((x) => x.id === id);
      if (!r) continue;
      try {
        if (r.run) headsChanged = (await this.check(r)) || headsChanged;
        else if (await this.maybeStart(r)) headsChanged = true;
      } catch (e) {
        this.log(`${r.id}: ${errText(e)}`);
      }
      await this.settleFinished(id).catch((e) => this.log(`${id}: ${errText(e)}`));
    }
    if (headsChanged || due) await this.d.pushHub().catch((e) => this.log(`hub not updated: ${errText(e)}`));
  }

  /** Reads the default-branch heads. Returns whether any changed. */
  private async poll(ids: string[], full: boolean): Promise<boolean> {
    const s = this.d.load();
    if (!s.mapperEnv) {
      await this.patchSettings({ pollError: "Pick a mapper environment", lastPollAt: this.now() });
      return false;
    }
    let changed = false;
    let pollError: string | undefined;
    for (const id of ids) {
      const r = s.repos.find((x) => x.id === id);
      if (!r) continue;
      let res: ShellResult;
      let env = s.mapperEnv;
      try {
        env = await this.envFor(s.mapperEnv, r.id);
        res = await this.d.shell(env, LS_REMOTE_SCRIPT, { T3M_URL: r.cloneUrl, T3M_BRANCH: r.defaultBranch ?? "" }, 45_000);
      } catch (e) {
        pollError = /not running|409/.test(errText(e)) ? `The mapper environment (${env}) is stopped` : errText(e);
        break;
      }
      const head = parseLsRemote(res.stdout);
      const now = this.now();
      if (!head) {
        const why = res.stdout.includes("nohead") ? `Branch ${r.defaultBranch || "HEAD"} wasn't found on the remote` : (res.stderr || res.stdout).trim().slice(-300) || `git ls-remote exited ${res.exitCode}`;
        await this.patch(id, (x) => ({ ...x, lastError: `Couldn't read the branch head: ${why}`, lastErrorAt: now }));
        continue;
      }
      await this.patch(id, (x) => {
        const moved = x.headSha !== head.sha;
        if (moved) changed = true;
        return {
          ...x,
          headSha: head.sha,
          headSeenAt: now,
          branch: head.branch || x.defaultBranch || x.branch,
          pendingSince: moved ? now : x.pendingSince,
          ...(x.lastError?.startsWith("Couldn't read the branch head") ? { lastError: undefined, lastErrorAt: undefined } : {}),
        };
      });
    }
    if (full || pollError) await this.patchSettings({ pollError, lastPollAt: this.now() });
    else if (!pollError && this.d.load().pollError) await this.patchSettings({ pollError: undefined });
    return changed;
  }

  private async maybeStart(r: CodemapRepoSetting): Promise<boolean> {
    const s = this.d.load();
    // A poll that couldn't run in the mapper environment means a run couldn't either: don't count failures.
    if (!s.enabled || !s.mapperEnv || !r.headSha || s.pollError) return false;
    const fixUp = !!r.fixPaths && r.fixPaths.commit === r.mappedSha;
    if (r.mappedSha === r.headSha && !r.rebuildRequested && !fixUp) {
      // Map now on a current map: nothing to do, and the next push shouldn't skip the debounce because of it.
      if (r.forceNext) await this.patch(r.id, (x) => ({ ...x, forceNext: false }));
      return false;
    }
    if (r.failures >= MAX_FAILURES && r.failedSha === r.headSha && !r.forceNext) return false;
    const waited = this.now() - (r.pendingSince ?? 0);
    if (!r.forceNext && !r.rebuildRequested && waited < s.debounceSeconds * 1000) return false;
    await this.startRun(r, s);
    return true;
  }

  private envFor(choice: string, repoId: string): Promise<string> {
    return this.d.resolveEnv ? this.d.resolveEnv(choice, repoId) : Promise.resolve(choice);
  }

  private async startRun(r: CodemapRepoSetting, s: CodemapSettings): Promise<void> {
    let env = s.mapperEnv;
    const targetSha = r.headSha as string;
    const dir = repoDir(r.id);
    this.starting.add(r.id);
    let hubRun: { run: string; runId: string; rebuild?: boolean } | undefined;
    try {
      env = await this.envFor(s.mapperEnv, r.id);
      const prep = await this.d.shell(env, PREPARE_SCRIPT, { T3M_DIR: dir, T3M_URL: r.cloneUrl, T3M_SHA: targetSha, T3M_BASE: r.mappedSha ?? "" }, 15 * 60_000);
      if (prep.exitCode !== 0) throw new Error(`Couldn't check out ${targetSha.slice(0, 12)}: ${(prep.stderr || prep.stdout).trim().slice(-400)}`);
      const wantRebuild = !!r.rebuildRequested || !r.mappedSha || !prep.stdout.includes("base ok");

      let projectId = r.projectEnv === env ? r.projectId : undefined;
      if (!projectId || !(await this.d.threads.projects(env)).some((p) => p.id === projectId)) {
        const existing = (await this.d.threads.projects(env)).find((p) => p.workspaceRoot.replace(/\/+$/, "") === dir);
        projectId = existing?.id ?? (await this.d.threads.createProject(env, { title: `Code map: ${r.title}`, workspaceRoot: dir })).id;
        await this.patch(r.id, (x) => ({ ...x, projectId, projectEnv: env }));
      }

      // The repo may have been removed (or its run cancelled) while the checkout ran.
      if (!this.d.load().repos.some((x) => x.id === r.id)) throw new Error("The repository is no longer tracked");
      if (this.cancelledStarts.has(r.id)) throw new Error("Cancelled");
      hubRun = await this.d.hub<{ run: string; runId: string; rebuild?: boolean }>("start-run", {
        repo: r.id,
        env,
        targetSha,
        ...(wantRebuild ? {} : { baseSha: r.mappedSha }),
        rebuild: wantRebuild,
        ttlMinutes: Math.min(240, s.runTimeoutMinutes + 15),
      });
      // The hub decides: with no published map there (e.g. its data was reset) the run is a full map.
      // Cancelled while the hub started the run: end it before a thread gets its token.
      if (this.cancelledStarts.has(r.id)) throw new Error("Cancelled");
      const rebuild = hubRun.rebuild ?? wantRebuild;
      const baseSha = rebuild ? undefined : r.mappedSha;
      const fixPaths = !rebuild && r.fixPaths && r.fixPaths.commit === baseSha ? r.fixPaths.paths : undefined;
      const message = codemapPrompt({ title: r.title, cloneUrl: r.cloneUrl, branch: r.branch ?? r.defaultBranch ?? "", dir, token: hubRun.run, targetSha, baseSha, rebuild, fixPaths });
      const thread = await this.d.threads.create(env, {
        projectId,
        title: `Code map: ${r.title} @ ${targetSha.slice(0, 7)}`,
        message,
        model: { provider: s.model.provider, model: s.model.model, ...(s.model.fastMode ? { options: [{ id: "fastMode", value: true }] } : {}) },
        runtimeMode: "full-access",
        interactionMode: "default",
        clientRequestId: `codemap-${hubRun.runId}`,
      });
      const run: CodemapRunRecord = { runId: hubRun.runId, threadId: thread.threadId, threadUrl: thread.url, env, targetSha, baseSha, rebuild, startedAt: this.now() };
      // Cancelled or stopped tracking while the run was being set up: end the hub's run so the thread's token stops working.
      const saved = this.cancelledStarts.has(r.id) ? undefined : await this.patch(r.id, (x) => ({ ...x, run, rebuildRequested: false, forceNext: false, lastError: undefined, lastErrorAt: undefined }));
      if (!saved) {
        await this.d.hub("cancel-run", { repo: r.id, runId: hubRun.runId }).catch(() => undefined);
        const at = this.now();
        await this.patch(r.id, (x) => ({
          ...x,
          runs: [{ targetSha, env, threadId: thread.threadId, threadUrl: thread.url, result: "cancelled" as const, at, rebuild }, ...x.runs].slice(0, RUN_HISTORY),
        }));
        return;
      }
      this.log(`${r.id}: mapping ${targetSha.slice(0, 12)} in ${env} (${rebuild ? "full map" : `from ${baseSha?.slice(0, 12)}`})`);
    } catch (e) {
      if (hubRun) await this.d.hub("cancel-run", { repo: r.id, runId: hubRun.runId }).catch(() => undefined);
      if (!this.cancelledStarts.has(r.id)) await this.fail(r.id, targetSha, env, errText(e), { rebuild: !!r.rebuildRequested });
      else {
        const at = this.now();
        await this.patch(r.id, (x) => ({ ...x, runs: [{ targetSha, env, result: "cancelled" as const, at, rebuild: !!r.rebuildRequested }, ...x.runs].slice(0, RUN_HISTORY) }));
      }
    } finally {
      this.starting.delete(r.id);
      this.cancelledStarts.delete(r.id);
    }
  }

  /**
   * Checks the paths the published map cites against the commit's tree (in
   * the mapper's clone). Missing ones are recorded, and the first time a
   * commit has any, a fix-up run is queued for it.
   */
  private async verifyPaths(id: string, env: string, commit: string): Promise<void> {
    const cited = await this.d.hub<{ commit: string | null; paths: string[] }>("paths", { repo: id });
    if (!cited.commit || cited.commit !== commit) return;
    let missing: string[] = [];
    if (cited.paths.length) {
      const res = await this.d.shell(env, TREE_SCRIPT, { T3M_DIR: repoDir(id), T3M_SHA: commit }, 120_000);
      if (res.exitCode !== 0) throw new Error((res.stderr || res.stdout).trim().slice(-300) || `git ls-tree exited ${res.exitCode}`);
      missing = missingPaths(cited.paths, res.stdout.split("\n"));
    }
    const now = this.now();
    await this.patch(id, (x) => {
      const queue = missing.length > 0 && x.fixedPathsFor !== commit && x.mappedSha === commit;
      return {
        ...x,
        pathCheck: { commit, checkedAt: now, total: cited.paths.length, missing: missing.slice(0, MAX_REPORTED_PATHS) },
        ...(queue ? { fixPaths: { commit, paths: missing.slice(0, MAX_REPORTED_PATHS) }, fixedPathsFor: commit, forceNext: true } : {}),
      };
    });
    if (missing.length) this.log(`${id}: ${missing.length} of ${cited.paths.length} cited paths don't exist at ${commit.slice(0, 12)}`);
  }

  private async fail(id: string, targetSha: string, env: string, detail: string, extra: { threadId?: string; threadUrl?: string; rebuild?: boolean } = {}): Promise<void> {
    const now = this.now();
    await this.patch(id, (x) => {
      const failures = x.failedSha === targetSha ? x.failures + 1 : 1;
      return {
        ...x,
        run: undefined,
        forceNext: false,
        failures,
        failedSha: targetSha,
        // Wait the debounce again before retrying.
        pendingSince: now,
        lastError: failures >= MAX_FAILURES ? `${detail} (gave up after ${failures} tries; it tries again after the next push, or use Map now)` : detail,
        lastErrorAt: now,
        runs: [{ targetSha, env, result: "failed" as const, detail, at: now, ...extra }, ...x.runs].slice(0, RUN_HISTORY),
      };
    });
    this.log(`${id}: run for ${targetSha.slice(0, 12)} failed: ${detail}`);
  }

  /** Checks a running map. Returns whether the hub needs a new state (it ended). */
  private async check(r: CodemapRepoSetting): Promise<boolean> {
    const run = r.run as CodemapRunRecord;
    const s = this.d.load();
    const status = await this.d.hub<RunStatus>("run-status", { runId: run.runId });
    const extra = { threadId: run.threadId, threadUrl: run.threadUrl, rebuild: run.rebuild };
    if (status.state === "published") {
      const now = this.now();
      await this.patch(r.id, (x) => ({
        ...x,
        run: undefined,
        mappedSha: status.commit ?? run.targetSha,
        failures: 0,
        failedSha: undefined,
        lastError: undefined,
        lastErrorAt: undefined,
        fixPaths: undefined,
        runs: [{ targetSha: run.targetSha, env: run.env, result: "published" as const, at: now, ...extra }, ...x.runs].slice(0, RUN_HISTORY),
        ...(run.threadId ? { toSettle: [...(x.toSettle ?? []), { env: run.env, threadId: run.threadId, since: now }].slice(-RUN_HISTORY) } : {}),
      }));
      this.log(`${r.id}: published revision ${status.revision ?? "?"} for ${run.targetSha.slice(0, 12)}`);
      await this.verifyPaths(r.id, run.env, status.commit ?? run.targetSha).catch((e) => this.log(`${r.id}: path check skipped: ${errText(e)}`));
      return true;
    }
    if (status.state !== "running") {
      await this.fail(r.id, run.targetSha, run.env, status.state === "expired" ? "The run's token expired before it published" : "The run ended without publishing", extra);
      return true;
    }
    if (this.now() - run.startedAt > s.runTimeoutMinutes * 60_000) {
      await this.d.hub("cancel-run", { repo: r.id, runId: run.runId }).catch(() => undefined);
      await this.fail(r.id, run.targetSha, run.env, `Timed out after ${s.runTimeoutMinutes} minutes without publishing`, extra);
      return true;
    }
    if (!run.threadId || this.now() - run.startedAt < START_GRACE_MS) return false;
    let page: ApiThreadPage;
    try {
      page = await this.d.threads.read(run.env, run.threadId, { limit: 1, runLimit: 1 });
    } catch {
      return false; // the environment may be restarting; the timeout still applies
    }
    const t = page.thread;
    if (!t.activeRunId && TERMINAL_STATUSES.has(String(t.status))) {
      // The hub may have published between the two reads.
      const again = await this.d.hub<RunStatus>("run-status", { runId: run.runId });
      if (again.state === "published") return this.check(r);
      await this.d.hub("cancel-run", { repo: r.id, runId: run.runId }).catch(() => undefined);
      await this.fail(r.id, run.targetSha, run.env, `The mapping thread stopped (${t.status}) without publishing`, extra);
      return true;
    }
    return false;
  }

  /**
   * Settles the threads of published runs once they're done. The agent usually
   * still writes its closing reply after codemap_publish, and settling from
   * outside applies at once, so this waits for the thread to go idle. Failed
   * runs' threads stay active for someone to look at.
   */
  private async settleFinished(id: string): Promise<void> {
    const pending = this.d.load().repos.find((x) => x.id === id)?.toSettle;
    if (!pending?.length) return;
    const done = new Set<string>();
    for (const p of pending) {
      const key = `${p.env}/${p.threadId}`;
      try {
        const t = (await this.d.threads.read(p.env, p.threadId, { limit: 1, runLimit: 1 })).thread;
        if (t.settled || t.archived) done.add(key);
        else if (!t.activeRunId && TERMINAL_STATUSES.has(String(t.status))) {
          await this.d.threads.settle(p.env, p.threadId);
          done.add(key);
        }
      } catch (e) {
        if ((e as { status?: number }).status === 404) done.add(key); // the thread is gone
        else this.log(`${id}: couldn't settle thread ${p.threadId} yet: ${errText(e)}`);
      }
      if (!done.has(key) && this.now() - p.since > SETTLE_GIVE_UP_MS) done.add(key);
    }
    if (!done.size) return;
    await this.patch(id, (x) => {
      const left = (x.toSettle ?? []).filter((p) => !done.has(`${p.env}/${p.threadId}`));
      return { ...x, toSettle: left.length ? left : undefined };
    });
  }

  /** Map now: poll this repo and start without waiting for the debounce (and after earlier failures). */
  async mapNow(id: string, rebuild: boolean): Promise<CodemapRepoSetting | undefined> {
    const r = await this.patch(id, (x) => ({ ...x, forceNext: true, ...(rebuild ? { rebuildRequested: true } : {}), failures: 0 }));
    this.kick({ repo: id });
    return r;
  }

  /** Stops a running map (the published map stays). */
  async cancel(id: string): Promise<void> {
    const r = this.d.load().repos.find((x) => x.id === id);
    if (!r?.run) {
      // A run being set up right now: it's ended as soon as the hub has it, and not counted as a failure.
      if (r && this.starting.has(id)) {
        this.cancelledStarts.add(id);
        await this.patch(id, (x) => ({
          ...x,
          forceNext: false,
          failures: MAX_FAILURES,
          failedSha: x.headSha,
          lastError: "Cancelled. It maps again after the next push, or use Map now.",
          lastErrorAt: this.now(),
        }));
      }
      return;
    }
    const run = r.run;
    await this.d.hub("cancel-run", { repo: id, runId: run.runId }).catch(() => undefined);
    const now = this.now();
    await this.patch(id, (x) => ({
      ...x,
      run: undefined,
      forceNext: false,
      // Don't start again for this head until the admin says so or the branch moves.
      failures: MAX_FAILURES,
      failedSha: run.targetSha,
      lastError: "Cancelled. It maps again after the next push, or use Map now.",
      lastErrorAt: now,
      runs: [{ targetSha: run.targetSha, env: run.env, threadId: run.threadId, threadUrl: run.threadUrl, result: "cancelled" as const, at: now, rebuild: run.rebuild }, ...x.runs].slice(0, RUN_HISTORY),
    }));
    await this.d.pushHub().catch(() => undefined);
  }
}

// ------------------------------------------------------------ hub state --

/** What the hub's codemap module gets: no secrets, just repos and heads. */
export function codemapHubConfig(s: CodemapSettings): { repos: Record<string, unknown>[] } {
  return {
    repos: s.repos.map((r) => ({
      id: r.id,
      title: r.title,
      remotes: [r.remote],
      ...(r.branch || r.defaultBranch ? { defaultBranch: r.branch || r.defaultBranch } : {}),
      ...(r.headSha ? { headSha: r.headSha } : {}),
      ...(r.headSeenAt ? { headSeenAt: r.headSeenAt } : {}),
      ...(r.run ? { running: { targetSha: r.run.targetSha, startedAt: r.run.startedAt } } : {}),
    })),
  };
}

/** Settings and repos for the dashboard (admins only; includes the webhook secret). */
export function publicCodemaps(s: CodemapSettings): PublicCodemaps {
  return {
    enabled: s.enabled,
    mapperEnv: s.mapperEnv,
    model: s.model,
    pollMinutes: s.pollMinutes,
    debounceSeconds: s.debounceSeconds,
    runTimeoutMinutes: s.runTimeoutMinutes,
    webhookSecret: s.webhookSecret,
    pollError: s.pollError,
    lastPollAt: s.lastPollAt,
    repos: s.repos.map((r) => ({
      id: r.id,
      title: r.title,
      cloneUrl: r.cloneUrl,
      defaultBranch: r.defaultBranch ?? "",
      branch: r.branch,
      headSha: r.headSha,
      headSeenAt: r.headSeenAt,
      mappedSha: r.mappedSha,
      status: repoStatus(r),
      run: r.run ? { targetSha: r.run.targetSha, baseSha: r.run.baseSha, rebuild: r.run.rebuild, startedAt: r.run.startedAt, env: r.run.env, threadUrl: r.run.threadUrl } : undefined,
      rebuildRequested: !!r.rebuildRequested,
      failures: r.failures,
      pathCheck: r.pathCheck,
      fixPathsQueued: !!r.fixPaths,
      lastError: r.lastError,
      lastErrorAt: r.lastErrorAt,
      runs: r.runs,
      addedAt: r.addedAt,
    })),
  };
}
