import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BoardDeps } from "../server/boards";
import { BoardStreams } from "../server/boardstream";
import type { Db } from "../server/db";
import type { ReviewBotSettings } from "../server/shared/boards";
import type { ApiThread } from "../server/shared/types";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-boardreview-"));
let db: Db;
let U: typeof import("../server/users");
let B: typeof import("../server/boards");
let R: typeof import("../server/boardreview");
let store: import("../server/boards").BoardStore;
let runner: import("../server/boardreview").ReviewRunner;
let alice: import("../server/users").UserRow;
let cardId: string;

const SERVER = { url: "https://git.example.com", token: "tok", updatedAt: 0 };
const PR_URL = "https://git.example.com/acme/app/pulls/12";
const sha = (c: string) => c.repeat(40);

/** What the fake Gitea serves. */
let pull: { state: "open" | "closed"; merged: boolean; head: string; fork?: boolean; headRef?: string };
let compare: { sha: string; message: string; parents: string[] }[] | "missing";
let settingsNow: ReviewBotSettings;
let ciStatus: { state: string; statuses: { status: string; context: string; description: string; target_url: string }[] };
let posted: { url: string; body: unknown }[];
let now: number;
let thread: Partial<ApiThread> & { gone?: boolean };
let created: { env: string; input: Record<string, unknown> }[];
let sent: { threadId: string; message: string; mode?: string }[];
let settled: string[];
let interrupted: string[];
let shellCalls: Record<string, string>[];

const fetcher = async (url: string) => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  if (url.endsWith("/issues/12")) return ok({ title: "Banner", state: pull.state, pull_request: { merged: pull.merged } });
  if (url.endsWith("/pulls/12"))
    return ok({
      state: pull.state,
      merged: pull.merged,
      title: "Banner",
      head: { ref: pull.headRef ?? "t3m-1-banner", sha: pull.head, repo: { id: pull.fork ? 2 : 1 } },
      base: { ref: "master", repo: { id: 1, clone_url: "https://git.example.com/acme/app.git" } },
    });
  if (url.includes("/status")) return ok(ciStatus);
  if (url.includes("/compare/")) {
    if (compare === "missing") return { ok: false, status: 404, json: async () => ({}) };
    return ok({ commits: compare.map((c) => ({ sha: c.sha, commit: { message: c.message }, parents: c.parents.map((p) => ({ sha: p })) })) });
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

function apiThread(): ApiThread {
  return {
    id: "review-1",
    projectId: "p1",
    title: "Review",
    status: "idle",
    provider: null,
    model: null,
    runtimeMode: null,
    interactionMode: null,
    branch: null,
    worktreePath: null,
    latestRunId: null,
    activeRunId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    settled: false,
    archived: false,
    createdAt: "",
    updatedAt: "",
    ...thread,
  } as ApiThread;
}

beforeAll(async () => {
  const D = await import("../server/db");
  db = await D.pgliteDb();
  await D.migrate(db);
  D.useDb(db); await (await import("./helpers/settings.js")).initializeSettings(db);
  U = await import("../server/users");
  B = await import("../server/boards");
  R = await import("../server/boardreview");
}, 60_000);
afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec("DELETE FROM boards; DELETE FROM environments; DELETE FROM users; DELETE FROM audit_log;");
  const admin = await U.users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  alice = await U.users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  pull = { state: "open", merged: false, head: sha("a") };
  ciStatus = { state: "success", statuses: [{ status: "success", context: "ci/build", description: "", target_url: "" }] };
  posted = [];
  compare = [];
  now = 1_000_000;
  thread = { status: "running", activeRunId: "run-1" };
  created = [];
  sent = [];
  settled = [];
  interrupted = [];
  shellCalls = [];
  settingsNow = {
    enabled: true,
    env: "reviewer",
    name: "Auditor",
    model: { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", fastMode: false },
    instructions: "Check the SQL.",
    boards: [],
    maxRounds: 3,
    debounceSeconds: 60,
    turnTimeoutMinutes: 30,
  };
  const deps: BoardDeps = {
    db: () => db,
    directory: U.directory,
    streams: new BoardStreams(),
    giteaServers: () => [SERVER],
    fetcher,
    now: () => now,
    reviewBot: () => settingsNow,
  };
  store = B.createBoardStore(deps);
  await store.create({ key: "T3M", title: "T3 Manager" }, admin.id);
  cardId = (await store.createItem("T3M", { title: "Usage banner", body: "Show it at 80%." }, { kind: "user", userId: alice.id })).id;
  runner = new R.ReviewRunner({
    db: () => db,
    store,
    load: () => settingsNow,
    giteaServers: () => [SERVER],
    fetcher,
    now: () => now,
    log: () => undefined,
    poster: async (url, init) => {
      posted.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 201 };
    },
    shell: async (_env, _script, vars) => {
      shellCalls.push(vars);
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
    threads: {
      projects: async () => [],
      createProject: async (_env, input) => ({ id: "p1", title: input.title, workspaceRoot: input.workspaceRoot }),
      create: async (env, input) => {
        created.push({ env, input: input as unknown as Record<string, unknown> });
        return { threadId: `review-${created.length}`, url: `https://t3/review-${created.length}` };
      },
      read: async (_env, threadId) => {
        if (thread.gone) throw Object.assign(new Error(`Thread ${threadId} not found`), { status: 404 });
        return { thread: { ...apiThread(), id: threadId }, runs: [], items: [], nextPosition: null, hasMore: false };
      },
      send: async (_env, threadId, input) => {
        sent.push({ threadId, message: input.message, mode: input.mode });
        return {};
      },
      interrupt: async (_env, threadId) => {
        interrupted.push(threadId);
        thread = { ...thread, status: "interrupted", activeRunId: null };
      },
      settle: async (_env, threadId) => {
        settled.push(threadId);
        thread = { ...thread, settled: true };
      },
    },
  });
});

/** Links the PR (automation moves the card to In review). */
async function linkPr(): Promise<void> {
  await store.addLink(cardId, PR_URL, { kind: "user", userId: alice.id });
}

async function review() {
  const [r] = await db.query<import("../server/boards").ReviewRow>("SELECT * FROM board_reviews WHERE item_id = $1", [cardId]);
  return r;
}

async function comments(): Promise<string[]> {
  return (await store.getItem(cardId)).activity.filter((a) => a.kind === "comment").map((a) => String(a.data.body));
}

/** Starts a review and lets its first turn finish. */
async function startedAndIdle(): Promise<void> {
  await linkPr();
  await runner.tick();
  thread = { status: "idle", activeRunId: null };
  now += R.TURN_GRACE_MS + 1;
  await runner.tick();
  expect((await review()).state).toBe("idle");
}

describe("review bot helpers", () => {
  it("sends the effort under each provider's own option id", async () => {
    const { modelOptions } = await import("../server/reviewbot");
    expect(modelOptions({ provider: "claudeAgent", model: "m", effort: "high", fastMode: true })).toEqual([
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    expect(modelOptions({ provider: "codex", model: "m", effort: "xhigh", fastMode: false })).toEqual([{ id: "reasoningEffort", value: "xhigh" }]);
    expect(modelOptions({ provider: "codex", model: "m", effort: "", fastMode: false })).toEqual([]);
    expect(modelOptions({ provider: "opencode", model: "m", effort: "high", fastMode: false })).toEqual([]);
  });

  it("recognizes the bot's own commits by their trailer", () => {
    expect(R.isBotCommit("Fix the null check\n\nT3-Review-Fix: T3M-1", "T3M-1")).toBe(true);
    expect(R.isBotCommit("Fix the null check\n\nt3-review-fix:  T3M-1  ", "T3M-1")).toBe(true);
    expect(R.isBotCommit("Fix the null check\n\nT3-Review-Fix: T3M-12", "T3M-1")).toBe(false);
    expect(R.isBotCommit("Mentions T3-Review-Fix: T3M-1 inline", "T3M-1")).toBe(false);
  });

  it("puts each repository's clone in its own folder", () => {
    expect(R.reviewDir("git.example.com/acme/app")).toBe("/home/dev/reviews/git.example.com-acme-app");
    expect(R.reviewDir("../../etc")).toBe("/home/dev/reviews/etc");
  });

  it("waits for pushes to settle before a follow-up", async () => {
    const s = { debounceSeconds: 60, maxRounds: 5 };
    const row = { audited_sha: sha("a"), seen_sha: null, seen_at: null, rounds: 1 };
    const none = async () => [];
    expect(await R.decideFollowUp(row, sha("a"), "T3M-1", s, 0, none)).toEqual({ kind: "wait" });
    expect(await R.decideFollowUp(row, sha("b"), "T3M-1", s, 10, none)).toEqual({ kind: "wait", seen: { sha: sha("b"), at: 10 } });
    const seen = { ...row, seen_sha: sha("b"), seen_at: 10 };
    expect(await R.decideFollowUp(seen, sha("b"), "T3M-1", s, 30_000, none)).toEqual({ kind: "wait" });
    // The head moved again while waiting: the wait starts over.
    expect(await R.decideFollowUp(seen, sha("c"), "T3M-1", s, 30_000, none)).toEqual({ kind: "wait", seen: { sha: sha("c"), at: 30_000 } });
  });

  it("audits everything again after a force-push", async () => {
    const s = { debounceSeconds: 0, maxRounds: 5 };
    const row = { audited_sha: sha("a"), seen_sha: sha("c"), seen_at: 0, rounds: 1 };
    const rewritten = async () => [{ sha: sha("c"), message: "Rebased", parents: [sha("9")] }];
    expect(await R.decideFollowUp(row, sha("c"), "T3M-1", s, 1, rewritten)).toEqual({ kind: "audit", sha: sha("c"), commits: null });
    const gone = async () => {
      throw new Error("404");
    };
    expect(await R.decideFollowUp(row, sha("c"), "T3M-1", s, 1, gone)).toEqual({ kind: "audit", sha: sha("c"), commits: null });
  });
});

describe("review runner", () => {
  it("starts one review for a card in review with an open PR", async () => {
    await linkPr();
    await runner.tick();
    await runner.tick();
    expect(created).toHaveLength(1);
    const input = created[0].input as { message: string; model: unknown; worktree: { baseRef: string; branch: string }; runtimeMode: string; projectId: string };
    expect(created[0].env).toBe("reviewer");
    expect(input.model).toEqual({ provider: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] });
    expect(input.worktree.baseRef).toBe("origin/t3m-1-banner");
    expect(input.worktree.branch).toMatch(/^review\/t3m-1-aaaaaaa-/);
    expect(input.runtimeMode).toBe("full-access");
    expect(input.message).toContain("You are Auditor");
    expect(input.message).toContain("T3-Review-Fix: T3M-1");
    expect(input.message).toContain("git push origin HEAD:t3m-1-banner");
    expect(input.message).toContain("Check the SQL.");
    expect(shellCalls[0]).toMatchObject({ T3M_DIR: "/home/dev/reviews/git.example.com-acme-app", T3M_URL: "https://git.example.com/acme/app.git", T3M_PR: "12", T3M_SHA: sha("a") });

    const r = await review();
    expect(r).toMatchObject({ state: "auditing", audited_sha: sha("a"), rounds: 1, can_push: true, thread_id: "review-1", head_ref: "t3m-1-banner" });
    const item = await store.getItem(cardId);
    const link = item.links.find((l) => l.kind === "thread");
    expect(link).toMatchObject({ role: "reviewer", primary: false, watching: false, threadId: "review-1", state: "running" });
    expect(item.review).toMatchObject({ bot: "Auditor", state: "auditing", rounds: 1 });
    expect(await comments()).toEqual([expect.stringContaining("Auditor started auditing")]);
  });

  it("runs a pool review in the worker the pool picks, and records its branch for cleanup", async () => {
    settingsNow = { ...settingsNow, env: "@workers" };
    const asked: [string, string][] = [];
    (runner as unknown as { d: { resolveEnv: (c: string, k: string) => Promise<string> } }).d.resolveEnv = async (choice, key) => {
      asked.push([choice, key]);
      return "worker-2";
    };
    await linkPr();
    await runner.tick();
    expect(asked).toEqual([["@workers", "acme/app"]]);
    expect(created[0].env).toBe("worker-2");
    const r = await review();
    expect(r.env).toBe("worker-2");
    expect(r.branch).toBe((created[0].input as { worktree: { branch: string } }).worktree.branch);
    const link = (await store.getItem(cardId)).links.find((l) => l.kind === "thread");
    expect(link?.env).toBe("worker-2");
  });

  it("records the verdict of each audit and stops after changes are asked for too many times in a row", async () => {
    settingsNow = { ...settingsNow, stopAfterRejections: 2, postPrReview: true, profiles: {} };
    const verdict = async (body: string) => {
      await store.comment(cardId, body, { kind: "agent", userId: null, env: "reviewer", threadId: "review-1" });
    };
    await linkPr();
    await runner.tick();
    thread = { status: "idle", activeRunId: null };
    await verdict("Verdict: changes-requested\nThe null check is missing.");
    now += R.TURN_GRACE_MS + 1;
    await runner.tick();
    let r = await review();
    expect(r).toMatchObject({ state: "idle", verdict: "changes-requested", rejections: 1, verdict_sha: sha("a") });
    expect(r.verdict_summary).toBe("The null check is missing.");
    expect(posted[0]).toMatchObject({ url: "https://git.example.com/api/v1/repos/acme/app/pulls/12/reviews", body: { event: "REQUEST_CHANGES", commit_id: sha("a") } });
    expect((await store.getItem(cardId)).review?.verdict).toMatchObject({ kind: "changes-requested", summary: "The null check is missing." });

    // New commits, a second audit that again asks for changes: the bot stops for a person.
    pull.head = sha("b");
    compare = [{ sha: sha("b"), message: "Fix", parents: [sha("a")] }];
    now += 10 * 60_000;
    await runner.tick(); // sees the new head
    now += 61_000;
    await runner.tick(); // past the debounce: the follow-up
    expect(sent).toHaveLength(1);
    thread = { status: "idle", activeRunId: null };
    now += 1000;
    await verdict("**Verdict: changes-requested** Still missing.");
    now += R.TURN_GRACE_MS + 1;
    await runner.tick();
    r = await review();
    expect(r.rejections).toBe(2);
    expect(["ending", "stopped"]).toContain(r.state);
    expect(r.verdict).toBe("needs-human");
    expect((await comments()).join("\n")).toMatch(/2 audits in a row asked for changes/);
  });

  it("resets the count on approval and posts an approving review", async () => {
    settingsNow = { ...settingsNow, stopAfterRejections: 2, postPrReview: true, profiles: {} };
    await linkPr();
    await runner.tick();
    thread = { status: "idle", activeRunId: null };
    await store.comment(cardId, "verdict: Approved\nLooks good.", { kind: "agent", userId: null, env: "reviewer", threadId: "review-1" });
    now += R.TURN_GRACE_MS + 1;
    await runner.tick();
    expect(await review()).toMatchObject({ state: "idle", verdict: "approved", rejections: 0 });
    expect(posted[0]?.body).toMatchObject({ event: "APPROVED" });
  });

  it("stops when the bot asks for a person", async () => {
    await linkPr();
    await runner.tick();
    thread = { status: "idle", activeRunId: null };
    await store.comment(cardId, "Verdict: needs-human\nShould this be behind a flag?", { kind: "agent", userId: null, env: "reviewer", threadId: "review-1" });
    now += R.TURN_GRACE_MS + 1;
    await runner.tick();
    expect(["ending", "stopped"]).toContain((await review()).state);
  });

  it("waits for CI before auditing and tells the bot how it went", async () => {
    settingsNow = { ...settingsNow, waitForCi: true, profiles: { T3M: { instructions: "Check migrations twice." } } };
    ciStatus = { state: "pending", statuses: [{ status: "pending", context: "ci/build", description: "", target_url: "" }] };
    await linkPr();
    await runner.tick();
    expect(created).toHaveLength(0);
    ciStatus = { state: "failure", statuses: [{ status: "failure", context: "ci/build", description: "tests failed", target_url: "https://ci/1" }] };
    await runner.tick();
    expect(created).toHaveLength(1);
    const message = (created[0]!.input as { message: string }).message;
    expect(message).toContain("CI failed on this commit");
    expect(message).toContain("- ci/build: tests failed (https://ci/1)");
    expect(message).toContain("For T3M cards:\nCheck migrations twice.");
    expect(message).toContain("Verdict: changes-requested");
  });

  it("leaves cards alone that aren't in review, on other boards, or while it's off", async () => {
    await linkPr();
    settingsNow = { ...settingsNow, boards: ["OPS"] };
    await runner.tick();
    settingsNow = { ...settingsNow, boards: [], enabled: false };
    await runner.tick();
    settingsNow = { ...settingsNow, enabled: true };
    const todo = (await store.get("T3M")).statuses.find((s) => s.category === "todo")!;
    await store.updateItem(cardId, { statusId: todo.id }, { kind: "user", userId: alice.id });
    await runner.tick();
    expect(created).toHaveLength(0);
    expect(await review()).toBeUndefined();
  });

  it("gives fork PRs a comment-only review", async () => {
    pull.fork = true;
    await linkPr();
    await runner.tick();
    const input = created[0].input as { message: string; worktree: { baseRef: string } };
    expect(input.worktree.baseRef).toBe("origin/pr/12");
    expect(input.message).toContain("comes from a fork");
    expect(input.message).not.toContain("git push origin");
    expect((await review()).can_push).toBe(false);
  });

  it("refuses branch names that could turn into shell", async () => {
    pull.headRef = "x;curl$IFS$9evil";
    await linkPr();
    await runner.tick();
    expect(created).toHaveLength(0);
    expect(await review()).toMatchObject({ state: "failed" });
    expect((await review()).last_error).toMatch(/branch names/);
  });

  it("doesn't wake the bot for its own fixes", async () => {
    await startedAndIdle();
    pull.head = sha("b");
    compare = [{ sha: sha("b"), message: "Fix the check\n\nT3-Review-Fix: T3M-1", parents: [sha("a")] }];
    await runner.tick();
    expect((await review()).seen_sha).toBe(sha("b"));
    now += 61_000;
    await runner.tick();
    expect(sent).toEqual([]);
    expect(await review()).toMatchObject({ audited_sha: sha("b"), rounds: 1, seen_sha: null, state: "idle" });
  });

  it("sends one follow-up for other people's commits", async () => {
    await startedAndIdle();
    pull.head = sha("c");
    compare = [
      { sha: sha("b"), message: "Fix the check\n\nT3-Review-Fix: T3M-1", parents: [sha("a")] },
      { sha: sha("c"), message: "Handle the empty case", parents: [sha("b")] },
    ];
    await runner.tick();
    now += 61_000;
    await runner.tick();
    await runner.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ threadId: "review-1", mode: "queue" });
    expect(sent[0].message).toContain("Handle the empty case");
    expect(sent[0].message).toContain(`git diff ${sha("a")} origin/t3m-1-banner`);
    expect(await review()).toMatchObject({ state: "auditing", audited_sha: sha("c"), rounds: 2 });
  });

  it("stops and settles after the round limit", async () => {
    settingsNow = { ...settingsNow, maxRounds: 1 };
    await startedAndIdle();
    pull.head = sha("c");
    compare = [{ sha: sha("c"), message: "More work", parents: [sha("a")] }];
    await runner.tick();
    now += 61_000;
    await runner.tick();
    expect(sent).toEqual([]);
    expect(settled).toEqual(["review-1"]);
    expect((await review()).state).toBe("stopped");
    expect((await comments()).at(-1)).toContain("audited this PR 1 times");
  });

  it("settles once the PR is merged and the turn is over", async () => {
    await linkPr();
    await runner.tick();
    pull = { ...pull, state: "closed", merged: true };
    await runner.tick();
    expect(settled).toEqual([]);
    expect((await review()).state).toBe("ending");
    thread = { status: "idle", activeRunId: null };
    await runner.tick();
    expect(settled).toEqual(["review-1"]);
    expect((await review()).state).toBe("settled");
    expect((await store.getItem(cardId)).links.find((l) => l.role === "reviewer")?.state).toBe("settled");
    expect((await comments()).at(-1)).toBe("The PR was merged. Auditor settled its review thread.");
  });

  it("starts again when a closed PR is reopened", async () => {
    await startedAndIdle();
    pull = { ...pull, state: "closed" };
    await runner.tick();
    expect((await review()).state).toBe("closed");
    // Reopened: the PR link reads open again and the card is back in review.
    pull = { ...pull, state: "open" };
    await db.query("UPDATE board_item_links SET state = 'open' WHERE item_id = $1 AND kind = 'pull_request'", [cardId]);
    const reviewStatus = (await store.get("T3M")).statuses.find((s) => s.category === "review")!;
    await store.updateItem(cardId, { statusId: reviewStatus.id }, { kind: "user", userId: alice.id });
    thread = { status: "running", activeRunId: "run-2" };
    await runner.tick();
    expect(created).toHaveLength(2);
    expect(await review()).toMatchObject({ state: "auditing", thread_id: "review-2", rounds: 1 });
  });

  it("fails when its thread is deleted", async () => {
    await linkPr();
    await runner.tick();
    thread = { gone: true };
    await runner.tick();
    expect(await review()).toMatchObject({ state: "failed", last_error: "The review thread was deleted or archived." });
    // A failed review doesn't restart by itself.
    thread = { status: "running", activeRunId: "run-2" };
    await runner.tick();
    expect(created).toHaveLength(1);
  });

  it("interrupts a turn that runs too long", async () => {
    await linkPr();
    await runner.tick();
    now += 31 * 60_000;
    await runner.tick();
    expect(interrupted).toEqual(["review-1"]);
    expect((await review()).state).toBe("failed");
    expect(settled).toEqual([]);
  });

  it("re-audits on Run review and stops for good on Stop", async () => {
    await linkPr();
    // Run review starts a review even before a tick.
    await runner.run(cardId);
    expect(created).toHaveLength(1);
    thread = { status: "idle", activeRunId: null };
    await runner.run(cardId);
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toContain("Someone asked for a full re-audit");
    expect((await review()).rounds).toBe(2);

    await runner.stopReview(cardId);
    expect(interrupted).toEqual(["review-1"]);
    expect(settled).toEqual(["review-1"]);
    expect((await review()).state).toBe("stopped");
    await runner.tick();
    expect(created).toHaveLength(1);
    await expect(runner.stopReview(cardId)).rejects.toThrow(/isn't working/);
  });

  it("refuses Run review while it's off or without an open PR", async () => {
    await expect(runner.run(cardId)).rejects.toThrow(/no open pull request/);
    settingsNow = { ...settingsNow, enabled: false };
    await linkPr();
    await expect(runner.run(cardId)).rejects.toThrow(/review bot is off/);
  });

  it("stops when someone unlinks its thread from the card", async () => {
    await linkPr();
    await runner.tick();
    const link = (await store.getItem(cardId)).links.find((l) => l.role === "reviewer")!;
    await store.removeLink(cardId, link.id, { kind: "user", userId: alice.id });
    await runner.tick();
    expect(interrupted).toEqual(["review-1"]);
    expect(settled).toEqual(["review-1"]);
    expect((await review()).state).toBe("stopped");
  });

  it("labels the bot's comments with its name", async () => {
    await linkPr();
    await runner.tick();
    await store.comment(cardId, "Fixed: the null check (abc1234)", { kind: "agent", userId: alice.id, env: "reviewer", threadId: "review-1" });
    const a = (await store.getItem(cardId)).activity.at(-1)!;
    expect(a.actor).toMatchObject({ name: "Auditor", role: "reviewer" });
  });
});
