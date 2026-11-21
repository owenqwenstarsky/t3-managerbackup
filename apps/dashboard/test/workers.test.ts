import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GC_SCRIPT, NoWorkerError, pickWorker, resolveEnv, reviewBranch, WORKER_POOL } from "../server/workers";

describe("worker pool", () => {
  const w = (name: string, running = true) => ({ name, running });

  it("picks the least busy running worker", () => {
    expect(pickWorker([w("a"), w("b"), w("c", false)], new Map([["a", 2], ["b", 1]]), "repo")).toBe("b");
    expect(pickWorker([w("a", false)], new Map(), "repo")).toBeUndefined();
    expect(pickWorker([], new Map(), "repo")).toBeUndefined();
  });

  it("keeps a repository on the same worker when load is equal, and spreads repositories", () => {
    const workers = [w("a"), w("b"), w("c")];
    const first = pickWorker(workers, new Map(), "owner/repo");
    for (let i = 0; i < 5; i++) expect(pickWorker(workers, new Map(), "owner/repo")).toBe(first);
    const spread = new Set(Array.from({ length: 30 }, (_, i) => pickWorker(workers, new Map(), `owner/repo-${i}`)));
    expect(spread.size).toBe(3);
    // Adding a worker doesn't move a repo between the existing ones.
    const withD = pickWorker([...workers, w("d")], new Map(), "owner/repo");
    expect([first, "d"]).toContain(withD);
  });

  it("uses a named environment as is, and says when no worker runs", async () => {
    const deps = { workers: async () => [w("a", false)], load: async () => new Map<string, number>() };
    expect(await resolveEnv("alice", "k", "the review bot", deps)).toBe("alice");
    await expect(resolveEnv(WORKER_POOL, "k", "the review bot", deps)).rejects.toBeInstanceOf(NoWorkerError);
    await expect(resolveEnv(WORKER_POOL, "k", "the review bot", { ...deps, workers: async () => [w("a")] })).resolves.toBe("a");
  });

  it("names review branches after the card and commit", () => {
    expect(reviewBranch("TM-12", "abcdef1234567", 36 ** 3)).toBe("review/tm-12-abcdef1-1000");
  });
});

describe("cleanup script", () => {
  function git(cwd: string, ...args: string[]) {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
  function setup() {
    const root = mkdtempSync(path.join(tmpdir(), "t3m-gc-"));
    const reviews = path.join(root, "reviews");
    const codemaps = path.join(root, "codemaps");
    const clone = path.join(reviews, "git.example-owner-repo");
    mkdirSync(clone, { recursive: true });
    git(clone, "init", "-q", "-b", "main");
    git(clone, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "first");
    writeFileSync(path.join(clone, ".git", "FETCH_HEAD"), "");
    const wt = path.join(root, "worktrees");
    mkdirSync(wt);
    const add = (branch: string) => {
      const p = path.join(wt, branch.replace(/\//g, "_"));
      git(clone, "worktree", "add", "-q", "-b", branch, p);
      return p;
    };
    const old = (p: string) => utimesSync(p, new Date(Date.now() - 3 * 3600_000), new Date(Date.now() - 3 * 3600_000));
    mkdirSync(path.join(codemaps, "kept-repo"), { recursive: true });
    mkdirSync(path.join(codemaps, "untracked-repo"), { recursive: true });
    const run = (env: Record<string, string>) =>
      execFileSync("sh", ["-c", GC_SCRIPT], { encoding: "utf8", env: { ...process.env, T3M_REVIEW_ROOT: reviews, T3M_CODEMAP_ROOT: codemaps, ...env } });
    return { root, reviews, codemaps, clone, add, old, run, git };
  }

  it("removes worktrees and branches of finished reviews, keeps running and recent ones", () => {
    const t = setup();
    const done = t.add("review/tm-1-aaaaaaa-1");
    const running = t.add("review/tm-2-bbbbbbb-2");
    const fresh = t.add("review/tm-3-ccccccc-3");
    const mine = t.add("feature/someone");
    t.old(done);
    t.old(running);
    t.old(mine);
    const out = t.run({ T3M_ACTIVE: "review/tm-2-bbbbbbb-2", T3M_TRACKED: "kept-repo" });
    expect(out).toContain(`removed worktree ${done}`);
    expect(out).toContain("removed branch review/tm-1-aaaaaaa-1");
    expect(existsSync(done)).toBe(false);
    for (const p of [running, fresh, mine]) expect(existsSync(p)).toBe(true);
    const branches = t.git(t.clone, "branch", "--format=%(refname:short)");
    expect(branches).not.toContain("review/tm-1-aaaaaaa-1");
    expect(branches).toContain("review/tm-2-bbbbbbb-2");
    // Code map clones of repos no longer tracked go; tracked ones stay.
    expect(existsSync(path.join(t.codemaps, "untracked-repo"))).toBe(false);
    expect(existsSync(path.join(t.codemaps, "kept-repo"))).toBe(true);
    expect(existsSync(t.clone)).toBe(true);
  });

  it("removes a review clone with nothing left in it and no fetch for two weeks", () => {
    const t = setup();
    const longAgo = new Date(Date.now() - 30 * 24 * 3600_000);
    utimesSync(path.join(t.clone, ".git", "FETCH_HEAD"), longAgo, longAgo);
    utimesSync(path.join(t.clone, ".git"), longAgo, longAgo);
    const out = t.run({ T3M_ACTIVE: "", T3M_TRACKED: "kept-repo untracked-repo".replace(" ", "\n") });
    expect(out).toContain(`removed clone ${t.clone}`);
    expect(existsSync(t.clone)).toBe(false);
    expect(existsSync(path.join(t.codemaps, "untracked-repo"))).toBe(true);
  });

  it("leaves code map clones alone where the environment isn't the mapper", () => {
    const t = setup();
    t.run({ T3M_CODEMAP_ROOT: "", T3M_ACTIVE: "", T3M_TRACKED: "" });
    expect(existsSync(path.join(t.codemaps, "untracked-repo"))).toBe(true);
  });
});
