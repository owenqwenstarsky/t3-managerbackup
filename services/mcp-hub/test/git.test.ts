import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHub, type Hub } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import { createGitModule } from "../src/modules/git/index.js";
import { gitConfigSchema, applyGitScope } from "../src/modules/git/config.js";
import { GitCredentials } from "../src/modules/git/credentials.js";
import { pkt } from "../src/modules/git/receive.js";
import { close, listen } from "./broker-helpers.js";

const run = promisify(execFile);
const TOKEN = "t3mh_test_environment";
const BASIC = `Basic ${Buffer.from(`any:${TOKEN}`).toString("base64")}`;
const UPSTREAM = `Basic ${Buffer.from("service:upstream-secret").toString("base64")}`;
let root: string;
let origin: string;
let local: string;
let bare: string;
let url: string;
let backend: Server;
let agent: Server;
let hub: Hub;
let backendCalls = 0;
let host: string;
const git = (cwd: string, ...args: string[]) => run("git", ["-C", cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } });

function state(scope: unknown = { repos: ["owner/repo"] }) {
  hub.store.replace({
    modules: { git: { hosts: [{ host, scheme: "http", auth: { kind: "token", username: "service", token: "upstream-secret" } }], gitea: [], protectedBranches: ["master", "main"], defaultAllow: ["*"] } },
    envs: [{ name: "alice", tokenHash: hashToken(TOKEN), modules: ["git"], scopes: { git: scope } }],
  });
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "t3m-git-"));
  const seed = path.join(root, "seed");
  bare = path.join(root, "owner", "repo.git");
  local = path.join(root, "clone");
  await mkdir(seed);
  await mkdir(path.dirname(bare));
  await git(seed, "init", "-b", "master");
  await git(seed, "config", "user.name", "Test");
  await git(seed, "config", "user.email", "test@example.com");
  await writeFile(path.join(seed, "README"), "hello\n");
  await git(seed, "add", "README");
  await git(seed, "commit", "-m", "seed");
  await git(seed, "branch", "main");
  await git(root, "clone", "--bare", seed, bare);
  await git(bare, "config", "http.receivepack", "true");
  const upstream = await listen((req, res) => {
    if (req.headers.authorization !== UPSTREAM) { res.writeHead(401); res.end("missing upstream credential"); return; }
    backendCalls++;
    const target = new URL(req.url!, "http://backend");
    const child = spawn("git", ["http-backend"], { env: {
      ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REQUEST_METHOD: req.method,
      PATH_INFO: target.pathname, QUERY_STRING: target.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: req.headers["content-length"] ?? "", HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""),
      HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""), REMOTE_USER: "service", REMOTE_ADDR: "127.0.0.1",
    } });
    req.pipe(child.stdin);
    child.stdin.on("error", () => {});
    let headers = Buffer.alloc(0);
    const readHeaders = (chunk: Buffer) => {
      headers = Buffer.concat([headers, chunk]);
      const end = headers.indexOf("\r\n\r\n");
      if (end < 0) return;
      child.stdout.off("data", readHeaders);
      const fields = headers.subarray(0, end).toString().split("\r\n");
      let status = 200;
      for (const field of fields) {
        const at = field.indexOf(":");
        const key = field.slice(0, at);
        const value = field.slice(at + 1).trim();
        if (key.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else res.setHeader(key, value);
      }
      res.writeHead(status);
      res.write(headers.subarray(end + 4));
      child.stdout.pipe(res);
    };
    child.stdout.on("data", readHeaders);
    child.on("error", () => res.destroy());
  });
  backend = upstream.server;
  host = new URL(upstream.url).host;
  hub = createHub({ managementKey: "secret", modules: [createGitModule()], log: () => {} });
  const listener = await listen((req, res) => void hub.agent(req, res));
  agent = listener.server;
  url = listener.url;
  origin = `${url}/git/${host}/owner/repo.git`;
  state();
}, 30_000);

afterAll(async () => {
  await hub?.close();
  if (agent) await close(agent);
  if (backend) await close(backend);
  if (root) await rm(root, { recursive: true, force: true });
});

describe("git smart HTTP broker against real git http-backend", () => {
  it("clones and fetches with injected upstream credentials", async () => {
    await git(root, "-c", `http.extraHeader=Authorization: ${BASIC}`, "clone", origin, local);
    await git(local, "config", "http.extraHeader", `Authorization: ${BASIC}`);
    await git(local, "config", "user.name", "Test");
    await git(local, "config", "user.email", "test@example.com");
    await git(local, "fetch", "origin");
    expect((await git(local, "show", "HEAD:README")).stdout).toBe("hello\n");
    expect(backendCalls).toBeGreaterThan(1);
  });

  it("pushes a feature branch and audits its ref", async () => {
    await git(local, "checkout", "-b", "feature");
    await git(local, "commit", "--allow-empty", "-m", "feature");
    await git(local, "push", "origin", "feature");
    expect((await git(bare, "rev-parse", "feature")).stdout).toBe((await git(local, "rev-parse", "HEAD")).stdout);
    expect(hub.audit.since(0).entries).toEqual(expect.arrayContaining([expect.objectContaining({
      action: "git.push", env: "alice", module: "git", target: `${host}/owner/repo`, outcome: "ok",
      detail: { refs: [expect.objectContaining({ ref: "refs/heads/feature", result: "ok" })] },
    })]));
  });

  it.each(["master", "main"])("refuses a push to %s with remote rejected, without changing upstream", async (branch) => {
    const before = (await git(bare, "rev-parse", branch)).stdout;
    const result = await git(local, "push", "origin", `HEAD:${branch}`).then(() => "unexpected success", (error) => error.stderr as string);
    expect(result).toContain("[remote rejected]");
    expect(result).toContain("blocked by T3 Manager: push to a branch and open a pull request");
    expect((await git(bare, "rev-parse", branch)).stdout).toBe(before);
  });

  it("refuses deleting master and all refs in a mixed push", async () => {
    const deletion = await git(local, "push", "origin", ":master").then(() => "unexpected success", (error) => error.stderr as string);
    expect(deletion).toContain("[remote rejected]");
    expect((await git(bare, "rev-parse", "master")).stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    const mixed = await git(local, "push", "origin", "HEAD:feature-mixed", "HEAD:main").then(() => "unexpected success", (error) => error.stderr as string);
    expect(mixed).toContain("blocked: another ref in this push was refused");
    expect((await git(bare, "for-each-ref", "refs/heads/feature-mixed")).stdout).toBe("");
    expect(hub.audit.since(0).entries.some((entry) => entry.action === "git.denied")).toBe(true);
  });

  it("inspects gzip requests, including non-sideband report-status-v2", async () => {
    const sha = (await git(bare, "rev-parse", "master")).stdout.trim();
    const body = gzipSync(Buffer.concat([pkt(`${sha} ${"0".repeat(40)} refs/heads/master\0report-status-v2\n`), Buffer.from("0000")]));
    const response = await fetch(`${origin}/git-receive-pack`, { method: "POST", headers: { Authorization: BASIC, "Content-Type": "application/x-git-receive-pack-request", "Content-Encoding": "gzip" }, body });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-git-receive-pack-result");
    expect(await response.text()).toContain("ng refs/heads/master blocked by T3 Manager");
    const emptyPack = Buffer.concat([Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])]);
    const accepted = gzipSync(Buffer.concat([pkt(`${"0".repeat(40)} ${sha} refs/heads/gzip-feature\0report-status\n`), Buffer.from("0000"), emptyPack, createHash("sha1").update(emptyPack).digest()]));
    const forwarded = await fetch(`${origin}/git-receive-pack`, { method: "POST", headers: { Authorization: BASIC, "Content-Type": "application/x-git-receive-pack-request", "Content-Encoding": "gzip" }, body: accepted });
    expect(await forwarded.text()).toContain("ok refs/heads/gzip-feature");
    expect((await git(bare, "rev-parse", "gzip-feature")).stdout.trim()).toBe(sha);
  });

  it("authenticates Basic passwords, Bearer and token; refuses unknown hosts and disallowed repos", async () => {
    for (const authorization of [undefined, "Bearer wrong", `Basic ${Buffer.from("user:wrong").toString("base64")}`]) {
      const response = await fetch(`${origin}/info/refs?service=git-upload-pack`, { headers: authorization ? { authorization } : {} });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("Basic");
    }
    for (const authorization of [`Bearer ${TOKEN}`, `token ${TOKEN}`]) {
      expect((await fetch(`${origin}/info/refs?service=git-upload-pack`, { headers: { authorization } })).status).toBe(200);
    }
    expect((await fetch(`${url}/git/unknown.example/owner/repo/info/refs?service=git-upload-pack`, { headers: { authorization: BASIC } })).status).toBe(404);
    expect((await fetch(`${url}/git/${host.replace(":", "%3A")}/owner/repo.git/info/refs?service=git-upload-pack`, { headers: { authorization: BASIC } })).status).toBe(200);
    const calls = backendCalls;
    expect((await fetch(`${url}/git/${host}/other/secret/info/refs?service=git-upload-pack`, { headers: { authorization: BASIC } })).status).toBe(403);
    expect(backendCalls).toBe(calls);
    state({ repos: "*" });
    expect((await fetch(`${origin}/info/refs?service=git-upload-pack`, { headers: { authorization: BASIC } })).status).toBe(403);
    state();
  });
});

describe("GitHub App installation token", () => {
  it("signs an RS256 JWT, injects an installation token and caches it", async () => {
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    let minted = 0;
    const api = await listen((req, res) => {
      minted++;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("/app/installations/42/access_tokens");
      const jwt = req.headers.authorization!.slice("Bearer ".length);
      const [header, payload, signature] = jwt.split(".") as [string, string, string];
      expect(JSON.parse(Buffer.from(header, "base64url").toString())).toMatchObject({ alg: "RS256" });
      expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
      expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toMatchObject({ iss: "123" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ token: "installation-token", expires_at: new Date(Date.now() + 60 * 60_000).toISOString() }));
    });
    try {
      const credentials = new GitCredentials();
      const config = { host: "github.example", scheme: "https" as const, auth: { kind: "github-app" as const, appId: "123", installationId: "42", privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), apiUrl: api.url } };
      const expected = `Basic ${Buffer.from("x-access-token:installation-token").toString("base64")}`;
      expect(await credentials.authorization(config)).toBe(expected);
      expect(await credentials.authorization(config)).toBe(expected);
      expect(minted).toBe(1);
    } finally { await close(api.server); }
  });

  it("validates config and fails closed on malformed scopes", () => {
    const config = gitConfigSchema.parse({ hosts: [], gitea: [], protectedBranches: ["master", "main"], defaultAllow: ["*"] });
    expect(applyGitScope(config, { repos: null }).defaultAllow).toEqual([]);
    expect(applyGitScope(config, undefined).defaultAllow).toEqual(["*"]);
  });
});
