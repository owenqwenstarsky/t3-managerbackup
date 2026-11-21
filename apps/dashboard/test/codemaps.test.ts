import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  codemapHubConfig,
  codemapPrompt,
  CodemapRunner,
  DEFAULT_CODEMAPS,
  loadCodemaps,
  MAX_FAILURES,
  normalizeRemote,
  parseLsRemote,
  repoIdFor,
  repoStatus,
  validateCloneUrl,
  verifyWebhookSignature,
  type CodemapDeps,
  type CodemapRepoSetting,
  type CodemapSettings,
  type RunStatus,
} from "../server/codemaps";
import { buildHubState, modulesFor, newMcpToken, tokenHash } from "../server/mcphub";
import { DEFAULT_PTERO, hubApplyScript, renderHubConfig } from "../server/ptero";
import type { ApiThread, ApiThreadPage } from "../server/shared/types";

// Keep the webhook test runtime data outside the checkout.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-codemaps-"));

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const CONFIGURE_MCP = path.resolve(__dirname, "../../../images/t3-env/lib/configure-mcp.sh");
const GUIDANCE = path.resolve(__dirname, "../../../images/t3-env/lib/agent-guidance.sh");

describe("remotes and repo ids", () => {
  it("normalizes like the hub", () => {
    for (const r of [
      "https://git.example.com/BloxBlast/core.git",
      "https://owen:tok@git.example.com:3000/bloxblast/core/",
      "git@git.example.com:bloxblast/core.git",
      "ssh://git@git.example.com:2222/bloxblast/core",
    ]) {
      expect(normalizeRemote(r), r).toBe("git.example.com/bloxblast/core");
    }
    expect(normalizeRemote("bloxblast/core")).toBeUndefined();
    expect(normalizeRemote("https://git.example.com/a/../b")).toBeUndefined();
  });

  it("accepts only credential-free HTTPS clone URLs", () => {
    expect(validateCloneUrl("https://git.example.com/BloxBlast/core.git/")).toEqual({ url: "https://git.example.com/BloxBlast/core.git", remote: "git.example.com/bloxblast/core" });
    expect(validateCloneUrl("git@git.example.com:bloxblast/core.git")).toMatchObject({ error: /HTTPS clone URL/ });
    expect(validateCloneUrl("https://me:tok@git.example.com/a/b")).toMatchObject({ error: /credentials/ });
    expect(validateCloneUrl("https://git.example.com/onlyone")).toMatchObject({ error: /doesn't name a repository/ });
  });

  it("derives unique ids", () => {
    expect(repoIdFor("git.example.com/BloxBlast/Core.Plugin", new Set())).toBe("bloxblast-core-plugin");
    expect(repoIdFor("git.example.com/a/b", new Set(["a-b", "a-b-2"]))).toBe("a-b-3");
  });
});

describe("webhook signatures", () => {
  const body = JSON.stringify({ after: SHA1 });
  const sig = createHmac("sha256", "s3cret").update(body).digest("hex");
  it("checks Gitea's and GitHub-style headers", () => {
    expect(verifyWebhookSignature("s3cret", body, sig)).toBe(true);
    expect(verifyWebhookSignature("s3cret", body, `sha256=${sig}`)).toBe(true);
    expect(verifyWebhookSignature("s3cret", `${body} `, sig)).toBe(false);
    expect(verifyWebhookSignature("other", body, sig)).toBe(false);
    expect(verifyWebhookSignature("", body, sig)).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, undefined)).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, "nothex")).toBe(false);
  });
});

describe("prompt and parsing", () => {
  it("parses ls-remote output", () => {
    expect(parseLsRemote(`head ${SHA1} master\n`)).toEqual({ sha: SHA1, branch: "master" });
    expect(parseLsRemote("nohead\n")).toBeUndefined();
  });

  it("asks for edits on an update and a full write on a rebuild, never subagents", () => {
    const base = { title: "Core", cloneUrl: "https://g/a/b.git", branch: "master", dir: "/home/dev/codemaps/a-b", token: "cmr_tok", targetSha: SHA2 };
    const inc = codemapPrompt({ ...base, baseSha: SHA1, rebuild: false });
    expect(inc).toContain(`git diff --stat ${SHA1} ${SHA2}`);
    expect(inc).toContain("codemap_edit");
    expect(inc).toContain("Never rewrite the whole map");
    expect(inc).toContain("Run token: cmr_tok");
    expect(inc).toMatch(/Don't start subagents/);
    expect(inc).toContain("## Where to start for common tasks");
    const full = codemapPrompt({ ...base, rebuild: true });
    expect(full).toContain("codemap_write once");
    expect(full).not.toContain("git diff --stat");
  });
});

describe("hub state", () => {
  const settings = (over: Partial<CodemapSettings> = {}): CodemapSettings =>
    loadCodemaps({
      enabled: true,
      repos: [
        {
          id: "a-b",
          title: "B",
          cloneUrl: "https://g.example/a/b",
          remote: "g.example/a/b",
          branch: "master",
          headSha: SHA2,
          headSeenAt: 5,
          mappedSha: SHA1,
          run: { runId: "r", env: "mapper", targetSha: SHA2, rebuild: false, startedAt: 7 },
          failures: 0,
          runs: [],
          addedAt: 1,
        },
      ],
      ...over,
    });

  it("gives every environment with a token the codemap module, and pushes repos without secrets", () => {
    const tok = newMcpToken();
    const envs = { alice: { createdAt: 1, mcpToken: tok }, bob: { createdAt: 1, mcpToken: newMcpToken(), features: { ptero: true } }, old: { createdAt: 1 } };
    const s = buildHubState({ envs, ptero: DEFAULT_PTERO, codemaps: settings({ webhookSecret: "hush" }), publicUrl: "http://mcp-hub:8318" });
    expect(s.envs.map((e) => [e.name, e.modules])).toEqual([
      ["alice", ["codemap"]],
      ["bob", ["codemap"]],
    ]);
    expect(s.envs[0]?.tokenHash).toBe(tokenHash(tok));
    expect(s.modules.codemap).toEqual({
      repos: [{ id: "a-b", title: "B", remotes: ["g.example/a/b"], defaultBranch: "master", headSha: SHA2, headSeenAt: 5, running: { targetSha: SHA2, startedAt: 7 } }],
    });
    expect(JSON.stringify(s)).not.toContain("hush");

    const off = buildHubState({ envs, ptero: DEFAULT_PTERO, codemaps: settings({ enabled: false }), publicUrl: "x" });
    expect(off.envs).toEqual([]);
    // Still pushed, so stored maps stay viewable and manageable.
    expect(off.modules.codemap).toBeDefined();
    expect(buildHubState({ envs, ptero: DEFAULT_PTERO, codemaps: DEFAULT_CODEMAPS, publicUrl: "x" }).modules).toEqual({});
    expect(modulesFor(envs.alice, DEFAULT_PTERO, { enabled: true })).toEqual(["codemap"]);
    expect(codemapHubConfig(settings()).repos).toHaveLength(1);
  });

  it("asks for a newer image when the environment has code maps but the image lacks the guide", () => {
    expect(hubApplyScript(["codemap"])).toContain("CODEMAP.md");
    expect(hubApplyScript(["ptero"])).not.toContain("CODEMAP.md");
  });
});

describe("environment scripts", () => {
  it("registers codemap next to ptero, and adds the agents' notes while it's on", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-cmenv-"));
    const home = path.join(dir, "home");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const hubCfg = path.join(dir, "hub.json");
    const guide = path.join(dir, "CODEMAP.md");
    writeFileSync(guide, "## Code maps\nCall codemap_get first.\n");
    const env = {
      ...process.env,
      HOME: home,
      T3M_HUB_CONFIG: hubCfg,
      T3M_TOOLS_FILE: "/nonexistent",
      T3M_INSTRUCTIONS_FILE: "/nonexistent",
      T3M_CODEMAP_GUIDE: guide,
      T3M_PTERO_GUIDE: "/nonexistent",
    };
    writeFileSync(hubCfg, renderHubConfig("http://mcp-hub:8318", "t3mh_tok", ["codemap"]));
    expect(execFileSync("bash", [CONFIGURE_MCP], { env, encoding: "utf8" })).toBe("sandbox: not enabled\nptero: not enabled\ncodemap: registered\n");
    const claude = JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8"));
    expect(claude.mcpServers).toEqual({ codemap: { type: "http", url: "http://mcp-hub:8318/mcp/codemap", headers: { Authorization: "Bearer t3mh_tok" } } });
    const toml = readFileSync(path.join(home, ".codex/config.toml"), "utf8");
    expect(toml).toContain("# >>> t3m-mcp codemap (managed: Code maps in the T3 Manager dashboard)\n[mcp_servers.codemap]");

    writeFileSync(path.join(home, ".claude/CLAUDE.md"), "my notes\n");
    execFileSync("bash", [GUIDANCE], { env });
    execFileSync("bash", [GUIDANCE], { env });
    const md = () => readFileSync(path.join(home, ".claude/CLAUDE.md"), "utf8");
    expect(md().match(/>>> t3-manager codemap/g)).toHaveLength(1);
    expect(md()).toContain("Call codemap_get first.");
    expect(md().trimEnd().endsWith("my notes")).toBe(true);

    writeFileSync(hubCfg, renderHubConfig("http://mcp-hub:8318", "t3mh_tok", []));
    execFileSync("bash", [CONFIGURE_MCP], { env });
    execFileSync("bash", [GUIDANCE], { env });
    expect(md()).toBe("my notes\n");
    expect(readFileSync(path.join(home, ".codex/config.toml"), "utf8")).not.toContain("codemap");
  });

  it("ships guidance that says to read the map before exploring", () => {
    const text = readFileSync(path.resolve(__dirname, "../../../images/t3-env/share/CODEMAP.md"), "utf8");
    expect(text).toMatch(/Before you explore a repository/);
    expect(text).toMatch(/git diff --stat <map>\.\.HEAD/);
    expect(text).toMatch(/Give subagents the map/);
  });
});

// --- the runner --------------------------------------------------------------------

const thread = (over: Partial<ApiThread> = {}): ApiThread => ({
  id: "t1", projectId: "p1", title: "T", status: "running", provider: null, model: null, runtimeMode: null, interactionMode: null, branch: null, worktreePath: null,
  latestRunId: "r1", activeRunId: "r1", pendingRequestCount: 0, itemCount: 1, settled: false, archived: false, createdAt: "", updatedAt: "", ...over,
});

function harness() {
  let now = 1_000_000;
  let state: CodemapSettings = loadCodemaps({
    enabled: true,
    mapperEnv: "mapper",
    debounceSeconds: 120,
    runTimeoutMinutes: 45,
    repos: [{ id: "a-b", title: "B", cloneUrl: "https://g.example/a/b", remote: "g.example/a/b", failures: 0, runs: [], forceNext: true, addedAt: 0 }],
  });
  const remote = { sha: SHA1, branch: "master" };
  let baseOk = true;
  let mapperRunning = true;
  let hold: { entered: () => void; release: Promise<void> } | undefined;
  const calls: { op: string; args: unknown }[] = [];
  const hubRuns = new Map<string, RunStatus>();
  let nextRun = 0;
  let threadState: ApiThread = thread();
  let readError: Error | undefined;
  const paths = { cited: [] as string[], tree: [] as string[] };
  const deps: CodemapDeps = {
    load: () => state,
    save: (next) => {
      state = next;
    },
    async shell(env, script, vars) {
      if (!mapperRunning) throw Object.assign(new Error(`${env} is not running`), { status: 409 });
      if (script.includes("ls-remote")) {
        calls.push({ op: "ls-remote", args: vars });
        return { exitCode: 0, stdout: `head ${remote.sha} ${remote.branch}\n`, stderr: "" };
      }
      if (script.includes("ls-tree")) {
        calls.push({ op: "ls-tree", args: vars });
        return { exitCode: 0, stdout: `${paths.tree.join("\n")}\n`, stderr: "" };
      }
      calls.push({ op: "prepare", args: vars });
      if (hold) {
        const h = hold;
        hold = undefined;
        h.entered();
        await h.release;
      }
      return { exitCode: 0, stdout: baseOk && vars.T3M_BASE ? "base ok\n" : "base missing\n", stderr: "" };
    },
    async hub<T>(route: string, args: Record<string, unknown>): Promise<T> {
      calls.push({ op: `hub:${route}`, args });
      if (route === "start-run") {
        const runId = `run${++nextRun}`;
        hubRuns.set(runId, { state: "running" });
        return { run: `cmr_${runId}`, runId } as T;
      }
      if (route === "run-status") return (hubRuns.get(args.runId as string) ?? { state: "unknown" }) as T;
      if (route === "paths") {
        const published = [...hubRuns.values()].filter((r) => r.state === "published").at(-1);
        return { commit: published?.commit ?? null, paths: paths.cited } as T;
      }
      if (route === "cancel-run") {
        hubRuns.set(args.runId as string, { state: "cancelled" });
        return { cancelled: true } as T;
      }
      throw new Error(`unexpected ${route}`);
    },
    pushHub: async () => {
      calls.push({ op: "push", args: null });
    },
    threads: {
      projects: async () => [],
      createProject: async (env, input) => (calls.push({ op: "createProject", args: { env, ...input } }), { id: "p1", ...input }),
      create: async (env, input) => (calls.push({ op: "create", args: { env, ...input } }), { threadId: `t${nextRun}`, projectId: "p1", runId: "r1", url: "https://t3/x" }),
      read: async (): Promise<ApiThreadPage> => {
        if (readError) throw readError;
        return { thread: threadState, runs: [], items: [], nextPosition: null, hasMore: false };
      },
      settle: async (env, threadId) => {
        calls.push({ op: "settle", args: { env, threadId } });
        threadState = { ...threadState, settled: true };
      },
    },
    now: () => now,
    log: () => {},
  };
  const runner = new CodemapRunner(deps);
  return {
    runner,
    calls,
    paths,
    remote,
    get repo(): CodemapRepoSetting {
      return state.repos[0] as CodemapRepoSetting;
    },
    get settings() {
      return state;
    },
    advance: (ms: number) => {
      now += ms;
    },
    publish: (runId: string, commit: string) => hubRuns.set(runId, { state: "published", commit, revision: 1 }),
    setThread: (t: Partial<ApiThread>) => {
      threadState = thread(t);
    },
    setReadError: (e: Error | undefined) => {
      readError = e;
    },
    setBaseOk: (v: boolean) => {
      baseOk = v;
    },
    setMapperRunning: (v: boolean) => {
      mapperRunning = v;
    },
    ops: (op: string) => calls.filter((c) => c.op === op),
    /** Pauses the next checkout; resolves `entered` once the runner is in it. */
    holdPrepare: () => {
      let release!: () => void;
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      hold = { entered, release: new Promise<void>((r) => (release = r)) };
      return { inside, release };
    },
  };
}

describe("CodemapRunner", () => {
  it("checks the paths a published map cites and starts one fix-up run for the missing ones", async () => {
    const h = harness();
    h.paths.cited = ["apps/web/src/main.ts", "server/index.ts", "services/gone.ts", "docs/"];
    h.paths.tree = ["apps", "apps/web", "apps/web/src", "apps/web/src/main.ts", "apps/dashboard/server/index.ts", "docs"];
    await h.runner.tick();
    h.publish("run1", SHA1);
    await h.runner.tick();
    expect(h.ops("ls-tree")[0]?.args).toMatchObject({ T3M_DIR: "/home/dev/codemaps/a-b", T3M_SHA: SHA1 });
    expect(h.repo.pathCheck).toMatchObject({ commit: SHA1, total: 4, missing: ["services/gone.ts"] });
    expect(h.repo.fixPaths).toEqual({ commit: SHA1, paths: ["services/gone.ts"] });

    // The fix-up run is an edit-only run at the same commit, told which paths to fix.
    await h.runner.tick();
    expect(h.ops("hub:start-run")[1]?.args).toMatchObject({ targetSha: SHA1, baseSha: SHA1, rebuild: false });
    const message = (h.ops("create")[1]?.args as { message: string }).message;
    expect(message).toContain("nothing new was committed. Only fix the references below");
    expect(message).toContain("- services/gone.ts");

    // Still broken after it: recorded, but no second fix-up for the same commit.
    h.publish("run2", SHA1);
    await h.runner.tick();
    expect(h.repo.fixPaths).toBeUndefined();
    expect(h.repo.pathCheck?.missing).toEqual(["services/gone.ts"]);
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(2);
  });

  it("records a clean check without starting anything", async () => {
    const h = harness();
    h.paths.cited = ["apps/web/src/main.ts"];
    h.paths.tree = ["apps/web/src/main.ts"];
    await h.runner.tick();
    h.publish("run1", SHA1);
    await h.runner.tick();
    await h.runner.tick();
    expect(h.repo.pathCheck).toMatchObject({ total: 1, missing: [] });
    expect(h.ops("hub:start-run")).toHaveLength(1);
  });

  it("maps a new repo right away, then publishes", async () => {
    const h = harness();
    await h.runner.tick();
    expect(h.repo.headSha).toBe(SHA1);
    expect(h.ops("prepare")[0]?.args).toMatchObject({ T3M_DIR: "/home/dev/codemaps/a-b", T3M_SHA: SHA1, T3M_BASE: "" });
    expect(h.ops("createProject")[0]?.args).toMatchObject({ env: "mapper", workspaceRoot: "/home/dev/codemaps/a-b" });
    expect(h.ops("hub:start-run")[0]?.args).toMatchObject({ repo: "a-b", env: "mapper", targetSha: SHA1, rebuild: true, ttlMinutes: 60 });
    const created = h.ops("create")[0]?.args as Record<string, unknown>;
    expect(created).toMatchObject({
      env: "mapper",
      projectId: "p1",
      runtimeMode: "full-access",
      model: { provider: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "fastMode", value: true }] },
      title: `Code map: B @ ${SHA1.slice(0, 7)}`,
    });
    expect(created.message).toContain("Run token: cmr_run1");
    expect(created.message).toContain("codemap_write once");
    expect(h.repo.run).toMatchObject({ runId: "run1", targetSha: SHA1, rebuild: true, threadUrl: "https://t3/x" });
    expect(repoStatus(h.repo)).toBe("mapping");
    expect(h.ops("push").length).toBeGreaterThan(0);

    h.publish("run1", SHA1);
    await h.runner.tick();
    expect(h.repo).toMatchObject({ mappedSha: SHA1, run: undefined, failures: 0 });
    expect(h.repo.runs[0]).toMatchObject({ result: "published", targetSha: SHA1 });
    expect(repoStatus(h.repo)).toBe("current");
  });

  it("settles a published run's thread once its last turn ends, and leaves failed runs' threads active", async () => {
    const h = harness();
    await h.runner.tick();
    h.publish("run1", SHA1);
    // Still writing its closing reply: not settled yet.
    await h.runner.tick();
    expect(h.repo.run).toBeUndefined();
    expect(h.ops("settle")).toEqual([]);
    expect(h.repo.toSettle).toMatchObject([{ env: "mapper", threadId: "t1" }]);

    h.setThread({ status: "idle", activeRunId: null });
    await h.runner.tick();
    expect(h.ops("settle")).toEqual([{ op: "settle", args: { env: "mapper", threadId: "t1" } }]);
    expect(h.repo.toSettle).toBeUndefined();
    await h.runner.tick();
    expect(h.ops("settle")).toHaveLength(1);

    // A failed run: its thread stays active.
    h.remote.sha = SHA2;
    await h.runner.mapNow("a-b", false);
    await h.runner.tick();
    h.setThread({ status: "idle", activeRunId: null });
    h.advance(120_000);
    await h.runner.tick();
    expect(h.repo.runs[0]).toMatchObject({ result: "failed" });
    expect(h.ops("settle")).toHaveLength(1);
    expect(h.repo.toSettle).toBeUndefined();
  });

  it("drops a thread to settle that's gone, already settled, or busy for too long", async () => {
    const h = harness();
    await h.runner.tick();
    h.publish("run1", SHA1);
    h.setReadError(Object.assign(new Error("Thread not found"), { status: 404 }));
    await h.runner.tick();
    expect(h.repo.toSettle).toBeUndefined();

    const h2 = harness();
    await h2.runner.tick();
    h2.publish("run1", SHA1);
    h2.setReadError(new Error("environment restarting"));
    await h2.runner.tick();
    expect(h2.repo.toSettle).toHaveLength(1);
    h2.advance(7 * 3600_000);
    await h2.runner.tick();
    expect(h2.repo.toSettle).toBeUndefined();
    expect(h2.ops("settle")).toEqual([]);

    const h3 = harness();
    await h3.runner.tick();
    h3.publish("run1", SHA1);
    h3.setThread({ status: "idle", activeRunId: null, settled: true });
    await h3.runner.tick();
    expect(h3.repo.toSettle).toBeUndefined();
    expect(h3.ops("settle")).toEqual([]);
  });

  it("debounces new heads, coalesces pushes during a run and updates incrementally", async () => {
    const h = harness();
    await h.runner.tick();
    h.publish("run1", SHA1);
    await h.runner.tick();

    h.remote.sha = SHA2;
    h.runner.kick({ repo: "a-b" });
    await h.runner.tick();
    expect(h.repo.headSha).toBe(SHA2);
    expect(h.ops("hub:start-run")).toHaveLength(1); // still waiting out the debounce
    expect(repoStatus(h.repo)).toBe("pending");

    h.advance(121_000);
    await h.runner.tick();
    expect(h.ops("hub:start-run")[1]?.args).toMatchObject({ targetSha: SHA2, baseSha: SHA1, rebuild: false });
    expect((h.ops("create")[1]?.args as { message: string }).message).toContain(`git diff --stat ${SHA1} ${SHA2}`);

    // Two pushes land during the run; only the newest gets mapped, by one follow-up run.
    h.remote.sha = SHA3;
    h.runner.kick({ poll: true });
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(2);
    h.advance(200_000);
    h.publish("run2", SHA2);
    await h.runner.tick();
    expect(h.repo.mappedSha).toBe(SHA2);
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(3);
    expect(h.ops("hub:start-run")[2]?.args).toMatchObject({ targetSha: SHA3, baseSha: SHA2 });
  });

  it("rebuilds when the mapped commit is gone (force push) or the admin asks", async () => {
    const h = harness();
    await h.runner.tick();
    h.publish("run1", SHA1);
    await h.runner.tick();
    h.remote.sha = SHA2;
    h.setBaseOk(false);
    await h.runner.mapNow("a-b", false);
    await h.runner.tick();
    expect(h.ops("hub:start-run")[1]?.args).toMatchObject({ targetSha: SHA2, rebuild: true });
    expect(h.ops("hub:start-run")[1]?.args).not.toHaveProperty("baseSha");

    h.publish("run2", SHA2);
    await h.runner.tick();
    h.setBaseOk(true);
    await h.runner.mapNow("a-b", true);
    await h.runner.tick();
    expect(h.ops("hub:start-run")[2]?.args).toMatchObject({ targetSha: SHA2, rebuild: true });
    expect(h.repo.rebuildRequested).toBe(false);
  });

  it("fails a run whose thread stops without publishing, backs off, and gives up after three tries", async () => {
    const h = harness();
    await h.runner.tick();
    // Right after launch an idle thread is ignored (it may not have started).
    h.setThread({ status: "idle", activeRunId: null });
    await h.runner.tick();
    expect(h.repo.run).toBeDefined();

    for (let i = 1; i <= MAX_FAILURES; i++) {
      h.advance(100_000);
      await h.runner.tick();
      expect(h.repo.run).toBeUndefined();
      expect(h.repo.failures).toBe(i);
      expect(h.repo.lastError).toMatch(/stopped \(idle\) without publishing/);
      expect(h.ops("hub:cancel-run")).toHaveLength(i);
      h.advance(121_000);
      await h.runner.tick();
      if (i < MAX_FAILURES) expect(h.repo.run, `retry ${i}`).toBeDefined();
    }
    expect(h.repo.run).toBeUndefined();
    expect(h.repo.lastError).toMatch(/gave up after 3 tries/);
    expect(repoStatus(h.repo)).toBe("failed");
    h.advance(10 * 60_000);
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(MAX_FAILURES);

    // A new head starts over.
    h.remote.sha = SHA2;
    h.runner.kick({ poll: true });
    await h.runner.tick();
    h.advance(121_000);
    h.setThread({ status: "running" });
    await h.runner.tick();
    expect(h.repo.run).toMatchObject({ targetSha: SHA2 });
  });

  it("times out runs and records why", async () => {
    const h = harness();
    await h.runner.tick();
    h.advance(46 * 60_000);
    await h.runner.tick();
    expect(h.repo.lastError).toMatch(/Timed out after 45 minutes/);
    expect(h.repo.runs[0]).toMatchObject({ result: "failed", threadUrl: "https://t3/x" });
  });

  it("reports a stopped mapper environment and doesn't start anything", async () => {
    const h = harness();
    await h.runner.tick();
    h.publish("run1", SHA1);
    await h.runner.tick();
    h.remote.sha = SHA2;
    h.setMapperRunning(false);
    h.advance(10 * 60_000);
    await h.runner.tick();
    await h.runner.tick();
    expect(h.settings.pollError).toBe("The mapper environment (mapper) is stopped");
    expect(h.ops("hub:start-run")).toHaveLength(1);
    expect(h.repo.failures).toBe(0);
    h.setMapperRunning(true);
    h.runner.kick({ poll: true });
    await h.runner.tick();
    expect(h.settings.pollError).toBeUndefined();
    h.advance(121_000);
    await h.runner.tick();
    expect(h.repo.run).toMatchObject({ targetSha: SHA2 });
  });

  it("cancels a run and waits for the admin or the next push", async () => {
    const h = harness();
    await h.runner.tick();
    await h.runner.cancel("a-b");
    expect(h.repo).toMatchObject({ run: undefined, failures: MAX_FAILURES, failedSha: SHA1 });
    expect(h.repo.runs[0]?.result).toBe("cancelled");
    h.advance(10 * 60_000);
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(1);
    await h.runner.mapNow("a-b", false);
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(2);
  });

  it("cancels a run that is still being set up without counting a failure", async () => {
    const h = harness();
    const gate = h.holdPrepare();
    const pass = h.runner.tick();
    await gate.inside;
    await h.runner.cancel("a-b");
    gate.release();
    await pass;
    // Cancelled during the checkout: no hub run and no thread are started at all.
    expect(h.ops("hub:start-run")).toHaveLength(0);
    expect(h.ops("create")).toHaveLength(0);
    expect(h.repo.run).toBeUndefined();
    expect(h.repo).toMatchObject({ failures: MAX_FAILURES, failedSha: SHA1, forceNext: false });
    expect(h.repo.runs.map((r) => r.result)).toEqual(["cancelled"]);
    h.advance(10 * 60_000);
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(0);
  });

  it("clears Map now on a map that is already current, so the next push still waits out the debounce", async () => {
    const h = harness();
    await h.runner.tick();
    h.publish("run1", SHA1);
    await h.runner.tick();
    await h.runner.mapNow("a-b", false);
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(1);
    expect(h.repo.forceNext).toBe(false);
    h.remote.sha = SHA2;
    h.runner.kick({ poll: true });
    await h.runner.tick();
    expect(h.ops("hub:start-run")).toHaveLength(1);
    expect(repoStatus(h.repo)).toBe("pending");
  });
});

// --- webhook route -----------------------------------------------------------------

describe("webhook route", () => {
  let app: import("hono").Hono;
  let S: typeof import("../server/settings");
  beforeAll(async () => {
    await (await import("./helpers/settings.js")).settingsDatabase();
    S = await import("../server/settings");
    app = (await import("../server/index")).app as unknown as import("hono").Hono;
  });
  beforeEach(async () => {
    await S.settings.update({
      codemaps: loadCodemaps({
        enabled: false,
        webhookSecret: "hook-secret",
        repos: [{ id: "a-b", title: "B", cloneUrl: "https://g.example/a/b", remote: "g.example/a/b", headSha: SHA1, failures: 0, runs: [], addedAt: 0 }],
      }),
    });
  });
  const send = (id: string, body: string, sig?: string) =>
    app.request(`/api/hooks/codemap/${id}`, { method: "POST", headers: { "Content-Type": "application/json", ...(sig ? { "X-Gitea-Signature": sig } : {}) }, body });
  const sign = (b: string, secret = "hook-secret") => createHmac("sha256", secret).update(b).digest("hex");

  it("needs a valid signature, and never takes the commit from the payload", async () => {
    const body = JSON.stringify({ ref: "refs/heads/master", after: SHA3 });
    expect((await send("a-b", body)).status).toBe(401);
    expect((await send("a-b", body, sign(body, "wrong"))).status).toBe(401);
    expect((await send("nope", body, sign(body))).status).toBe(404);
    const res = await send("a-b", body, sign(body));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ignored: "code maps are off" });
    expect(S.settings.raw.codemaps.repos[0]?.headSha).toBe(SHA1);
  });

  it("is not behind the dashboard's session auth, and the admin routes are", async () => {
    // No session; a fresh database may require setup before sign-in.
    expect([401, 409, 503]).toContain((await app.request("/api/codemaps")).status);
  });
});

describe("cited paths and board prompts", async () => {
  const { missingPaths } = await import("../server/codemaps");
  const P = await import("../server/boardprompts");
  it("counts a path as present at the root or below any folder", () => {
    expect(missingPaths(["a/b.ts", "b.ts", "x/b.ts", "dir/", "c/d"], ["src/a/b.ts", "dir", "c/d/e.ts"])).toEqual(["x/b.ts"]);
  });
  it("points card threads at the repository's code map", () => {
    const card = { ref: "T3M-1", title: "T", body: "B", repo: "acme/app", links: [] };
    P.setCodemapLookup((repo) => (repo === "acme/app" ? "acme-app" : undefined));
    expect(P.planPrompt(card)).toContain('Call `codemap_get` with repo "acme-app" before exploring it');
    expect(P.runPrompt({ ...card, repo: "other/repo" })).not.toContain("codemap_get");
    P.setCodemapLookup(undefined);
    expect(P.planPrompt(card)).not.toContain("codemap_get");
  });
});
