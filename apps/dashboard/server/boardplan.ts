import { allow, defineRoutes } from "./http/policy.js";
/**
 * Plan → Implement for board cards. One card is one thread, one branch and one
 * pull request:
 *
 * - Plan starts the card's thread in plan mode on a new branch (a worktree from
 *   the repository's default branch). Its finished plan reaches the card through
 *   T3 Code's BoardReactor (boards-env.ts).
 * - Request changes sends feedback to that same thread, still in plan mode.
 * - Implement sends to that same thread with plan mode turned off, first switching it to the
 *   implement model when that differs from the planning one.
 * - Run without plan starts the thread in normal mode, on the implement model.
 *
 * Models: the board's defaults (boards.thread_models), changed per card in the start dialog,
 * remembered on the thread's link (board_item_links.models). null is the environment's default
 * (for Implement: keep whatever the thread runs).
 *
 * Only someone who may use the environment can start or steer its thread
 * (admins: any environment; users: their own).
 */
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { assertEnvAccess, type AuthEnv } from "./auth.js";
import { sameRepo } from "./boardgitea.js";
import { branchFor, feedbackPrompt, freeBranch, implementPrompt, planPrompt, runPrompt } from "./boardprompts.js";
import { threadModelSchema, threadModelsSchema, type BoardRoutes, type BoardStore, type ItemChange, type LinkRow } from "./boards.js";
import { exec } from "./docker.js";
import { db } from "./db.js";
import { assertUnblocked } from "./boards-extra.js";
import { envs, HttpError } from "./envs.js";
import { settings } from "./settings.js";
import { makeModelCatalogs, resolveSelection, type CapabilitiesResult, type Selection } from "./threadmodels.js";
import type { CreateThreadInput } from "./threads.js";
import { threads as threadOps } from "./threads.js";
import { directory } from "./users.js";
import type { ApiProject } from "./shared/types.js";
import {
  boardKeyOfRef,
  reviewBotFor,
  sameThreadModel,
  threadModelLabel,
  type BoardItemDetail,
  type ModelCatalog,
  type ThreadModel,
  type ThreadModels,
} from "./shared/boards.js";

export interface RepoInfo {
  /** origin's URL. */
  remote: string | null;
  /** e.g. "origin/master": what the card's branch starts from (origin/HEAD, else a published main, master or current branch). */
  defaultRef: string | null;
  /** The checked-out branch, for repositories without a remote. */
  head: string | null;
}

export interface PlanDeps {
  threads: {
    projects(env: string): Promise<ApiProject[]>;
    /** Adds a folder as a project (for a freshly cloned repository). */
    createProject?(env: string, input: { title: string; workspaceRoot: string }): Promise<ApiProject>;
    create(env: string, input: CreateThreadInput): Promise<{ threadId: string; projectId: string; runId: string | null; url?: string }>;
    send(env: string, threadId: string, input: { message: string; mode?: "queue" | "auto"; interactionMode?: "default" | "plan" }): Promise<unknown>;
    /** Switches a thread's model (Implement on a different model than planning). */
    configure?(env: string, threadId: string, model: Selection): Promise<void>;
  };
  /** Environments' providers and models, for pickers and for each model's option ids. */
  catalogs?: { get(env: string): Promise<ModelCatalog> };
  repoInfo(env: string, roots: string[]): Promise<Record<string, RepoInfo>>;
  /** Local branches in `root` whose names start with `prefix`, so a card's new thread doesn't ask for a branch that already exists. */
  localBranches?(env: string, root: string, prefix: string): Promise<string[]>;
  /** Environments with an owner, and who owns them. */
  envOwners(): ReadonlyMap<string, string>;
  userName(id: string): string | undefined;
  defaultGiteaServer(): string | undefined;
  /** The review bot, when it audits PRs on this board (its implementing threads are told). */
  reviewBotFor?(boardKey: string): { name: string } | null;
  /** Refuses Plan and Run on a card waiting for unfinished cards, unless forced (boards-extra.ts). */
  assertUnblocked?(itemId: string, force: boolean | undefined): Promise<void>;
  /**
   * Clones `cloneUrl` into the environment (as dev, with its git tokens) and
   * returns the folder. Used when no project there has the card's repository.
   */
  cloneRepo?(env: string, cloneUrl: string, dir: string): Promise<void>;
}

/** Clones a repository into ~/workspace/<name> unless that folder exists; prints the folder. */
export const CLONE_SCRIPT = `set -eu
export GIT_TERMINAL_PROMPT=0
d="$HOME/workspace/$T3M_NAME"
mkdir -p "$HOME/workspace"
if [ -e "$d" ]; then echo "exists $d"; exit 0; fi
git clone --quiet -- "$T3M_URL" "$d"
echo "cloned $d"`;

/**
 * Per root: origin's URL, origin's default branch, the checked-out branch (tab-separated).
 * A checkout made with `git init` and pushed later has no origin/HEAD, so the default
 * falls back to origin/main, origin/master or origin/<checked-out branch>, whichever was
 * published. Only local refs are read: Plan/Run start from it with startFromOrigin, so
 * T3 Code fetches it before branching. Empty when origin has no such ref.
 */
export const REPO_INFO_SCRIPT = `for root in "$@"; do
  head=$(git -C "$root" rev-parse --abbrev-ref HEAD 2>/dev/null)
  def=$(git -C "$root" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null)
  if [ -z "$def" ]; then
    for b in main master "$head"; do
      if [ -n "$b" ] && [ "$b" != HEAD ] && git -C "$root" show-ref --verify --quiet "refs/remotes/origin/$b"; then def="origin/$b"; break; fi
    done
  fi
  printf '%s\\t%s\\t%s\\t%s\\n' "$root" "$(git -C "$root" remote get-url origin 2>/dev/null)" "$def" "$head"
done`;

/** Lists `$1`'s local branches starting with `$2`. lstrip=2, not short: short gives "heads/x" when a tag is also named x. */
export const LOCAL_BRANCHES_SCRIPT = `git -C "$1" for-each-ref --format='%(refname:lstrip=2)' "refs/heads/$2*"`;

export function parseRepoInfo(stdout: string): Record<string, RepoInfo> {
  const out: Record<string, RepoInfo> = {};
  for (const line of stdout.split("\n")) {
    const [root, remote, defaultRef, head] = line.split("\t");
    if (!root) continue;
    out[root] = { remote: remote || null, defaultRef: defaultRef || null, head: head && head !== "HEAD" ? head : null };
  }
  return out;
}

export const defaultPlanDeps: PlanDeps = {
  threads: threadOps,
  catalogs: makeModelCatalogs({ capabilities: (env): Promise<CapabilitiesResult> => threadOps.capabilities(env) }),
  async repoInfo(env, roots) {
    if (!roots.length) return {};
    const { id } = await envs.apiTarget(env);
    const res = await exec(id, ["sh", "-c", REPO_INFO_SCRIPT, "sh", ...roots], { user: "dev", timeoutMs: 20_000 });
    return parseRepoInfo(res.stdout);
  },
  async localBranches(env, root, prefix) {
    const { id } = await envs.apiTarget(env);
    const res = await exec(id, ["sh", "-c", LOCAL_BRANCHES_SCRIPT, "sh", root, prefix], { user: "dev", timeoutMs: 20_000 });
    if (res.exitCode !== 0) throw new Error(`git for-each-ref failed in ${root}`);
    return res.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  },
  envOwners: () => directory.owners(),
  userName: (id) => directory.user(id)?.displayName,
  defaultGiteaServer: () => (settings.raw.giteaServers.find((s) => s.isDefault) ?? settings.raw.giteaServers[0])?.url,
  reviewBotFor: (boardKey) => reviewBotFor(settings.raw.reviewBot, boardKey),
  assertUnblocked: (itemId, force) => assertUnblocked(db(), itemId, force),
  async cloneRepo(env, cloneUrl, name) {
    const { id } = await envs.apiTarget(env);
    const res = await exec(id, ["sh", "-c", CLONE_SCRIPT], { user: "dev", env: ["HOME=/home/dev", `T3M_URL=${cloneUrl}`, `T3M_NAME=${name}`], timeoutMs: 15 * 60_000 });
    if (res.exitCode !== 0) throw new HttpError(502, `Couldn't clone ${cloneUrl} in ${env}: ${(res.stderr || res.stdout).trim().slice(-400)}`);
  },
};

const ENDED = new Set(["settled", "archived", "deleted"]);
const runtimeMode = z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]);
const startSchema = z.object({
  env: z.string().min(1).max(100),
  projectId: z.string().min(1).max(200),
  prompt: z.string().trim().min(1).max(60_000).optional(),
  runtimeMode: runtimeMode.optional(),
  /** Models for this card's thread; a side left out uses the board's default. */
  models: threadModelsSchema.optional(),
  /** Start even though the card waits for unfinished cards. */
  force: z.boolean().optional(),
});
const implementSchema = z.object({
  /** The model to implement with instead of the one chosen at start (null: keep the thread's). */
  implement: threadModelSchema.nullable().optional(),
});
const feedbackSchema = z.object({ text: z.string().trim().min(1, "Say what should change").max(16_000) });

async function json(c: Context): Promise<unknown> {
  try {
    const text = await c.req.text();
    return text === "" ? {} : JSON.parse(text);
  } catch {
    throw new HttpError(400, "Send a valid JSON body");
  }
}
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => i.message).join("; "));
  return r.data;
}

function primaryThread(item: BoardItemDetail) {
  return item.links.find((l) => l.kind === "thread" && l.primary) ?? null;
}

function promptCard(item: BoardItemDetail) {
  return { ref: item.ref, title: item.title, body: item.body, repo: item.repo, links: item.links };
}

export type PlanUser = { id: string; role: "admin" | "user" };

/** The start dialog's choice over the board's defaults: a side left out keeps the default. */
export function chosenModels(defaults: ThreadModels, input: StartInput["models"]): ThreadModels {
  return {
    plan: input?.plan !== undefined ? input.plan : defaults.plan,
    implement: input?.implement !== undefined ? input.implement : defaults.implement,
  };
}

/**
 * Cards with a Plan / Run / Request changes / Implement call in flight. A second click (or
 * the dashboard and the desktop app at once) waits its turn instead of launching a second
 * thread or sending a prompt twice; after the first finishes it sees the new state.
 */
const busyCards = new Map<string, Promise<unknown>>();
async function oneAtATime<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = busyCards.get(id) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  busyCards.set(id, run);
  try {
    return await run;
  } finally {
    if (busyCards.get(id) === run) busyCards.delete(id);
  }
}
export type StartInput = z.infer<typeof startSchema>;
export type ImplementInput = z.infer<typeof implementSchema>;

/** Plan / Run / Request changes / Implement, shared by the dashboard's routes and T3 Code's board view. */
export function planActions(deps: PlanDeps, store: BoardStore) {
  const review = (item: Pick<BoardItemDetail, "ref">) => deps.reviewBotFor?.(boardKeyOfRef(item.ref)) ?? null;
  /** Loads the card and its primary thread, checking the user may use that thread's environment. */
  const withThread = async (user: PlanUser, id: string) => {
    const item = await store.getItem(id);
    const thread = primaryThread(item);
    if (!thread?.env || !thread.threadId) throw new HttpError(409, `${item.ref} has no thread yet. Start one with Plan.`);
    if (thread.state === "deleted") throw new HttpError(409, `${item.ref}'s thread was deleted. Start a new one with Plan.`);
    assertEnvAccess(user, thread.env);
    return { item, thread };
  };

  const boardModels = (item: Pick<BoardItemDetail, "ref">) => store.boardThreadModels(boardKeyOfRef(item.ref));
  /** The selection T3 Code takes for `model` in `env`, with that environment's option ids when it answers. */
  const selectionFor = async (env: string, model: ThreadModel | null): Promise<Selection | null> =>
    model ? resolveSelection(model, deps.catalogs ? await deps.catalogs.get(env) : null) : null;

  const acts = {
    /** The providers and models an environment offers, for the model pickers. */
    async models(user: PlanUser, env: string): Promise<ModelCatalog> {
      assertEnvAccess(user, env);
      return deps.catalogs ? deps.catalogs.get(env) : { providers: [] };
    },

    /** An environment's T3 projects, the one matching the card's repository first, plus the default prompts. */
    async projects(user: PlanUser, env: string, id: string) {
      assertEnvAccess(user, env);
      const item = await store.getItem(id);
      const projects = await deps.threads.projects(env);
      const info = await deps.repoInfo(env, projects.map((p) => p.workspaceRoot)).catch(() => ({}) as Record<string, RepoInfo>);
      const rows = projects.map((p) => {
        const r = (info as Record<string, RepoInfo>)[p.workspaceRoot];
        return { ...p, remote: r?.remote ?? null, matches: !!(item.repo && r?.remote && sameRepo(item.repo, r.remote, deps.defaultGiteaServer())) };
      });
      rows.sort((a, b) => Number(b.matches) - Number(a.matches) || a.title.localeCompare(b.title));
      return {
        projects: rows,
        prompts: { plan: planPrompt(promptCard(item)), run: runPrompt(promptCard(item), review(item)) },
        threadModels: await boardModels(item),
      };
    },

    /**
     * Clones the card's repository into the environment and adds it as a T3
     * project, for a card whose repository no project there has yet.
     */
    async cloneForCard(user: PlanUser, env: string, id: string) {
      assertEnvAccess(user, env);
      if (!deps.cloneRepo) throw new HttpError(501, "Cloning isn't available here");
      const item = await store.getItem(id);
      if (!item.repo) throw new HttpError(400, `${item.ref} names no repository`);
      const m = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(item.repo.trim());
      const server = deps.defaultGiteaServer?.();
      const cloneUrl = /^https?:\/\//.test(item.repo) ? item.repo : m && server ? `${server.replace(/\/+$/, "")}/${m[1]}/${m[2]}.git` : null;
      if (!cloneUrl) throw new HttpError(400, `Can't tell where ${item.repo} lives: give the card a full clone URL, or set a default Gitea server`);
      const name = (m?.[2] ?? cloneUrl.split("/").pop() ?? "repo").replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]/g, "-");
      await deps.cloneRepo(env, cloneUrl, name);
      const root = `/home/dev/workspace/${name}`;
      const existing = (await deps.threads.projects(env)).find((p) => p.workspaceRoot.replace(/\/+$/, "") === root);
      const project = existing ?? (deps.threads.createProject ? await deps.threads.createProject(env, { title: name, workspaceRoot: root }) : null);
      if (!project) throw new HttpError(501, "Projects can't be created here");
      return { project };
    },

    async start(kind: "plan" | "run", user: PlanUser, id: string, input: StartInput) {
      assertEnvAccess(user, input.env);
      return oneAtATime(id, () => acts.startNow(kind, user, id, input));
    },

    async startNow(kind: "plan" | "run", user: PlanUser, id: string, input: StartInput) {
      await deps.assertUnblocked?.(id, input.force);
      const item = await store.getItem(id);
      const current = primaryThread(item);
      if (current && !ENDED.has(current.state))
        throw new HttpError(409, `${item.ref} already has a thread${current.env ? ` in ${current.env}` : ""}. Open it, or unlink it to start over.`);
      const project = (await deps.threads.projects(input.env)).find((p) => p.id === input.projectId);
      if (!project) throw new HttpError(404, "That project isn't in this environment");
      const info = (await deps.repoInfo(input.env, [project.workspaceRoot]).catch(() => ({}) as Record<string, RepoInfo>))[project.workspaceRoot];
      // A card's branch name is always the same, so a later Plan or Run (after unlinking or ending
      // the first thread) takes the next free "-2", "-3", … instead of failing on an existing branch.
      // If the branches can't be listed, ask for the plain name as before.
      const base = branchFor(item.ref, item.title);
      const branch =
        (info?.defaultRef || info?.head) && deps.localBranches
          ? freeBranch(base, await deps.localBranches(input.env, project.workspaceRoot, base).catch(() => []))
          : base;
      const worktree = info?.defaultRef
        ? { baseRef: info.defaultRef, startFromOrigin: true, branch }
        : info?.head
          ? { baseRef: info.head, startFromOrigin: false, branch }
          : undefined;
      const mode = kind === "plan" ? "plan" : "default";
      const chosen = chosenModels(await boardModels(item), input.models);
      // Run without plan never plans: it runs on the implement model from the start.
      const models: ThreadModels = kind === "plan" ? chosen : { plan: null, implement: chosen.implement };
      const launchModel = kind === "plan" ? models.plan : models.implement;
      const selection = await selectionFor(input.env, launchModel);
      const launched = await deps.threads.create(input.env, {
        projectId: project.id,
        title: `${item.ref}: ${item.title}`.slice(0, 200),
        message: input.prompt ?? (kind === "plan" ? planPrompt(promptCard(item)) : runPrompt(promptCard(item), review(item))),
        interactionMode: mode,
        ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
        ...(selection ? { model: selection } : {}),
        ...(worktree ? { worktree } : {}),
        clientRequestId: `board-${randomUUID()}`,
      });
      let next = await store.withItem(id, { kind: "user", userId: user.id }, async (q, row) => {
        const now = Date.now();
        await q.query("UPDATE board_item_links SET is_primary = false, watching = false WHERE item_id = $1 AND is_primary", [row.id]);
        await q.query(
          `INSERT INTO board_item_links (id, item_id, kind, is_primary, watching, env, thread_id, url, title, state, mode, models, created_at, updated_at)
           VALUES ($1,$2,'thread',true,true,$3,$4,$5,$6,'running',$7,$8,$9,$9)
           ON CONFLICT (env, thread_id) WHERE kind = 'thread' DO UPDATE SET item_id = EXCLUDED.item_id, is_primary = true, watching = true, state = 'running', mode = EXCLUDED.mode, models = EXCLUDED.models`,
          [randomUUID(), row.id, input.env, launched.threadId, launched.url ?? null, `${item.ref}: ${item.title}`, mode, JSON.stringify(models), now],
        );
        const change: ItemChange = {
          set: kind === "plan" ? { plan_state: "planning", plan_md: null, plan_version: 0, plan_source_id: null, plan_body_hash: null } : {},
          activity: [{ kind: "run", data: { mode, env: input.env, project: project.title, threadId: launched.threadId, url: launched.url ?? null, branch: worktree ? branch : null, base: worktree?.baseRef ?? null, ...(launchModel ? { model: threadModelLabel(launchModel) } : {}) } }],
        };
        return change;
      });
      if (kind === "run") next = await store.automate(id, { kind: "run", mode: "default" });
      return next;
    },

    async feedback(user: PlanUser, id: string, text: string) {
      return oneAtATime(id, () => acts.feedbackNow(user, id, text));
    },

    async feedbackNow(user: PlanUser, id: string, text: string) {
      const { item, thread } = await withThread(user, id);
      if (!["planning", "ready", "revising"].includes(item.plan.state)) throw new HttpError(409, "This card's plan was already approved; its thread is implementing it.");
      await deps.threads.send(thread.env!, thread.threadId!, { message: feedbackPrompt(item, item.plan.version, text), mode: "queue", interactionMode: "plan" });
      return store.withItem(item.id, { kind: "user", userId: user.id }, async () => ({
        set: { plan_state: "revising" },
        activity: [{ kind: "plan_feedback", data: { body: text, version: item.plan.version } }],
      }));
    },

    async implement(user: PlanUser, id: string, input: ImplementInput = {}) {
      return oneAtATime(id, () => acts.implementNow(user, id, input));
    },

    async implementNow(user: PlanUser, id: string, input: ImplementInput = {}) {
      const { item, thread } = await withThread(user, id);
      if (item.plan.state !== "ready") throw new HttpError(409, item.plan.state === "approved" ? "This plan is already being implemented." : "There's no finished plan to implement yet.");
      // A thread started before models were remembered (or linked by hand) takes the board's default.
      const running = thread.models?.plan ?? null;
      const target = input.implement !== undefined ? input.implement : thread.models ? thread.models.implement : (await boardModels(item)).implement;
      const switchTo = target && !sameThreadModel(target, running) ? target : null;
      if (switchTo) {
        if (!deps.threads.configure) throw new HttpError(501, "This dashboard can't switch a thread's model");
        const selection = (await selectionFor(thread.env!, switchTo))!;
        try {
          await deps.threads.configure(thread.env!, thread.threadId!, selection);
        } catch (e) {
          // Never implement on a model nobody chose: stop here, the plan stays ready.
          const why = e instanceof Error ? e.message : String(e);
          throw new HttpError(e instanceof HttpError && e.status === 502 ? 502 : 422, `Couldn't switch ${item.ref}'s thread to ${threadModelLabel(switchTo)}: ${why}`);
        }
      }
      await deps.threads.send(thread.env!, thread.threadId!, { message: implementPrompt(item, item.plan.version, review(item)), mode: "queue", interactionMode: "default" });
      const models: ThreadModels = { plan: running, implement: target ?? null };
      await store.withItem(item.id, { kind: "user", userId: user.id }, async (q) => {
        await q.query("UPDATE board_item_links SET mode = 'default', state = 'running', models = $3, updated_at = $2 WHERE id = $1", [thread.id, Date.now(), JSON.stringify(models)]);
        return { set: { plan_state: "approved" }, activity: [{ kind: "implement", data: { version: item.plan.version, ...(switchTo ? { model: threadModelLabel(switchTo) } : {}) } }] };
      });
      return store.automate(item.id, { kind: "run", mode: "default" });
    },
  };
  return acts;
}

export { startSchema, feedbackSchema, implementSchema };

/** Environments `user` may start a card's thread in: an admin any, everyone else their own. */
export function startTargets(deps: PlanDeps, user: PlanUser): { envs: { name: string; mine: boolean; owner: string | null }[] } {
  const owners = deps.envOwners();
  const names = user.role === "admin" ? [...new Set([...Object.keys(settings.raw.envs), ...owners.keys()])] : [...owners.entries()].filter(([, u]) => u === user.id).map(([e]) => e);
  return {
    envs: names.sort().map((name) => ({ name, mine: owners.get(name) === user.id, owner: owners.get(name) ? (deps.userName(owners.get(name)!) ?? null) : null })),
  };
}

/** The cookie routes for planning and running cards (mounted into /api/boards). */
export function planRoutes(deps: PlanDeps = defaultPlanDeps): BoardRoutes {
  return (api: Hono<AuthEnv>, store: BoardStore) => {
    const actions = planActions(deps, store);

    /** Environments the signed-in user may start the card's thread in. */
    defineRoutes(api).get("/items/:id/targets", allow("user"), async (c) => {
      await store.getItem(c.req.param("id"));
      return c.json(startTargets(deps, c.get("user")));
    });

    defineRoutes(api).get("/:key/models", allow("user"), async (c) => {
      await store.boardIdOf(c.req.param("key"));
      return c.json(await actions.models(c.get("user"), c.req.query("env") ?? ""));
    });
    defineRoutes(api).get("/items/:id/projects", allow("user"), async (c) => c.json(await actions.projects(c.get("user"), c.req.query("env") ?? "", c.req.param("id"))));
    defineRoutes(api).post("/items/:id/clone", allow("user"), async (c) => c.json(await actions.cloneForCard(c.get("user"), parse(z.object({ env: z.string().min(1).max(100) }), await json(c)).env, c.req.param("id"))));
    defineRoutes(api).post("/items/:id/plan", allow("user"), async (c) => c.json(await actions.start("plan", c.get("user"), c.req.param("id"), parse(startSchema, await json(c)))));
    defineRoutes(api).post("/items/:id/run", allow("user"), async (c) => c.json(await actions.start("run", c.get("user"), c.req.param("id"), parse(startSchema, await json(c)))));
    defineRoutes(api).post("/items/:id/plan/feedback", allow("user"), async (c) => c.json(await actions.feedback(c.get("user"), c.req.param("id"), parse(feedbackSchema, await json(c)).text)));
    defineRoutes(api).post("/items/:id/implement", allow("user"), async (c) => c.json(await actions.implement(c.get("user"), c.req.param("id"), parse(implementSchema, await json(c)))));
  };
}

export type { LinkRow };
