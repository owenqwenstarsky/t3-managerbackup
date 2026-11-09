import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, NOT_CONFIGURED } from "../src/config.js";
import { EXTEND_EVERY_MS, LABEL_ENV, LABEL_MANAGED, LABEL_SESSION, Manager } from "../src/manager.js";
import { describeError } from "../src/provider.js";
import { LocalClient, config } from "./fake.js";

function gitRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "t3m-repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  g("init", "-q", "-b", "feature/x");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(path.join(dir, "a.txt"), "one\n");
  writeFileSync(path.join(dir, "test.sh"), "echo tests-pass; echo warn >&2; exit 3\n");
  g("add", ".");
  g("commit", "-q", "-m", "first");
  return dir;
}

let client: LocalClient;
let cfg = config();
const mgr = (over: Partial<Parameters<typeof config>[0]> = {}) =>
  new Manager({ loadConfig: () => (cfg = config(over)), clientFor: () => client, sessionId: "sess-1", pollMs: 50 });

beforeEach(() => {
  client = new LocalClient();
});
afterEach(async () => {
  for (const id of [...client.boxes.keys()]) await client.remove(id);
});

describe("create", () => {
  it("labels the sandbox, sets the auto-stop deadline and attaches no account secrets", async () => {
    const r = await mgr({ autoStopMinutes: 20 }).create({});
    const p = client.creates[0]!;
    expect(p.labels).toEqual({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice", [LABEL_SESSION]: "sess-1" });
    expect(p.ttlSeconds).toBe(20 * 60);
    expect(p.environment).toBeUndefined();
    expect(p.size).toBe("default");
    expect(r.sandboxId).toBe("sb-1");
    expect(r.resources).toBe("4 vCPU, 8 GB RAM, 51 GB disk");
  });

  it("attaches the provider environment the admin named", async () => {
    await mgr({ providerEnvironment: "ci" }).create({});
    expect(client.creates[0]!.environment).toBe("ci");
  });

  it("enforces the per-environment cap, counting other sessions but not other environments", async () => {
    client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice", [LABEL_SESSION]: "other" });
    client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "bob" });
    client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice" }, "archived");
    const m = mgr({ maxSandboxes: 2 });
    await m.create({});
    await expect(m.create({})).rejects.toThrow(/limit is 2/);
  });

  it("deletes the records of stopped or failed sandboxes of this environment only", async () => {
    const stopped = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice" }, "archived");
    const failed = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice" }, "error");
    const stopping = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice" }, "archiving");
    const bobs = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "bob" }, "archived");
    const l = await mgr().list();
    expect(client.removed.sort()).toEqual([stopped.id, failed.id].sort());
    expect(client.boxes.has(stopping.id)).toBe(true);
    expect(client.boxes.has(bobs.id)).toBe(true);
    expect(l.sandboxes).toEqual([]);
  });

  it("uses the default size and snapshot, and enforces the largest size", async () => {
    const m = mgr({ defaultSnapshot: "web-stack", defaultSize: "small", maxSize: "large", maxSandboxes: 5 });
    await m.create({});
    expect(client.creates[0]).toMatchObject({ size: "small", fromSnapshot: "web-stack" });
    await m.create({ size: "large", fromSnapshot: "other" });
    expect(client.creates[1]).toMatchObject({ size: "large", fromSnapshot: "other" });
    await expect(m.create({ size: "xlarge" })).rejects.toThrow(/above this environment's limit, large/);
    expect(client.creates).toHaveLength(2);
  });

  it("rejects bad environment variable names", async () => {
    await expect(mgr().create({ envVars: { "A B": "x" } })).rejects.toThrow(/Invalid environment variable/);
  });
});

describe("ownership", () => {
  it("refuses sandboxes of other environments or not made by these tools", async () => {
    const bob = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "bob" });
    const manual = client.add({});
    const m = mgr();
    for (const id of [bob.id, manual.id]) {
      await expect(m.remove(id)).rejects.toThrow(/doesn't belong to this environment/);
      await expect(m.exec({ sandboxId: id, command: "true" })).rejects.toThrow(/doesn't belong/);
    }
    expect(client.removed).toEqual([]);
  });

  it("lists only this environment's live sandboxes and marks this session's", async () => {
    client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice", [LABEL_SESSION]: "other" });
    client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "bob" });
    const m = mgr();
    await m.create({});
    const l = await m.list();
    expect(l.sandboxes.map((s) => [s.sandboxId, s.createdByThisSession])).toEqual([
      ["sb-1", false],
      ["sb-3", true],
    ]);
  });

  it("explains a stopped or starting sandbox", async () => {
    const s = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice" }, "archived");
    await expect(mgr().exec({ sandboxId: s.id, command: "true" })).rejects.toThrow(/is archived, not running/);
    const t = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice" }, "provisioning");
    await expect(mgr().exec({ sandboxId: t.id, command: "true" })).rejects.toThrow(/still starting/);
  });
});

describe("upload and exec", () => {
  it("uploads a bundle, runs in the repo by default, and splits stdout/stderr", async () => {
    const repo = gitRepo();
    const m = new Manager({ loadConfig: () => config(), clientFor: () => client, sessionId: "s", pollMs: 50, cwd: () => repo });
    const { sandboxId } = await m.create({});
    const up = await m.uploadRepo({ sandboxId });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    expect(up.commit).toBe(sha);
    expect(up.branch).toBe("feature/x");
    expect(up.warning).toBeUndefined();
    expect(readFileSync(path.join(up.dest, "a.txt"), "utf8")).toBe("one\n");

    const r = await m.exec({ sandboxId, command: "sh test.sh", env: { FOO: "it's" } });
    expect(r.exitCode).toBe(3);
    expect(r.timedOut).toBe(false);
    expect(r.cwd).toBe(up.dest);
    expect(r.stdout).toBe("tests-pass\n");
    expect(r.stderr).toBe("warn\n");
    const e = await m.exec({ sandboxId, command: 'printf %s "$FOO"', env: { FOO: "it's $HOME" } });
    expect(e.stdout).toBe("it's $HOME");
  });

  it("re-uploading moves the checkout to the new commit and warns about uncommitted changes", async () => {
    const repo = gitRepo();
    const m = new Manager({ loadConfig: () => config(), clientFor: () => client, sessionId: "s", pollMs: 50, cwd: () => repo });
    const { sandboxId } = await m.create({});
    await m.uploadRepo({ sandboxId });
    writeFileSync(path.join(repo, "a.txt"), "two\n");
    execFileSync("git", ["commit", "-qam", "second"], { cwd: repo });
    writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    const up = await m.uploadRepo({ sandboxId });
    expect(up.subject).toBe("second");
    expect(up.warning).toMatch(/uncommitted changes that were NOT uploaded \(a\.txt\)/);
    expect(readFileSync(path.join(up.dest, "a.txt"), "utf8")).toBe("two\n");
  });

  it("uploads a detached HEAD and a tag", async () => {
    const repo = gitRepo();
    execFileSync("git", ["tag", "v1"], { cwd: repo });
    execFileSync("git", ["checkout", "-q", "--detach"], { cwd: repo });
    const m = new Manager({ loadConfig: () => config(), clientFor: () => client, sessionId: "s", pollMs: 50, cwd: () => repo });
    const { sandboxId } = await m.create({});
    const a = await m.uploadRepo({ sandboxId });
    expect(a.branch).toBe("t3m-upload");
    const b = await m.uploadRepo({ sandboxId, ref: "v1", dest: "~/tagged" });
    expect(b.commit).toBe(a.commit);
    await expect(m.uploadRepo({ sandboxId, ref: a.commit })).rejects.toThrow(/isn't a branch, tag or HEAD/);
  });

  it("uploads files only with history: false", async () => {
    const repo = gitRepo();
    const m = new Manager({ loadConfig: () => config(), clientFor: () => client, sessionId: "s", pollMs: 50, cwd: () => repo });
    const { sandboxId } = await m.create({});
    const up = await m.uploadRepo({ sandboxId, history: false, dest: "src" });
    expect(up.dest).toBe(path.join(client.boxes.get(sandboxId)!.home, "src"));
    expect(existsSync(path.join(up.dest, "a.txt"))).toBe(true);
    expect(existsSync(path.join(up.dest, ".git"))).toBe(false);
  });

  it("kills a command at its timeout, including its children", async () => {
    const m = mgr();
    const { sandboxId } = await m.create({});
    const r = await m.exec({ sandboxId, command: "echo started; sleep 30 & sleep 30; echo never", timeoutSec: 1 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(r.stdout).toBe("started\n");
    expect(r.stderr).toMatch(/killed after 1s/);
    expect(r.durationSec).toBeLessThan(10);
    const left = execFileSync("sh", ["-c", "pgrep -f 'sleep 3[0]' || true"], { encoding: "utf8" });
    expect(left.trim()).toBe("");
    expect(client.stopped).toHaveLength(1);
  }, 20_000);

  it("moves the auto-stop deadline on use, at most once a minute, and while a command runs", async () => {
    let t = 1_000_000;
    const m = new Manager({ loadConfig: () => config({ autoStopMinutes: 10 }), clientFor: () => client, sessionId: "s", pollMs: 20, now: () => t });
    const { sandboxId } = await m.create({});
    await m.exec({ sandboxId, command: "true" });
    expect(client.extends).toEqual([]); // just created
    t += EXTEND_EVERY_MS;
    await m.exec({ sandboxId, command: "true" });
    await m.list();
    expect(client.extends).toEqual([{ id: sandboxId, ttlSeconds: 600 }]);
    // A long command: the clock moves a minute per poll.
    const poll = setInterval(() => (t += EXTEND_EVERY_MS), 15);
    try {
      await m.exec({ sandboxId, command: "sleep 0.3", timeoutSec: 100_000 });
    } finally {
      clearInterval(poll);
    }
    expect(client.extends.length).toBeGreaterThan(2);
  });

  it("truncates long output to its start and end", async () => {
    const m = mgr();
    const { sandboxId } = await m.create({});
    const r = await m.exec({ sandboxId, command: "echo FIRST; head -c 100000 /dev/zero | tr '\\0' x; echo; echo LAST" });
    expect(r.stdout.startsWith("FIRST\n")).toBe(true);
    expect(r.stdout.trimEnd().endsWith("LAST")).toBe(true);
    expect(r.stdout).toMatch(/bytes omitted; full output in \/tmp\/t3m-logs\//);
    expect(Buffer.byteLength(r.stdout)).toBeLessThan(17 * 1024 + 512);
  });

  it("caps timeoutSec at the admin's limit", async () => {
    const m = mgr({ maxCommandTimeoutSec: 30 });
    const { sandboxId } = await m.create({});
    const r = await m.exec({ sandboxId, command: "true", timeoutSec: 99999 });
    expect(r.exitCode).toBe(0);
  });

  it("downloads a file and refuses to overwrite by default", async () => {
    const local = mkdtempSync(path.join(tmpdir(), "t3m-dl-"));
    const m = new Manager({ loadConfig: () => config(), clientFor: () => client, sessionId: "s", pollMs: 50, cwd: () => local });
    const { sandboxId } = await m.create({});
    await m.exec({ sandboxId, command: "mkdir -p out && echo report > out/r.txt" });
    const d = await m.download({ sandboxId, remotePath: "out/r.txt", localPath: "reports/r.txt" });
    expect(readFileSync(d.localPath, "utf8")).toBe("report\n");
    await expect(m.download({ sandboxId, remotePath: "out/r.txt", localPath: "reports/r.txt" })).rejects.toThrow(/already exists/);
    await expect(m.download({ sandboxId, remotePath: "out", localPath: "dir" })).rejects.toThrow(/is a directory/);
  });

  it("downloads a file from outside the transferable directories through the staging directory", async () => {
    const local = mkdtempSync(path.join(tmpdir(), "t3m-dl-"));
    const elsewhere = mkdtempSync(path.join(tmpdir(), "t3m-elsewhere-"));
    writeFileSync(path.join(elsewhere, "log.txt"), "outside\n");
    const m = new Manager({ loadConfig: () => config(), clientFor: () => client, sessionId: "s", pollMs: 50, cwd: () => local });
    const { sandboxId } = await m.create({});
    const d = await m.download({ sandboxId, remotePath: path.join(elsewhere, "log.txt"), localPath: "log.txt" });
    expect(readFileSync(d.localPath, "utf8")).toBe("outside\n");
    const staging = client.boxes.get(sandboxId)!.staging;
    expect(client.downloads.at(-1)!.startsWith(`${staging}/t3m-dl-`)).toBe(true);
    expect(existsSync(client.downloads.at(-1)!)).toBe(false);
    await expect(m.download({ sandboxId, remotePath: path.join(elsewhere, "nope"), localPath: "x" })).rejects.toThrow(/Couldn't read/);
  });
});

describe("cleanup and configuration", () => {
  it("deletes this session's sandboxes, including ones it only finds by label", async () => {
    const m = mgr({ maxSandboxes: 5 });
    await m.create({});
    const found = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice", [LABEL_SESSION]: "sess-1" });
    const other = client.add({ [LABEL_MANAGED]: "1", [LABEL_ENV]: "alice", [LABEL_SESSION]: "other" });
    const deleted = await m.cleanup();
    expect(deleted.sort()).toEqual(["sb-1", found.id].sort());
    expect(client.boxes.has(other.id)).toBe(true);
  });

  it("still cleans up after sandboxes were disabled mid-session", async () => {
    let enabled = true;
    const m = new Manager({
      loadConfig: () => {
        if (!enabled) throw new ConfigError(NOT_CONFIGURED);
        return config();
      },
      clientFor: () => client,
      sessionId: "s",
    });
    await m.create({});
    enabled = false;
    await expect(m.list()).rejects.toThrow(/Settings → Cloud sandboxes/);
    expect(await m.cleanup()).toEqual(["sb-1"]);
  });

  it("returns the not-configured message as text", () => {
    expect(describeError(new ConfigError(NOT_CONFIGURED))).toBe(NOT_CONFIGURED);
  });
});
