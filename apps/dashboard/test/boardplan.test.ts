import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "../server/auth";
import { decide, MANUAL_GRACE_MS } from "../server/boardauto";
import type { PlanDeps } from "../server/boardplan";
import { branchFor, feedbackPrompt, freeBranch, implementPrompt, planPrompt, runPrompt } from "../server/boardprompts";
import type { BoardDeps } from "../server/boards";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import { makeModelCatalogs } from "../server/threadmodels";
import { DEFAULT_AUTOMATION, type BoardDetail, type BoardItem, type BoardItemDetail } from "../server/shared/boards";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boardplan-"));
let db: Db;
let U: typeof import("../server/users");
let B: typeof import("../server/boards");
let P: typeof import("../server/boardplan");
let E: typeof import("../server/boards-env");
let S: typeof import("../server/boards-sync");
let app: Hono;
let envApp: Hono;
let deps: BoardDeps;
let planDeps: PlanDeps;
let admin: import("../server/users").UserRow;
let alice: typeof admin;
let bob: typeof admin;
let now: number;
let fetcher: ReturnType<typeof vi.fn>;
let created: ReturnType<typeof vi.fn>;
let sent: ReturnType<typeof vi.fn>;
let configured: ReturnType<typeof vi.fn>;
let capabilities: ReturnType<typeof vi.fn>;
let cloned: ReturnType<typeof vi.fn>;
let localBranches: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  B = await import("../server/boards");
  P = await import("../server/boardplan");
  E = await import("../server/boards-env");
  S = await import("../server/boards-sync");
}, 60_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log;");
  now = 1_800_000_000_000;
  admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  bob = await U.users.create({ username: "bob", displayName: "Bob", password: "password-1", role: "user" }, admin.id);
  await U.owners.set("alice-env", alice.id, admin.id);
  await U.owners.set("bob-env", bob.id, admin.id);
  fetcher = vi.fn();
  deps = {
    db: () => db,
    directory: U.directory,
    streams: new BoardStreams(),
    giteaServers: () => [{ url: "https://git.example.com", token: "tok", updatedAt: 0, isDefault: true }],
    fetcher: fetcher as unknown as BoardDeps["fetcher"],
    now: () => now,
  };
  created = vi.fn(async () => ({ threadId: "thread-1", projectId: "proj-1", runId: "run-1", url: "https://alice-env.ts.net/thread-1" }));
  sent = vi.fn(async () => ({ runId: "run-2", delivery: "queued" }));
  configured = vi.fn(async () => undefined);
  capabilities = vi.fn(async () => CAPABILITIES);
  localBranches = vi.fn(async (): Promise<string[]> => []);
  cloned = vi.fn(async () => undefined);
  planDeps = {
    threads: {
      projects: async () => [
        { id: "proj-other", title: "Other", workspaceRoot: "/home/dev/workspace/other" },
        { id: "proj-1", title: "t3-manager", workspaceRoot: "/home/dev/workspace/t3-manager" },
      ],
      create: created as unknown as PlanDeps["threads"]["create"],
      send: sent as unknown as PlanDeps["threads"]["send"],
      configure: configured as unknown as NonNullable<PlanDeps["threads"]["configure"]>,
    },
    catalogs: makeModelCatalogs({ capabilities: capabilities as unknown as (env: string) => Promise<never> }),
    repoInfo: async () => ({
      "/home/dev/workspace/t3-manager": { remote: "https://git.example.com/BloxBlast/t3-manager.git", defaultRef: "origin/master", head: "master" },
      "/home/dev/workspace/other": { remote: "git@github.com:someone/else.git", defaultRef: "origin/main", head: "main" },
    }),
    localBranches: localBranches as unknown as NonNullable<PlanDeps["localBranches"]>,
    envOwners: () => U.directory.owners(),
    userName: (id) => U.directory.user(id)?.displayName,
    defaultGiteaServer: () => "https://git.example.com",
    assertUnblocked: async (id, force) => (await import("../server/boards-extra")).assertUnblocked(db, id, force),
    cloneRepo: cloned as unknown as NonNullable<PlanDeps["cloneRepo"]>,
  };
  (planDeps.threads as PlanDeps["threads"]).createProject = async (_env, input) => ({ id: "proj-new", title: input.title, workspaceRoot: input.workspaceRoot });
  const { api } = B.createBoardsApi(deps, {}, [P.planRoutes(planDeps)]);
  const wrap = new Hono<AuthEnv>();
  wrap.use("*", async (c, next) => {
    const id = c.req.header("x-user") ?? alice.id;
    const u = [admin, alice, bob].find((x) => x.id === id)!;
    c.set("user", { id: u.id, role: u.role } as AuthEnv["Variables"]["user"]);
    await next();
  });
  wrap.route("/", api);
  app = wrap as unknown as Hono;
  envApp = E.createEnvBoardsApi({
    board: deps,
    directory: U.directory,
    envKeys: () => ["alice-env", "bob-env"].map((env) => ({ env, key: `key-${env}` })),
  }) as unknown as Hono;
  await req("POST", "/", { key: "T3M", title: "T3 Manager" }, admin.id);
});

/** What orchestrator_capabilities answers (trimmed): Claude with effort and fast mode, Codex with reasoningEffort. */
const CAPABILITIES = {
  providers: [
    {
      providerInstanceId: "claudeAgent",
      driverKind: "claudeAgent",
      displayName: "Claude",
      models: [
        { id: "claude-opus-5-5", options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "high" }, { id: "fastMode", values: [false, true] }] },
        { id: "claude-haiku-5-5", options: [] },
      ],
      constraints: [],
    },
    { providerInstanceId: "codex", driverKind: "codex", displayName: "Codex", models: [{ id: "gpt-6.1", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"] }] }], constraints: [] },
  ],
};
const OPUS_MAX = { provider: "claudeAgent", model: "claude-opus-5-5", effort: "max", fastMode: false };
const CODEX_MED = { provider: "codex", model: "gpt-6.1", effort: "medium", fastMode: false };

async function req<T = unknown>(method: string, url: string, body?: unknown, user = alice.id): Promise<{ status: number; body: T }> {
  const r = await app.request(url, { method, headers: { "x-user": user, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as T };
}
async function envReq<T = unknown>(method: string, url: string, body?: unknown, env = "alice-env", key = `key-${env}`): Promise<{ status: number; body: T }> {
  const r = await envApp.request(url, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as T };
}
async function newItem(title = "Usage banner", extra: Record<string, unknown> = {}): Promise<BoardItem> {
  return (await req<BoardItem>("POST", "/T3M/items", { title, body: "Show a banner at 80%.", repo: "BloxBlast/t3-manager", ...extra })).body;
}
const detail = async (id: string) => (await req<BoardItemDetail>("GET", `/items/${id}`)).body;
async function category(id: string): Promise<string> {
  const b = (await req<BoardDetail>("GET", "/T3M")).body;
  const item = b.items.find((i) => i.id === id)!;
  return b.statuses.find((s) => s.id === item.statusId)!.category;
}
function snap(over: Record<string, unknown> = {}) {
  return { threadId: "thread-1", title: "T3M-1: Usage banner", mode: "plan", state: "idle", plan: null, pullRequests: [], ...over };
}
const sync = (...threads: Record<string, unknown>[]) => envReq<{ applied: number }>("POST", "/links/sync", { threads });
async function planned(): Promise<BoardItem> {
  const item = await newItem();
  expect((await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1" })).status).toBe(200);
  return item;
}

describe("automation rules", () => {
  const ctx = { category: "todo" as const, manualMoveAt: null, now: 1_000_000 };
  it("never moves a card for planning", () => {
    expect(decide({ kind: "run", mode: "plan" }, DEFAULT_AUTOMATION, ctx)).toBeNull();
    expect(decide({ kind: "run", mode: "default" }, DEFAULT_AUTOMATION, ctx)?.to).toBe("in_progress");
    expect(decide({ kind: "run", mode: "default" }, DEFAULT_AUTOMATION, { ...ctx, category: "review" })).toBeNull();
  });
  it("follows the pull request", () => {
    expect(decide({ kind: "pr", state: "open" }, DEFAULT_AUTOMATION, { ...ctx, category: "in_progress" })?.to).toBe("review");
    expect(decide({ kind: "pr", state: "open" }, DEFAULT_AUTOMATION, { ...ctx, category: "done" })).toBeNull();
    expect(decide({ kind: "pr", state: "merged" }, DEFAULT_AUTOMATION, { ...ctx, category: "review" })?.to).toBe("done");
    expect(decide({ kind: "pr", state: "closed" }, DEFAULT_AUTOMATION, { ...ctx, category: "review" })?.to).toBe("in_progress");
    expect(decide({ kind: "pr", state: "closed" }, DEFAULT_AUTOMATION, { ...ctx, category: "done" })).toBeNull();
  });
  it("settles to done only when switched on and there's no PR", () => {
    const e = { kind: "settled", hasOpenPr: false, hasMergedPr: false } as const;
    expect(decide(e, DEFAULT_AUTOMATION, ctx)).toBeNull();
    expect(decide(e, { ...DEFAULT_AUTOMATION, settledToDone: true }, ctx)?.to).toBe("done");
    expect(decide({ ...e, hasOpenPr: true }, { ...DEFAULT_AUTOMATION, settledToDone: true }, ctx)).toBeNull();
  });
  it("respects switched-off rules and a recent manual move", () => {
    expect(decide({ kind: "pr", state: "merged" }, { ...DEFAULT_AUTOMATION, mergedToDone: false }, ctx)).toBeNull();
    expect(decide({ kind: "pr", state: "merged" }, DEFAULT_AUTOMATION, { ...ctx, manualMoveAt: ctx.now - MANUAL_GRACE_MS + 1 })).toBeNull();
    expect(decide({ kind: "pr", state: "merged" }, DEFAULT_AUTOMATION, { ...ctx, manualMoveAt: ctx.now - MANUAL_GRACE_MS })?.to).toBe("done");
  });
});

describe("prompts", () => {
  const card = { ref: "T3M-12", title: "Usage banner", body: "Show it at 80%.", repo: "BloxBlast/t3-manager", links: [] };
  it("always say one thread, one branch, one PR", () => {
    for (const p of [planPrompt(card), implementPrompt(card, 2)]) {
      expect(p).toContain("exactly one pull request");
      expect(p).toMatch(/don't delegate parts of it to other threads/i);
    }
    expect(planPrompt(card)).toContain("plan mode");
    expect(implementPrompt(card, 2)).toContain("Implement the approved plan for T3M-12 in this thread, on this branch, as one PR.");
    expect(feedbackPrompt(card, 2, "Use SSE")).toContain("Changes requested to plan v2");
  });
  it("mention the review bot only when it audits the board", () => {
    expect(implementPrompt(card, 2)).not.toContain("T3-Review-Fix");
    expect(runPrompt({ ...card, body: "", repo: null, links: [] })).not.toContain("T3-Review-Fix");
    for (const p of [implementPrompt(card, 2, { name: "Auditor" }), runPrompt({ ...card, body: "", repo: null, links: [] }, { name: "Auditor" })]) {
      expect(p).toContain("After you open the PR, Auditor audits it from another thread.");
      expect(p).toContain("`T3-Review-Fix:`");
      expect(p).toContain("Run `git pull --rebase` before every push.");
    }
  });

  it("names branches after the card", () => {
    expect(branchFor("T3M-12", "Show usage-limit warnings in the T3 Code composer!")).toBe("t3m-12-show-usage-limit-warnings-in-the-t3-code");
    expect(branchFor("T3M-3", "!!!")).toBe("t3m-3");
  });
  it("picks the first free branch name", () => {
    expect(freeBranch("t3m-1-a", [])).toBe("t3m-1-a");
    expect(freeBranch("t3m-1-a", ["t3m-1-ab", "t3m-1-a-x"])).toBe("t3m-1-a");
    expect(freeBranch("t3m-1-a", ["t3m-1-a"])).toBe("t3m-1-a-2");
    expect(freeBranch("t3m-1-a", ["t3m-1-a", "t3m-1-a-2"])).toBe("t3m-1-a-3");
    expect(freeBranch("t3m-1-a", ["t3m-1-a", "t3m-1-a-3"])).toBe("t3m-1-a-2");
  });
  it("lists a checkout's branches by exact name, even when a tag has the same name", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-branches-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { encoding: "utf8" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "first");
    for (const b of ["t3m-1-a", "t3m-1-a-2", "t3m-2-other"]) git("branch", b);
    git("tag", "t3m-1-a");
    const out = execFileSync("sh", ["-c", P.LOCAL_BRANCHES_SCRIPT, "sh", dir, "t3m-1-a"], { encoding: "utf8" });
    expect(out.split("\n").filter(Boolean).sort()).toEqual(["t3m-1-a", "t3m-1-a-2"]);
  });
  it("finds origin's default branch, even in a checkout without origin/HEAD", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "t3m-repoinfo-"));
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8" });
    const bare = (name: string, branch: string) => {
      const dir = path.join(tmp, `${name}.git`);
      execFileSync("git", ["init", "-q", "--bare", `--initial-branch=${branch}`, dir]);
      return dir;
    };
    /** Like a T3 project: git init and a first commit, a remote added later. */
    const initRepo = (name: string, branch: string) => {
      const dir = path.join(tmp, name);
      execFileSync("git", ["init", "-q", `--initial-branch=${branch}`, dir]);
      git(dir, "commit", "-q", "--allow-empty", "-m", "Initial commit");
      return dir;
    };
    const info = (...roots: string[]) => P.parseRepoInfo(execFileSync("sh", ["-c", P.REPO_INFO_SCRIPT, "sh", ...roots], { encoding: "utf8" }));

    // A real clone has origin/HEAD.
    const trunk = bare("trunk", "trunk");
    const seed = initRepo("seed", "trunk");
    git(seed, "remote", "add", "origin", trunk);
    git(seed, "push", "-q", "origin", "trunk");
    const cloned = path.join(tmp, "cloned");
    execFileSync("git", ["clone", "-q", trunk, cloned]);

    // Pushed without -u and never fetched: no origin/HEAD, no upstream (the TGP-2 case).
    const pushed = (name: string, branch: string) => {
      const dir = initRepo(name, branch);
      git(dir, "remote", "add", "origin", bare(`${name}-remote`, branch));
      git(dir, "push", "-q", "origin", branch);
      return dir;
    };
    const onMain = pushed("on-main", "main");
    const onMaster = pushed("on-master", "master");
    const onDevelop = pushed("on-develop", "develop");
    // A remote that was never pushed to or fetched, and no remote at all.
    const unpublished = initRepo("unpublished", "main");
    git(unpublished, "remote", "add", "origin", bare("unpublished-remote", "main"));
    const local = initRepo("local", "main");

    const r = info(cloned, onMain, onMaster, onDevelop, unpublished, local);
    expect(r[cloned]).toEqual({ remote: trunk, defaultRef: "origin/trunk", head: "trunk" });
    expect(r[onMain]).toMatchObject({ defaultRef: "origin/main", head: "main" });
    expect(r[onMaster]).toMatchObject({ defaultRef: "origin/master", head: "master" });
    expect(r[onDevelop]).toMatchObject({ defaultRef: "origin/develop", head: "develop" });
    expect(r[unpublished]).toMatchObject({ defaultRef: null, head: "main" });
    expect(r[local]).toEqual({ remote: null, defaultRef: null, head: "main" });

    // origin/main wins over the checked-out branch: a project root on a feature branch still starts cards from main.
    git(onMain, "checkout", "-q", "-b", "feature");
    git(onMain, "push", "-q", "origin", "feature");
    expect(info(onMain)[onMain]).toMatchObject({ defaultRef: "origin/main", head: "feature" });
  }, 30_000);
  it("parses repository info", () => {
    expect(P.parseRepoInfo("/a\thttps://x/o/r.git\torigin/main\tmain\n/b\t\t\tHEAD\n")).toEqual({
      "/a": { remote: "https://x/o/r.git", defaultRef: "origin/main", head: "main" },
      "/b": { remote: null, defaultRef: null, head: null },
    });
  });
});

describe("plan → implement", () => {
  it("lists the matching project first, with the prompts", async () => {
    const item = await newItem();
    const r = await req<{ projects: { id: string; matches: boolean }[]; prompts: { plan: string } }>("GET", `/items/${item.id}/projects?env=alice-env`);
    expect(r.body.projects.map((p) => [p.id, p.matches])).toEqual([["proj-1", true], ["proj-other", false]]);
    expect(r.body.prompts.plan).toContain("T3M-1");
    expect((await req("GET", `/items/${item.id}/projects?env=bob-env`)).status).toBe(404);
    const targets = await req<{ envs: { name: string }[] }>("GET", `/items/${item.id}/targets`);
    expect(targets.body.envs.map((e) => e.name)).toEqual(["alice-env"]);
  });

  it("starts the card's thread in plan mode on its own branch", async () => {
    const item = await planned();
    expect(created).toHaveBeenCalledWith("alice-env", expect.objectContaining({
      projectId: "proj-1",
      interactionMode: "plan",
      worktree: { baseRef: "origin/master", startFromOrigin: true, branch: "t3m-1-usage-banner" },
      title: "T3M-1: Usage banner",
    }));
    const d = await detail(item.id);
    expect(d.plan.state).toBe("planning");
    expect(localBranches).toHaveBeenCalledWith("alice-env", "/home/dev/workspace/t3-manager", "t3m-1-usage-banner");
    expect(d.activity.find((a) => a.kind === "run")?.data).toMatchObject({ branch: "t3m-1-usage-banner", base: "origin/master" });
    expect(d.links).toEqual([expect.objectContaining({ kind: "thread", primary: true, env: "alice-env", threadId: "thread-1", mode: "plan", state: "running" })]);
    expect(await category(item.id)).toBe("todo");
    // One thread per card.
    expect((await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1" })).status).toBe(409);
    // Only in environments you may use.
    const other = await newItem("Other");
    expect((await req("POST", `/items/${other.id}/plan`, { env: "bob-env", projectId: "proj-1" })).status).toBe(404);
  });

  it("won't start a card that waits for an unfinished card, unless forced", async () => {
    const first = await newItem("Schema");
    const second = await newItem("API");
    await db.query("INSERT INTO board_item_deps (item_id, blocked_by, created_at) VALUES ($1, $2, 0)", [second.id, first.id]);
    const refused = await req<{ error: string }>("POST", `/items/${second.id}/run`, { env: "alice-env", projectId: "proj-1" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/blocked by T3M-1/);
    expect((await req("POST", `/items/${second.id}/run`, { env: "alice-env", projectId: "proj-1", force: true })).status).toBe(200);
  });

  it("clones the card's repository into the environment as a new project", async () => {
    const item = await newItem("Clone me", { repo: "BloxBlast/new-plugin" });
    const r = await req<{ project: { id: string; workspaceRoot: string } }>("POST", `/items/${item.id}/clone`, { env: "alice-env" });
    expect(r.status).toBe(200);
    expect(cloned).toHaveBeenCalledWith("alice-env", "https://git.example.com/BloxBlast/new-plugin.git", "new-plugin");
    expect(r.body.project).toMatchObject({ id: "proj-new", workspaceRoot: "/home/dev/workspace/new-plugin" });
    expect((await req("POST", `/items/${item.id}/clone`, { env: "bob-env" })).status).toBe(404);
  });

  it("starts on the next free branch when the card's branch already exists", async () => {
    const plan = async (taken: string[]) => {
      localBranches.mockResolvedValueOnce(taken);
      const item = await newItem();
      expect((await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1" })).status).toBe(200);
      return item;
    };
    // A second Plan after the first thread made t3m-N-usage-banner.
    const second = await plan(["t3m-1-usage-banner", "t3m-1-usage-banner-x"]);
    expect(created).toHaveBeenLastCalledWith("alice-env", expect.objectContaining({ worktree: { baseRef: "origin/master", startFromOrigin: true, branch: "t3m-1-usage-banner-2" } }));
    expect((await detail(second.id)).activity.find((a) => a.kind === "run")?.data).toMatchObject({ branch: "t3m-1-usage-banner-2" });
    // And a third, with -2 taken too.
    await plan(["t3m-2-usage-banner", "t3m-2-usage-banner-2"]);
    expect(created).toHaveBeenLastCalledWith("alice-env", expect.objectContaining({ worktree: expect.objectContaining({ branch: "t3m-2-usage-banner-3" }) }));
    // Branches that can't be listed: the plain name, as before.
    localBranches.mockRejectedValueOnce(new Error("not a git repository"));
    const item = await newItem();
    expect((await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1" })).status).toBe(200);
    expect(created).toHaveBeenLastCalledWith("alice-env", expect.objectContaining({ worktree: expect.objectContaining({ branch: "t3m-3-usage-banner" }) }));
  });

  it("saves the plan, revises it in the same thread, then implements it there", async () => {
    const item = await planned();
    expect((await envReq<{ threadIds: string[] }>("GET", "/links")).body.threadIds).toEqual(["thread-1"]);
    expect((await sync(snap({ state: "running" }))).body.applied).toBe(1);
    await sync(snap({ plan: { id: "plan-a", markdown: "# Plan A" } }));
    let d = await detail(item.id);
    expect(d.plan).toMatchObject({ state: "ready", version: 1, stale: false });
    expect(d.planMd).toBe("# Plan A");
    expect(d.activity.filter((a) => a.kind === "plan").map((a) => a.actor)).toEqual([expect.objectContaining({ kind: "agent", env: "alice-env", name: "Alice" })]);
    // Re-sent: no new version.
    await sync(snap({ plan: { id: "plan-a", markdown: "# Plan A" } }));
    expect((await detail(item.id)).plan.version).toBe(1);

    const fb = await req<BoardItem>("POST", `/items/${item.id}/plan/feedback`, { text: "Use SSE, not polling" });
    expect(fb.status).toBe(200);
    expect(fb.body.plan.state).toBe("revising");
    expect(sent).toHaveBeenLastCalledWith("alice-env", "thread-1", expect.objectContaining({ interactionMode: "plan", message: expect.stringContaining("Use SSE, not polling") }));

    await sync(snap({ plan: { id: "plan-b", markdown: "# Plan B" } }));
    d = await detail(item.id);
    expect(d.plan).toMatchObject({ state: "ready", version: 2 });
    expect(d.planMd).toBe("# Plan B");

    const impl = await req<BoardItem>("POST", `/items/${item.id}/implement`);
    expect(impl.status).toBe(200);
    expect(impl.body.plan.state).toBe("approved");
    expect(sent).toHaveBeenLastCalledWith("alice-env", "thread-1", expect.objectContaining({ interactionMode: "default", message: expect.stringContaining("as one PR") }));
    expect(await category(item.id)).toBe("in_progress");
    expect((await req("POST", `/items/${item.id}/implement`)).status).toBe(409);
    expect((await req("POST", `/items/${item.id}/plan/feedback`, { text: "late" })).status).toBe(409);
    // Bob can't steer Alice's thread.
    expect((await req("POST", `/items/${item.id}/plan/feedback`, { text: "x" }, bob.id)).status).toBe(404);
  });

  it("follows T3 Code's own Implement, and flags a description edited after the plan", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "plan-a", markdown: "# A" } }));
    const d = await detail(item.id);
    await req("PATCH", `/items/${item.id}`, { version: d.version, body: "Something else now" });
    expect((await detail(item.id)).plan.stale).toBe(true);
    await sync(snap({ mode: "default", state: "running", plan: { id: "plan-a", markdown: "# A" } }));
    const after = await detail(item.id);
    expect(after.plan.state).toBe("approved");
    expect(after.activity.at(-2)).toMatchObject({ kind: "implement", data: { via: "T3 Code" } });
    expect(await category(item.id)).toBe("in_progress");
  });

  it("takes the long plan id of a thread the board launched, and implementing it in T3 Code moves the card", async () => {
    // T3 Code's plan ids embed the thread id twice-encoded; board threads are "mcp:launch:<64 hex>", so
    // their plan ids run past 200 characters (TM-1's was 266).
    const tid = `mcp:launch:${"7".repeat(64)}`;
    const enc = encodeURIComponent(tid);
    const planId = `plan:thread:${enc}:provider:claudeAgent:run:${encodeURIComponent(`run:thread:${enc}:ordinal:1`)}:2b441459-6ea9-4f8b-a09b-bfd17248c818`;
    expect(planId.length).toBeGreaterThan(200);
    const item = await planned();
    // The first snapshot that gets through: the plan finished and T3 Code's Implement already ran.
    // The link never left "running" (it was written that way at launch).
    const r = await envReq<{ applied: number; rejected: unknown[] }>("POST", "/links/sync", {
      threads: [snap({ mode: "default", state: "running", plan: { id: planId, markdown: "# Long" } })],
    });
    expect(r.body).toMatchObject({ applied: 1, rejected: [] });
    const d = await detail(item.id);
    expect(d.plan).toMatchObject({ state: "approved", version: 1 });
    expect(d.planMd).toBe("# Long");
    expect(await category(item.id)).toBe("in_progress");
  });

  it("approves but doesn't move the card when the thread leaves plan mode without a run", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "p", markdown: "# P" } }));
    await sync(snap({ mode: "default", state: "idle", plan: { id: "p", markdown: "# P" } }));
    expect((await detail(item.id)).plan.state).toBe("approved");
    expect(await category(item.id)).toBe("todo");
  });

  it("treats the plan of a thread that made its card after Implement as approved", async () => {
    // TM-13: the thread planned, Implement ran in T3 Code, then the thread created its card and linked itself.
    const item = await newItem();
    await B.createBoardStore(deps).attachThread(item.id, "alice-env", "thread-1", "Thread", { kind: "user", userId: alice.id });
    await sync(snap({ mode: "default", state: "running", plan: { id: "p", markdown: "# P" } }));
    const d = await detail(item.id);
    expect(d.plan).toMatchObject({ state: "approved", version: 1 });
    expect(d.activity.some((a) => a.kind === "implement")).toBe(true);
    // A card already stuck on "ready" with its thread implementing is put right by the next snapshot.
    await deps.db().query("UPDATE board_items SET plan_state = 'ready' WHERE id = $1", [item.id]);
    await sync(snap({ mode: "default", state: "running", plan: { id: "p", markdown: "# P" } }));
    expect((await detail(item.id)).plan.state).toBe("approved");
    // A plan finished in plan mode still waits for a person.
    const other = await newItem("Other");
    await B.createBoardStore(deps).attachThread(other.id, "alice-env", "thread-2", "Thread", { kind: "user", userId: alice.id });
    await sync(snap({ threadId: "thread-2", mode: "plan", plan: { id: "q", markdown: "# Q" } }));
    expect((await detail(other.id)).plan.state).toBe("ready");
  });

  it("moves through review to done with the thread's PR, and warns about a second one", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "p", markdown: "# P" } }));
    await req("POST", `/items/${item.id}/implement`);
    const pr = "https://git.example.com/BloxBlast/t3-manager/pulls/44";
    await sync(snap({ mode: "default", state: "running", pullRequests: [{ url: pr, state: "open" }] }));
    expect(await category(item.id)).toBe("review");
    let d = await detail(item.id);
    expect(d.links.find((l) => l.kind === "pull_request")).toMatchObject({ url: pr, state: "open" });
    await sync(snap({ mode: "default", pullRequests: [{ url: pr, state: "open" }, { url: `${pr.slice(0, -2)}45`, state: "open" }] }));
    expect((await detail(item.id)).warnings).toEqual(["2 PRs linked, expected one"]);
    await sync(snap({ mode: "default", state: "settled", pullRequests: [{ url: pr, state: "merged" }, { url: `${pr.slice(0, -2)}45`, state: "closed" }] }));
    expect(await category(item.id)).toBe("done");
    d = await detail(item.id);
    expect(d.warnings).toEqual([]);
    expect(d.activity.filter((a) => a.kind === "status_change").map((a) => [a.actor.kind, a.data.reason])).toEqual([
      ["system", "implementation started"], ["system", "PR opened"], ["system", "PR merged"],
    ]);
  });

  it("runs without a plan, moving the card to In progress right away", async () => {
    const item = await newItem();
    const r = await req<BoardItem>("POST", `/items/${item.id}/run`, { env: "alice-env", projectId: "proj-1" });
    expect(r.status).toBe(200);
    expect(created).toHaveBeenLastCalledWith("alice-env", expect.objectContaining({ interactionMode: "default" }));
    expect(r.body.plan.state).toBe("none");
    expect(await category(item.id)).toBe("in_progress");
  });

  it("leaves a card someone just moved by hand alone", async () => {
    const item = await planned();
    const b = (await req<BoardDetail>("GET", "/T3M")).body;
    await req("PATCH", `/items/${item.id}`, { statusId: b.statuses.find((s) => s.category === "todo")!.id, move: { afterId: null } });
    await req("PATCH", `/items/${item.id}`, { statusId: b.statuses.find((s) => s.category === "in_progress")!.id });
    await sync(snap({ mode: "default", pullRequests: [{ url: "https://git.example.com/a/b/pulls/1", state: "open" }] }));
    expect(await category(item.id)).toBe("in_progress");
    now += MANUAL_GRACE_MS;
    await sync(snap({ mode: "default", pullRequests: [{ url: "https://git.example.com/a/b/pulls/1", state: "merged" }] }));
    expect(await category(item.id)).toBe("done");
  });
});

describe("models", () => {
  it("starts with the board's defaults, which only admins set", async () => {
    expect((await req("PATCH", "/T3M", { threadModels: { plan: OPUS_MAX } })).status).toBe(403);
    const saved = await req<BoardDetail>("PATCH", "/T3M", { threadModels: { plan: OPUS_MAX, implement: CODEX_MED } }, admin.id);
    expect(saved.status).toBe(200);
    expect(saved.body.threadModels).toEqual({ plan: OPUS_MAX, implement: CODEX_MED });
    // A side left out keeps its value; null clears it.
    await req("PATCH", "/T3M", { threadModels: { implement: null } }, admin.id);
    expect((await req<BoardDetail>("GET", "/T3M")).body.threadModels).toEqual({ plan: OPUS_MAX, implement: null });
    await req("PATCH", "/T3M", { threadModels: { implement: CODEX_MED } }, admin.id);

    const item = await newItem();
    const projects = await req<{ threadModels: unknown }>("GET", `/items/${item.id}/projects?env=alice-env`);
    expect(projects.body.threadModels).toEqual({ plan: OPUS_MAX, implement: CODEX_MED });
    expect((await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1" })).status).toBe(200);
    expect(created).toHaveBeenLastCalledWith(
      "alice-env",
      expect.objectContaining({ model: { provider: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "max" }] } }),
    );
    const link = (await detail(item.id)).links.find((l) => l.kind === "thread")!;
    expect(link.models).toEqual({ plan: OPUS_MAX, implement: CODEX_MED });
    const run = (await detail(item.id)).activity.find((a) => a.kind === "run")!;
    expect(run.data.model).toBe("claude-opus-5-5 · max");
  });

  it("refuses bad model ids", async () => {
    const bad = await req("PATCH", "/T3M", { threadModels: { plan: { ...OPUS_MAX, model: "opus; rm -rf /" } } }, admin.id);
    expect(bad.status).toBe(400);
    const item = await newItem();
    expect((await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1", models: { plan: { ...OPUS_MAX, provider: "" } } })).status).toBe(400);
    expect((await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1", models: { plan: { ...OPUS_MAX, effort: "MAX!" } } })).status).toBe(400);
  });

  it("takes the start dialog's choice over the board's, and leaves an environment default alone", async () => {
    await req("PATCH", "/T3M", { threadModels: { plan: OPUS_MAX, implement: CODEX_MED } }, admin.id);
    const item = await newItem();
    await req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1", models: { plan: null } });
    expect(created.mock.lastCall![1]).not.toHaveProperty("model");
    expect((await detail(item.id)).links[0].models).toEqual({ plan: null, implement: CODEX_MED });

    // Run without plan runs on the implement model and remembers no planning one.
    const other = await newItem("Second");
    await req("POST", `/items/${other.id}/run`, { env: "alice-env", projectId: "proj-1", models: { plan: OPUS_MAX, implement: { ...CODEX_MED, effort: "xhigh" } } });
    // gpt-6.1 offers no "xhigh": the effort is dropped rather than failing the launch.
    expect(created).toHaveBeenLastCalledWith("alice-env", expect.objectContaining({ model: { provider: "codex", model: "gpt-6.1" } }));
    expect((await detail(other.id)).links[0].models).toEqual({ plan: null, implement: { ...CODEX_MED, effort: "xhigh" } });
  });

  it("switches to the implement model before implementing, only when it differs", async () => {
    await req("PATCH", "/T3M", { threadModels: { plan: OPUS_MAX, implement: CODEX_MED } }, admin.id);
    const item = await planned();
    await sync(snap({ plan: { id: "plan-a", markdown: "# Plan A" } }));
    const impl = await req<BoardItem>("POST", `/items/${item.id}/implement`, {});
    expect(impl.status).toBe(200);
    expect(configured).toHaveBeenCalledWith("alice-env", "thread-1", { provider: "codex", model: "gpt-6.1", options: [{ id: "reasoningEffort", value: "medium" }] });
    expect(configured.mock.invocationCallOrder[0]).toBeLessThan(sent.mock.invocationCallOrder.at(-1)!);
    expect((await detail(item.id)).activity.find((a) => a.kind === "implement")!.data.model).toBe("gpt-6.1 · medium");

  });

  it("doesn't switch when planning and implementing use the same model", async () => {
    await req("PATCH", "/T3M", { threadModels: { plan: OPUS_MAX, implement: OPUS_MAX } }, admin.id);
    const item = await planned();
    expect((await detail(item.id)).links[0].models).toEqual({ plan: OPUS_MAX, implement: OPUS_MAX });
    await sync(snap({ plan: { id: "plan-a", markdown: "# Plan A" } }));
    expect((await req("POST", `/items/${item.id}/implement`)).status).toBe(200);
    expect(configured).not.toHaveBeenCalled();
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("implements with a model picked at Implement, and stops without sending when the switch fails", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "plan-a", markdown: "# Plan A" } }));
    configured.mockRejectedValueOnce(new Error("Model gpt-6.1 is not advertised"));
    const failed = await req<{ error: string }>("POST", `/items/${item.id}/implement`, { implement: CODEX_MED });
    expect(failed.status).toBe(422);
    expect(JSON.stringify(failed.body)).toContain("Couldn't switch T3M-1's thread to gpt-6.1 · medium");
    expect(sent).not.toHaveBeenCalled();
    expect((await detail(item.id)).plan.state).toBe("ready");

    const ok = await req<BoardItem>("POST", `/items/${item.id}/implement`, { implement: CODEX_MED });
    expect(ok.status).toBe(200);
    expect(sent).toHaveBeenCalledTimes(1);
    expect((await detail(item.id)).links[0].models).toEqual({ plan: null, implement: CODEX_MED });
  });

  it("keeps the thread's model when nothing is chosen for implementing", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "plan-a", markdown: "# Plan A" } }));
    expect((await req("POST", `/items/${item.id}/implement`)).status).toBe(200);
    expect(configured).not.toHaveBeenCalled();
  });

  it("lists an environment's models for those who may use it", async () => {
    const r = await req<{ providers: { id: string; models: { id: string; efforts: string[]; fastMode: boolean }[] }[] }>("GET", "/T3M/models?env=alice-env");
    expect(r.status).toBe(200);
    expect(r.body.providers.map((p) => p.id)).toEqual(["claudeAgent", "codex"]);
    expect(r.body.providers[0].models[0]).toMatchObject({ id: "claude-opus-5-5", efforts: ["low", "medium", "high", "xhigh", "max"], effortDefault: "high", fastMode: true });
    expect((await req("GET", "/T3M/models?env=bob-env")).status).toBe(404);
    expect((await req("GET", "/NOPE/models?env=alice-env")).status).toBe(404);
    // Cached for a minute per environment.
    await req("GET", "/T3M/models?env=alice-env");
    expect(capabilities).toHaveBeenCalledTimes(1);
  });

  it("answers an unreachable environment with an error the pickers fall back on", async () => {
    capabilities.mockRejectedValueOnce(new Error("T3 Code isn't answering"));
    const r = await req<{ providers: unknown[]; error: string }>("GET", "/T3M/models?env=alice-env");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ providers: [], error: "T3 Code isn't answering" });
  });
});

describe("environment API", () => {
  it("needs the environment's key and an active owner, and only sees its own threads", async () => {
    expect((await envReq("GET", "/links", undefined, "alice-env", "wrong")).status).toBe(401);
    await planned();
    expect((await envReq<{ threadIds: string[] }>("GET", "/links", undefined, "bob-env")).body.threadIds).toEqual([]);
    expect((await envReq<{ applied: number }>("POST", "/links/sync", { threads: [snap()] }, "bob-env")).body.applied).toBe(0);
    await U.users.update(alice.id, { disabled: true }, admin.id);
    expect((await envReq("GET", "/links")).status).toBe(403);
  });

  it("links one PR reported under two addresses once, and ignores addresses that aren't web links", async () => {
    const item = await planned();
    const r = await sync(
      snap({
        mode: "default",
        pullRequests: [
          { url: "https://git.example.com/BloxBlast/t3-manager/pull/44", state: "open" },
          { url: "https://git.example.com/BloxBlast/t3-manager/pulls/44", state: "open" },
          { url: "javascript:alert(1)", state: "open" },
        ],
      }),
    );
    expect(r.status).toBe(200);
    expect(r.body.applied).toBe(1);
    const prs = (await detail(item.id)).links.filter((l) => l.kind === "pull_request");
    expect(prs.map((l) => l.url)).toEqual(["https://git.example.com/BloxBlast/t3-manager/pulls/44"]);
  });

  it("applies the other snapshots when one card can't take its own", async () => {
    const first = await planned();
    const second = await newItem("Second");
    created.mockResolvedValueOnce({ threadId: "thread-2", projectId: "proj-1", runId: "run-2", url: "https://t3.example/t/2" });
    expect((await req("POST", `/items/${second.id}/plan`, { env: "alice-env", projectId: "proj-1" })).status).toBe(200);
    // A card deleted after its links were read (simulated by a failing write on the first card).
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const orig = deps.db;
    let calls = 0;
    deps.db = () => {
      const real = orig();
      return { ...real, tx: (fn: Parameters<typeof real.tx>[0]) => (calls++ === 0 ? Promise.reject(new Error("boom")) : real.tx(fn)) } as typeof real;
    };
    try {
      const r = await sync(snap({ plan: { id: "p1", markdown: "# One" } }), snap({ threadId: "thread-2", plan: { id: "p2", markdown: "# Two" } }));
      expect(r.status).toBe(200);
      expect(r.body.applied).toBe(1);
    } finally {
      deps.db = orig;
      spy.mockRestore();
    }
    expect((await detail(first.id)).plan.state).toBe("planning");
    expect((await detail(second.id)).plan.state).toBe("ready");
  });

  it("marks a deleted thread without touching the plan", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "p", markdown: "# P" } }));
    await sync({ threadId: "thread-1", title: "", mode: "default", state: "deleted", plan: null, pullRequests: [] });
    const d = await detail(item.id);
    expect(d.plan.state).toBe("ready");
    expect(d.links[0]).toMatchObject({ state: "deleted", mode: "plan" });
    expect((await envReq<{ threadIds: string[] }>("GET", "/links")).body.threadIds).toEqual([]);
    expect((await req("POST", `/items/${item.id}/implement`)).status).toBe(409);
  });
});

describe("hardening", () => {
  it("sends Implement once when it's clicked twice", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "p", markdown: "# P" } }));
    sent.mockClear();
    const [a, b] = await Promise.all([req("POST", `/items/${item.id}/implement`), req("POST", `/items/${item.id}/implement`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("starts one thread when Plan is clicked twice, and the thread watches its card", async () => {
    const item = await newItem();
    created.mockClear();
    const [a, b] = await Promise.all([
      req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1" }),
      req("POST", `/items/${item.id}/plan`, { env: "alice-env", projectId: "proj-1" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(created).toHaveBeenCalledTimes(1);
    expect((await detail(item.id)).links[0]).toMatchObject({ kind: "thread", primary: true, watching: true });
  });

  it("applies the good snapshots when one in the batch is bad, and cuts long text", async () => {
    const item = await planned();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const batch = { threads: [{ threadId: "thread-x", mode: "weird" }, snap({ title: "T".repeat(900), plan: { id: "p", markdown: "# P" } })] };
    let warned: unknown[][];
    let r: { status: number; body: { applied: number; rejected: { threadId: string | null }[] } };
    try {
      r = await envReq("POST", "/links/sync", batch);
      // The reactor resends every 30 s: the same rejection is logged once.
      await envReq("POST", "/links/sync", batch);
      warned = warn.mock.calls.filter((call) => String(call[0]).includes("rejected snapshot"));
    } finally {
      warn.mockRestore();
    }
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ applied: 1, rejected: [{ threadId: "thread-x" }] });
    // Rejections are logged: the reactor doesn't act on them.
    expect(warned).toEqual([[expect.stringContaining('rejected snapshot for thread "thread-x" from alice-env: mode:')]]);
    const d = await detail(item.id);
    expect(d.plan.state).toBe("ready");
    expect(d.links[0].title).toHaveLength(500);
  });

  it("keeps an approved plan approved when a late snapshot re-sends it in plan mode", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "p", markdown: "# P" } }));
    await req("POST", `/items/${item.id}/implement`);
    await sync(snap({ plan: { id: "p", markdown: "# P, grown" } }));
    expect((await detail(item.id)).plan.state).toBe("approved");
  });

  it("doesn't make a description edit conflict because of a comment or a move", async () => {
    const item = await newItem();
    await req("POST", `/items/${item.id}/comments`, { body: "first" });
    await req("PATCH", `/items/${item.id}`, { statusId: (await req<BoardDetail>("GET", "/T3M")).body.statuses[1].id });
    const ok = await req<BoardItem>("PATCH", `/items/${item.id}`, { body: "New text", contentVersion: item.contentVersion });
    expect(ok.status).toBe(200);
    expect(ok.body.contentVersion).toBe(item.contentVersion + 1);
    const stale = await req<{ item: BoardItem }>("PATCH", `/items/${item.id}`, { body: "Older text", contentVersion: item.contentVersion });
    expect(stale.status).toBe(409);
    expect(stale.body.item.contentVersion).toBe(item.contentVersion + 1);
  });

  it("refuses duplicate status names and closes cards moved into a done status", async () => {
    const b = (await req<BoardDetail>("GET", "/T3M", undefined, admin.id)).body;
    const dup = await req<{ error: string }>("PUT", "/T3M/statuses", { statuses: [...b.statuses.map(({ id, name, color, category }) => ({ id, name, color, category })), { name: "todo", color: "gray", category: "todo" }] }, admin.id);
    expect(dup.status).toBe(400);
    const item = await newItem();
    const [todo, ...rest] = b.statuses;
    const done = rest.find((s) => s.category === "done")!;
    const r = await req("PUT", "/T3M/statuses", { statuses: rest.map(({ id, name, color, category }) => ({ id, name, color, category })), moveTo: { [todo.id]: done.id } }, admin.id);
    expect(r.status).toBe(200);
    const d = await detail(item.id);
    expect(d.closedAt).not.toBeNull();
    expect(d.activity.at(-1)).toMatchObject({ kind: "status_change", data: { to: done.name, reason: "status removed" } });
  });
});

describe("Gitea sweep", () => {
  it("moves a card whose PR was merged outside T3", async () => {
    const item = await planned();
    await sync(snap({ plan: { id: "p", markdown: "# P" } }));
    await req("POST", `/items/${item.id}/implement`);
    await sync(snap({ mode: "default", pullRequests: [{ url: "https://git.example.com/BloxBlast/t3-manager/pulls/44", state: "open" }] }));
    expect(await category(item.id)).toBe("review");
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ title: "Usage banner", state: "closed", pull_request: { merged: true } }) });
    expect(await S.sweepGitea(deps)).toEqual({ checked: 0, changed: 0 });
    now += 60_000;
    expect(await S.sweepGitea(deps)).toEqual({ checked: 1, changed: 1 });
    expect(await category(item.id)).toBe("done");
    const pr = (await detail(item.id)).links.find((l) => l.kind === "pull_request")!;
    expect(pr).toMatchObject({ state: "merged", title: "Usage banner" });
    now += 60_000;
    expect(await S.sweepGitea(deps)).toEqual({ checked: 0, changed: 0 });
  });
});
