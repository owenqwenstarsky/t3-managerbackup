/**
 * Contract test against the real sandbox provider (boat.dev), end to end:
 * the agents' Manager (images/t3-env/sandbox-mcp) talks to an in-process hub
 * through its HubClient, and the hub talks to the provider with the key, as
 * in production. Run by .github/workflows/sandbox-live.yml (weekly + manual)
 * to catch SDK/API drift before agents hit it.
 *
 *   SANDBOX_API_KEY=boat_... [SANDBOX_API_URL=...] [SANDBOX_SNAPSHOT=...] npm run test:sandbox-live
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig, type SandboxConfig } from "../../../../images/t3-env/sandbox-mcp/src/config.js";
import { HubClient, hubCall } from "../../../../images/t3-env/sandbox-mcp/src/hubclient.js";
import { LABEL_ENV, LABEL_MANAGED, LABEL_SESSION, Manager } from "../../../../images/t3-env/sandbox-mcp/src/manager.js";
import { createHub, type Hub } from "../../src/app.js";
import { hashToken } from "../../src/auth.js";
import { createSandboxModule } from "../../src/modules/sandbox/index.js";
import { isLive, SdkClient } from "../../src/modules/sandbox/provider.js";

const apiKey = process.env.SANDBOX_API_KEY ?? "";
const envName = `ci-${process.env.GITHUB_RUN_ID ?? process.pid}`;
const token = "live-token";
const moduleConfig = {
  apiKey: apiKey || "unset", // the suite is skipped without a key
  ...(process.env.SANDBOX_API_URL ? { apiUrl: process.env.SANDBOX_API_URL } : {}),
  maxSandboxes: 1,
  autoStopMinutes: 10,
  maxCommandTimeoutSec: 300,
  defaultSize: "small",
  maxSize: "small",
  ...(process.env.SANDBOX_SNAPSHOT ? { defaultSnapshot: process.env.SANDBOX_SNAPSHOT } : {}),
};

describe.skipIf(!apiKey)("sandbox provider contract", () => {
  const client = new SdkClient(moduleConfig);
  const repo = mkdtempSync(path.join(tmpdir(), "t3m-live-"));
  let hub: Hub;
  let srv: Server;
  let cfg: SandboxConfig;
  let m: Manager;
  let sandboxId = "";

  beforeAll(async () => {
    hub = createHub({ managementKey: "live", modules: [createSandboxModule()], log: () => {} });
    srv = createServer((req, res) => void hub.agent(req, res));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    hub.store.replace({ modules: { sandbox: moduleConfig }, envs: [{ name: envName, tokenHash: hashToken(token), modules: ["sandbox"] }] });
    const access = { url, token };
    cfg = parseConfig(await hubCall(access, "config", {}), access);
    m = new Manager({ loadConfig: () => cfg, clientFor: (c) => new HubClient(c), cwd: () => repo });
  });

  afterAll(async () => {
    await m?.cleanup();
    await hub?.close();
    srv?.close();
  });

  it("creates a labelled sandbox and enforces the cap", async () => {
    expect(cfg.envName).toBe(envName);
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
