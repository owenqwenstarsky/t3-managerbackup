/**
 * Skills from Git and scoped skills: the fetch script against a real local
 * repository, the import into a real skill store, and the scope plumbing.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseFrontmatter, parseScope, skillIssues } from "../server/skills";
import { SkillStore } from "../server/skillstore";
import { loadSkillsGit, parseSkillsOutput, SKILLS_GIT_HEAD_SCRIPT, SKILLS_GIT_SCRIPT, SkillsGitSync, validateSkillsGit, type SkillsGitSettings } from "../server/skillsgit";

const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const skill = (name: string, extra = "") => `---\nname: ${name}\ndescription: Does ${name} things.${extra}\n---\n# ${name}\n`;

/** A repository with skills under agent/skills; returns a commit function. */
function repo() {
  const dir = tmp("t3m-skillrepo-");
  git(dir, "init", "-q", "-b", "main");
  const commit = (files: Record<string, string | null>, msg: string) => {
    for (const [p, content] of Object.entries(files)) {
      const full = path.join(dir, p);
      if (content === null) execFileSync("rm", ["-rf", full]);
      else {
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    }
    git(dir, "add", "-A");
    git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", msg);
    return git(dir, "rev-parse", "HEAD").trim();
  };
  return { dir, commit };
}

/** Runs a script the way envShell does: sh as dev with HOME and the vars. */
function shellIn(home: string) {
  return async (_env: string, script: string, vars: Record<string, string>) => {
    try {
      const stdout = execFileSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, HOME: home, ...vars }, maxBuffer: 64 * 1024 * 1024 });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { exitCode: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    }
  };
}

function harness(over: Partial<SkillsGitSettings> = {}) {
  const r = repo();
  const store = new SkillStore(path.join(tmp("t3m-skillstore-"), "skills"));
  let s: SkillsGitSettings = { ...loadSkillsGit({}), enabled: true, url: r.dir, branch: "main", path: "agent/skills", env: "dev", ...over };
  const push = vi.fn(async () => undefined);
  const sync = new SkillsGitSync({
    load: () => s,
    save: (patch) => {
      s = { ...s, ...patch };
    },
    shell: shellIn(tmp("t3m-home-")),
    resolveEnv: async (c) => c,
    store,
    push,
  });
  return { r, store, sync, push, get settings() {
    return s;
  } };
}

describe("skills from Git", () => {
  it("imports the skill folders, then updates, adds and removes only its own", async () => {
    const h = harness();
    const first = h.r.commit({ "agent/skills/deploy/SKILL.md": skill("deploy"), "agent/skills/deploy/scripts/run.sh": "#!/bin/sh\necho hi\n", "agent/skills/notes.md": "not a skill", "README.md": "x" }, "first");
    h.store.create("mine", "Made on the page.");
    const r1 = await h.sync.sync();
    expect(r1).toMatchObject({ sha: first, changed: true, added: ["deploy"], removed: [] });
    expect(h.store.names().sort()).toEqual(["deploy", "mine"]);
    expect(h.store.read("deploy", "scripts/run.sh").content).toContain("echo hi");
    expect(h.settings).toMatchObject({ managed: ["deploy"], lastSha: first, lastError: undefined });
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.store.summary("deploy").source).toBeUndefined(); // gitManaged isn't wired in this harness

    // Same commit: nothing to do.
    expect(await h.sync.sync()).toMatchObject({ changed: false });
    expect(h.push).toHaveBeenCalledTimes(1);

    h.r.commit({ "agent/skills/deploy/SKILL.md": skill("deploy", "\nt3m-scope: role:worker"), "agent/skills/review/SKILL.md": skill("review") }, "second");
    const r2 = await h.sync.sync();
    expect(r2).toMatchObject({ added: ["review"], updated: ["deploy"], removed: [] });
    expect(h.store.summary("deploy").scope).toEqual(["role:worker"]);

    h.r.commit({ "agent/skills/review": null }, "third");
    const r3 = await h.sync.sync();
    expect(r3?.removed).toEqual(["review"]);
    expect(h.store.names().sort()).toEqual(["deploy", "mine"]);
  });

  it("reports a missing folder or repository as the sync's error", async () => {
    const h = harness({ path: "nope" });
    h.r.commit({ "agent/skills/deploy/SKILL.md": skill("deploy") }, "first");
    await expect(h.sync.sync()).rejects.toThrow(/no folder "nope"/);
    expect(h.settings.lastError).toMatch(/no folder "nope"/);
    const bad = harness({ url: "/nonexistent/repo" });
    await expect(bad.sync.sync()).rejects.toThrow();
    expect(bad.settings.lastError).toBeTruthy();
  });

  it("polls the branch head and syncs only when it moved", async () => {
    const h = harness();
    h.r.commit({ "agent/skills/deploy/SKILL.md": skill("deploy") }, "first");
    await h.sync.poll();
    expect(h.push).toHaveBeenCalledTimes(1);
    await h.sync.poll();
    expect(h.push).toHaveBeenCalledTimes(1);
    h.r.commit({ "agent/skills/deploy/SKILL.md": skill("deploy", "\n# changed") }, "second");
    await h.sync.poll();
    expect(h.push).toHaveBeenCalledTimes(2);
  });

  it("parses the script's output and checks the settings", () => {
    expect(parseSkillsOutput("sha abc1234\nnopath\n")).toEqual({ sha: "abc1234", archive: null });
    expect(() => parseSkillsOutput("hello\n")).toThrow(/didn't report/);
    expect(validateSkillsGit({ enabled: true, url: "https://git.example.com/t/skills.git", branch: "main", path: "agent/skills", env: "dev" })).toBeNull();
    expect(validateSkillsGit({ enabled: true, url: "https://tok@git.example.com/t/s.git", branch: "", path: "", env: "dev" })).toMatch(/credentials/);
    expect(validateSkillsGit({ enabled: false, url: "", branch: "-x", path: "", env: "" })).toMatch(/branch/);
    expect(validateSkillsGit({ enabled: false, url: "", branch: "", path: "../etc", env: "" })).toMatch(/plain path/);
    expect(validateSkillsGit({ enabled: true, url: "https://g/x.git", branch: "", path: "", env: "" })).toMatch(/environment/);
    expect(SKILLS_GIT_SCRIPT).toContain("--depth 1");
    expect(SKILLS_GIT_HEAD_SCRIPT).toContain("ls-remote");
    expect(loadSkillsGit({}).webhookSecret).toMatch(/^[0-9a-f]{48}$/);
  });
});

describe("skill scopes", () => {
  it("reads t3m-scope tags and flags unknown ones", () => {
    expect(parseScope(parseFrontmatter(skill("x", "\nt3m-scope: role:worker, feature:ptero")))).toEqual({ tags: ["role:worker", "feature:ptero"], invalid: [] });
    expect(parseScope(parseFrontmatter(skill("x")))).toBeNull();
    expect(skillIssues("x", skill("x", "\nt3m-scope: team:web"))).toEqual([
      "t3m-scope has tags T3 Manager doesn't know: team:web (use env:, owner:, role: or feature:)",
      "t3m-scope has no valid tags, so no environment gets this skill",
    ]);
  });

  it("lists scoped skills in the generation for agent-guidance.sh", () => {
    const store = new SkillStore(path.join(tmp("t3m-skillstore-"), "skills"));
    store.create("open", "For everyone.");
    store.create("bots", "For workers.");
    store.writeFile("bots", "SKILL.md", Buffer.from(skill("bots", "\nt3m-scope: role:worker env:ci")));
    const b = store.bundle();
    const scopes = b.files.find((f) => f.name.endsWith(`/${b.gen}/.scopes`));
    expect(scopes?.content?.toString()).toBe("bots\trole:worker,env:ci\n");
    expect(store.summary("bots").scope).toEqual(["role:worker", "env:ci"]);
    expect(store.summary("open").scope).toBeUndefined();
  });
});
