import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHub, type Hub } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import { createGitModule } from "../src/modules/git/index.js";
import { pkt } from "../src/modules/git/receive.js";
import { close, listen } from "./broker-helpers.js";

const TOKEN = "t3mh_gitea_env";
const ID = "012345abcdef";
let hub: Hub;
let api: Server;
let agent: Server;
let url: string;
let apiUrl: string;
const calls: Array<{ method: string; url: string; token?: string; body: string }> = [];
const request = (path: string, method = "GET", body?: unknown) => fetch(`${url}/gitea/${ID}/api/v1${path}`, {
  method, headers: { Authorization: `token ${TOKEN}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
});

beforeAll(async () => {
  const fake = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    calls.push({ method: req.method!, url: req.url!, token: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/repos/owner/repo" && req.method === "GET") res.end(JSON.stringify({ default_branch: "develop" }));
    else { res.statusCode = req.method === "POST" ? 201 : 200; res.end(JSON.stringify({ forwarded: true })); }
  });
  api = fake.server;
  apiUrl = fake.url;
  hub = createHub({ managementKey: "secret", modules: [createGitModule()], log: () => {} });
  hub.store.replace({ modules: { git: {
    hosts: [{ host: new URL(apiUrl).host, scheme: "http", auth: { kind: "token", token: "git-secret" } }],
    gitea: [{ id: ID, url: apiUrl, token: "server-secret" }], protectedBranches: ["master", "main"], defaultAllow: ["owner/*"],
  } }, envs: [{ name: "alice", tokenHash: hashToken(TOKEN), modules: ["git"] }] });
  const listener = await listen((req, res) => void hub.agent(req, res));
  agent = listener.server;
  url = listener.url;
});

afterAll(async () => { await hub.close(); await close(agent); await close(api); });

describe("Gitea API broker", () => {
  it("swaps the environment token and streams PR creation, preserving the query", async () => {
    const response = await request("/repos/owner/repo/pulls?state=open", "POST", { title: "Review me", head: "feature", base: "master" });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ forwarded: true });
    expect(calls.at(-1)).toMatchObject({ token: "token server-secret", method: "POST", url: "/api/v1/repos/owner/repo/pulls?state=open" });
    expect(JSON.parse(calls.at(-1)!.body)).toMatchObject({ head: "feature" });
    expect(hub.audit.since(0).entries).toEqual(expect.arrayContaining([expect.objectContaining({
      action: "gitea.POST", env: "alice", target: "/repos/owner/repo/pulls", detail: { status: 201 }, outcome: "ok",
    })]));
  });

  it.each([
    ["POST", "/repos/owner/repo/pulls/1/merge"],
    ["GET", "/admin/users"],
    ["POST", "/users/alice/tokens"],
    ["POST", "/user/keys"],
    ["GET", "/user/gpg_keys"],
    ["GET", "/repos/owner/repo/branch_protections"],
    ["DELETE", "/repos/owner/repo"],
    ["PATCH", "/repos/owner/repo"],
    ["POST", "/repos/owner/repo/transfer"],
    ["GET", "/repos/owner/repo/keys"],
    ["GET", "/repos/owner/repo/hooks"],
    ["PUT", "/repos/owner/repo/collaborators/alice"],
    ["GET", "/repos/other/private/issues"],
  ])("denies %s %s before forwarding", async (method, path) => {
    const count = calls.length;
    expect((await request(path, method, method === "GET" ? undefined : {})).status).toBe(403);
    expect(calls).toHaveLength(count);
    expect(hub.audit.since(0).entries.at(-1)?.action).toBe("gitea.denied");
    if (method !== "GET") expect(hub.audit.since(0).entries.at(-2)).toMatchObject({ action: `gitea.${method}`, detail: { status: 403 } });
  });

  it("blocks contents writes to master, main and the cached default branch", async () => {
    for (const branch of ["master", "main", "develop", undefined]) {
      for (const method of ["POST", "PUT", "DELETE"]) expect((await request("/repos/owner/repo/contents/README", method, { branch, content: "test" })).status).toBe(403);
    }
    expect(calls.filter((entry) => entry.url === "/api/v1/repos/owner/repo" && entry.method === "GET")).toHaveLength(1);
    expect(calls.some((entry) => entry.url.includes("contents"))).toBe(false);
    const accepted = await request("/repos/owner/repo/contents/README", "PUT", { branch: "feature", content: "test" });
    expect(accepted.status).toBe(200);
    expect(calls.at(-1)?.token).toBe("token server-secret");
  });

  it("blocks diffpatch, merge-upstream and branch delete/rename on protected branches", async () => {
    const count = calls.filter((entry) => !(entry.url === "/api/v1/repos/owner/repo" && entry.method === "GET")).length;
    for (const branch of ["master", "main", "develop", undefined]) {
      expect((await request("/repos/owner/repo/diffpatch", "POST", { branch, content: "diff" })).status).toBe(403);
      expect((await request("/repos/owner/repo/merge-upstream", "POST", { branch })).status).toBe(403);
    }
    for (const branch of ["master", "main", "develop"]) {
      expect((await request(`/repos/owner/repo/branches/${branch}`, "DELETE")).status).toBe(403);
      expect((await request(`/repos/owner/repo/branches/${branch}`, "PATCH", { name: "old" })).status).toBe(403);
    }
    expect(calls.filter((entry) => !(entry.url === "/api/v1/repos/owner/repo" && entry.method === "GET"))).toHaveLength(count);
    expect((await request("/repos/owner/repo/diffpatch", "POST", { branch: "feature", content: "diff" })).status).toBe(201);
    expect((await request("/repos/owner/repo/contents/README", "POST", { branch: "master", new_branch: "feature", content: "x" })).status).toBe(201);
    expect((await request("/repos/owner/repo/contents/README", "POST", { branch: "feature", new_branch: "main", content: "x" })).status).toBe(403);
    expect((await request("/repos/owner/repo/branches/feature", "DELETE")).status).toBe(200);
  });

  it("applies the Gitea default branch to smart HTTP receive-pack too", async () => {
    const response = await fetch(`${url}/git/${new URL(apiUrl).host}/owner/repo.git/git-receive-pack`, {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/x-git-receive-pack-request" },
      body: Buffer.concat([pkt(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/develop\0report-status\n`), Buffer.from("0000")]),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("ng refs/heads/develop blocked by T3 Manager");
    expect(calls.some((entry) => entry.url.includes("receive-pack"))).toBe(false);
  });

  it("caps inspected JSON and rejects ambiguous paths before forwarding", async () => {
    const count = calls.length;
    expect((await request("/repos/owner/repo/contents/README", "PUT", { branch: "feature", content: "x".repeat(1024 * 1024) })).status).toBe(413);
    expect((await request("/repos/owner%2frepo/contents/x", "PUT", { branch: "feature" })).status).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(count);
  });
});
