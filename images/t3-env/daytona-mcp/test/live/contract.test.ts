/**
 * Contract test against the real Daytona API, through the same Manager the
 * MCP tools use. Run by .github/workflows/daytona-live.yml (weekly + manual)
 * to catch SDK/API drift before agents hit it.
 *
 *   DAYTONA_API_KEY=... [DAYTONA_API_URL=...] [DAYTONA_TARGET=...] npm run test:live
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config.js";
import { SdkClient } from "../../src/daytona.js";
import { LABEL_ENV, LABEL_MANAGED, LABEL_SESSION, Manager } from "../../src/manager.js";

const apiKey = process.env.DAYTONA_API_KEY ?? "";
const envName = `ci-${process.env.GITHUB_RUN_ID ?? process.pid}`;
const cfg = parseConfig({
  enabled: true,
  apiKey: apiKey || "unset", // the suite is skipped without a key
  apiUrl: process.env.DAYTONA_API_URL,
  target: process.env.DAYTONA_TARGET,
  envName,
  maxSandboxes: 1,
  autoStopMinutes: 10,
  maxCommandTimeoutSec: 300,
  defaultSnapshot: process.env.DAYTONA_SNAPSHOT,
});

describe.skipIf(!apiKey)("Daytona contract", () => {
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
    expect(s.state).toBe("started");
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

  it("downloads a file", async () => {
    const d = await m.download({ sandboxId, remotePath: "repo/report.txt", localPath: path.join(repo, "out/report.txt") });
    expect(readFileSync(d.localPath, "utf8")).toBe("report\n");
  });

  it("deletes the sandbox and leaves nothing labelled behind", async () => {
    await m.remove(sandboxId);
    const left = (await client.list({ [LABEL_ENV]: envName })).filter((s) => s.state !== "destroyed");
    expect(left.map((s) => `${s.id}:${s.state}`).filter((x) => !x.endsWith(":destroying"))).toEqual([]);
  });
});
