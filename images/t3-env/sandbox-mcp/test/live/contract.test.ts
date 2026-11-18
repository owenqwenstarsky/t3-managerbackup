/**
 * Contract test against the real sandbox provider (boat.dev), through the
 * same Manager the MCP tools use. Run by .github/workflows/sandbox-live.yml
 * (weekly + manual) to catch SDK/API drift before agents hit it.
 *
 *   SANDBOX_API_KEY=boat_... [SANDBOX_API_URL=...] [SANDBOX_SNAPSHOT=...] npm run test:live
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config.js";
import { SdkClient, isLive } from "../../src/provider.js";
import { LABEL_ENV, LABEL_MANAGED, LABEL_SESSION, Manager } from "../../src/manager.js";

const apiKey = process.env.SANDBOX_API_KEY ?? "";
const envName = `ci-${process.env.GITHUB_RUN_ID ?? process.pid}`;
const cfg = parseConfig({
  enabled: true,
  apiKey: apiKey || "unset", // the suite is skipped without a key
  apiUrl: process.env.SANDBOX_API_URL || undefined,
  envName,
  maxSandboxes: 1,
  autoStopMinutes: 10,
  maxCommandTimeoutSec: 300,
  defaultSize: "small",
  maxSize: "small",
  defaultSnapshot: process.env.SANDBOX_SNAPSHOT || undefined,
});

describe.skipIf(!apiKey)("sandbox provider contract", () => {
  const client = new SdkClient(cfg);
  const repo = mkdtempSync(path.join(tmpdir(), "t3m-live-"));
  const m = new Manager({ loadConfig: () => cfg, clientFor: () => client, cwd: () => repo });
  let sandboxId = "";

  afterAll(async () => {
    await m.cleanup();
  });

  it("creates a labelled sandbox and enforces the cap", async () => {
    const r = await m.create({});
    sandboxId = r.sandboxId;
    const s = await client.get(sandboxId);
    expect(s.labels).toMatchObject({ [LABEL_MANAGED]: "1", [LABEL_ENV]: envName, [LABEL_SESSION]: m.sessionId });
    expect(["ready", "idle", "running"]).toContain(s.state);
    expect(s.size).toBe("small");
    await expect(m.create({})).rejects.toThrow(/limit is 1/);
  });

  it("uploads a repository bundle and runs commands in it", async () => {
    const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
    g("init", "-q", "-b", "main");
    g("config", "user.email", "ci@t3m");
    g("config", "user.name", "ci");
    writeFileSync(path.join(repo, "check.sh"), "git log -1 --format=%s && echo ok && echo to-stderr >&2\n");
    g("add", ".");
    g("commit", "-q", "-m", "contract");
    const up = await m.uploadRepo({ sandboxId });
    expect(up.commit).toBe(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());

    const r = await m.exec({ sandboxId, command: "sh check.sh && echo report > report.txt", timeoutSec: 120 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("contract\nok\n");
    expect(r.stderr).toBe("to-stderr\n");

    const t = await m.exec({ sandboxId, command: "sleep 120", timeoutSec: 5 });
    expect(t.timedOut).toBe(true);
  });

  it("downloads a file, also from outside the home directory", async () => {
    const d = await m.download({ sandboxId, remotePath: "repo/report.txt", localPath: path.join(repo, "out/report.txt") });
    expect(readFileSync(d.localPath, "utf8")).toBe("report\n");
    const o = await m.download({ sandboxId, remotePath: "/etc/os-release", localPath: path.join(repo, "out/os-release") });
    expect(readFileSync(o.localPath, "utf8")).toMatch(/ID=/);
  });

  it("lists the sandbox and keeps it alive", async () => {
    const l = await m.list();
    expect(l.sandboxes.map((s) => s.sandboxId)).toEqual([sandboxId]);
    await client.extend(sandboxId, 600);
  });

  it("deletes the sandbox and leaves nothing labelled behind", async () => {
    await m.remove(sandboxId);
    const left = (await client.list({ [LABEL_ENV]: envName })).filter(isLive);
    expect(left.map((s) => `${s.id}:${s.state}`)).toEqual([]);
  });
});
