import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHub, type Hub } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import { createCodemapModule } from "../src/modules/codemap/index.js";
import { findRepo, normalizeRemote } from "../src/modules/codemap/remote.js";
import { missingHeadings, REQUIRED_HEADINGS } from "../src/modules/codemap/store.js";
import { citedPaths, outlineOf, searchText, sectionOf } from "../src/modules/codemap/tools.js";

const SECRET = "mgmt";
const MAPPER = "mapper-token";
const READER = "reader-token";
const SHA1 = "1111111111111111111111111111111111111111";
const SHA2 = "2222222222222222222222222222222222222222";
const SHA3 = "3333333333333333333333333333333333333333";

let clock = Date.parse("2026-11-19T12:00:00Z");
let dataDir: string;
let hub: Hub;
let agentSrv: Server;
let adminSrv: Server;
let agentUrl = "";
let adminUrl = "";
const clients: Client[] = [];

function mapText(extra = ""): string {
  return `${REQUIRED_HEADINGS.map((h) => `## ${h}\n\n${h} text.${h === "Components" ? "\n\n### Dashboard\n\napps/dashboard: the web UI.\n\n### Hub\n\nservices/mcp-hub: MCP tools." : ""}\n`).join("\n")}${extra}`;
}

async function listen(handler: (req: never, res: never) => Promise<void>): Promise<[Server, string]> {
  const s = createServer((req, res) => void handler(req as never, res as never));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return [s, `http://127.0.0.1:${(s.address() as AddressInfo).port}`];
}

async function admin(route: string, body: Record<string, unknown> = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${adminUrl}/admin/modules/codemap/${route}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

interface RepoCfg {
  headSha?: string;
  running?: { targetSha: string; startedAt: number };
}

async function pushState(core: RepoCfg = {}) {
  const res = await fetch(`${adminUrl}/admin/state`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      modules: {
        codemap: {
          repos: [
            { id: "core", title: "BloxBlast core", remotes: ["git.example.com/bloxblast/core"], defaultBranch: "master", headSeenAt: clock - 60_000, ...core },
            { id: "web", title: "Website", remotes: ["git.example.com/bloxblast/web"], defaultBranch: "main" },
          ],
        },
      },
      envs: [
        { name: "mapper", tokenHash: hashToken(MAPPER), modules: ["codemap"] },
        { name: "reader", tokenHash: hashToken(READER), modules: ["codemap"] },
      ],
    }),
  });
  expect(res.status).toBe(200);
}

async function connect(token: string): Promise<Client> {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${agentUrl}/mcp/codemap`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const c = await connect(token);
  const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content.map((x) => x.text).join("\n"), isError: r.isError === true };
}

async function tools(token: string): Promise<string[]> {
  const c = await connect(token);
  return (await c.listTools()).tools.map((t) => t.name).sort();
}

async function startRun(body: Record<string, unknown> = {}): Promise<{ run: string; runId: string }> {
  const r = await admin("start-run", { repo: "core", env: "mapper", targetSha: SHA1, ...body });
  expect(r.status).toBe(200);
  return r.json as { run: string; runId: string };
}

/** Publishes a first map at SHA1. */
async function firstMap(): Promise<void> {
  const { run } = await startRun();
  expect((await call(MAPPER, "codemap_write", { run, content: mapText() })).isError).toBe(false);
  expect((await call(MAPPER, "codemap_publish", { run, summary: "First map." })).isError).toBe(false);
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "codemap-"));
  hub = createHub({ dataDir, managementKey: SECRET, modules: [createCodemapModule({ dataDir, now: () => clock })], log: () => {}, now: () => clock });
  [agentSrv, agentUrl] = await listen(hub.agent);
  [adminSrv, adminUrl] = await listen(hub.admin);
});

beforeEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await admin("delete", { repo: "core" }).catch(() => {});
  await pushState({ headSha: SHA1 });
});

afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await hub.close();
  agentSrv.closeAllConnections();
  adminSrv.closeAllConnections();
  agentSrv.close();
  adminSrv.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("remotes", () => {
  it("normalizes every remote form to host/owner/name", () => {
    for (const r of [
      "https://git.example.com/BloxBlast/core.git",
      "https://owen:tok@git.example.com:3000/bloxblast/core/",
      "git@git.example.com:bloxblast/core.git",
      "ssh://git@git.example.com:2222/bloxblast/core",
      "  git.example.com:BloxBlast/Core  ",
    ]) {
      expect(normalizeRemote(r), r).toBe("git.example.com/bloxblast/core");
    }
    expect(normalizeRemote("bloxblast/core")).toBeUndefined();
    expect(normalizeRemote("https://git.example.com/core")).toBeUndefined();
    expect(normalizeRemote("https://git.example.com/a/../b")).toBeUndefined();
  });

  it("finds a repo by id, remote, owner/name or name, and refuses ambiguity", () => {
    const repos = [
      { id: "core", title: "Core", remotes: ["git.example.com/bloxblast/core"] },
      { id: "core-fork", title: "Fork", remotes: ["github.com/someone/core"] },
      { id: "sub", title: "Sub", remotes: ["git.example.com/gitea/team/sub"] },
    ];
    const id = (q: string) => {
      const r = findRepo(repos, q);
      return "repo" in r ? r.repo.id : `?${r.candidates.map((c) => c.id).join(",")}`;
    };
    expect(id("core-fork")).toBe("core-fork");
    expect(id("git@git.example.com:bloxblast/core.git")).toBe("core");
    expect(id("bloxblast/core")).toBe("core");
    expect(id("core")).toBe("core");
    expect(id("CORE.git")).toBe("?core,core-fork");
    expect(id("https://git.example.com/team/sub")).toBe("sub");
    expect(id("nope/nothing")).toBe("?");
    // Another host for the same owner/name (an internal URL, say) still finds it, unless that's ambiguous.
    expect(id("http://gitea:3000/team/sub.git")).toBe("sub");
    expect(id("http://gitea:3000/bloxblast/core.git")).toBe("core");
    const twoHosts = [...repos, { id: "core-gh", title: "Mirror", remotes: ["github.com/bloxblast/core"] }];
    const r = findRepo(twoHosts, "http://gitea:3000/bloxblast/core.git");
    expect("candidates" in r && r.candidates.map((c) => c.id).sort()).toEqual(["core", "core-gh"]);
  });
});

describe("map helpers", () => {
  it("checks the required headings", () => {
    expect(missingHeadings(mapText())).toEqual([]);
    expect(missingHeadings("## Purpose\n## Layout\n")).toContain("Interfaces");
  });

  it("extracts sections and outlines", () => {
    const text = mapText();
    expect(sectionOf(text, "components")).toMatch(/^## Components[\s\S]*### Hub\n\nservices\/mcp-hub: MCP tools\.$/);
    expect(sectionOf(text, "hub")).toBe("### Hub\n\nservices/mcp-hub: MCP tools.");
    expect(sectionOf(text, "nothing")).toBeUndefined();
    expect(outlineOf(text)).toMatch(/## Purpose\n[\s\S]*  ### Dashboard/);
  });
});

describe("codemap tools", () => {
  it("says there's no map yet, and refuses unknown repos helpfully", async () => {
    const r = await call(READER, "codemap_get", { repo: "https://git.example.com/bloxblast/core.git" });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toMatch(/No code map for BloxBlast core \(core\) yet.*Explore the repo as usual/);
    const bad = await call(READER, "codemap_get", { repo: "someone/else" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/isn't a tracked repo.*core \(git\.example\.com\/bloxblast\/core\)/);
  });

  it("lists writer tools only for an environment with an active run", async () => {
    expect(await tools(READER)).toEqual(["codemap_get", "codemap_list", "codemap_search"]);
    expect(await tools(MAPPER)).toEqual(["codemap_get", "codemap_list", "codemap_search"]);
    await startRun();
    expect(await tools(MAPPER)).toEqual(["codemap_delete_part", "codemap_edit", "codemap_get", "codemap_list", "codemap_publish", "codemap_read_draft", "codemap_search", "codemap_write"]);
    expect(await tools(READER)).toEqual(["codemap_get", "codemap_list", "codemap_search"]);
  });

  it("publishes a first map and reports it current, then behind, then running", async () => {
    await firstMap();
    let r = await call(READER, "codemap_get", { repo: "git@git.example.com:bloxblast/core.git" });
    expect(r.text).toContain(`Map:    revision 1, commit ${SHA1}`);
    expect(r.text).toContain("Status: current");
    expect(r.text).toContain(`git diff --stat ${SHA1}..HEAD`);
    expect(r.text).toContain("## Where to start for common tasks");

    await pushState({ headSha: SHA2 });
    r = await call(READER, "codemap_get", { repo: "core" });
    expect(r.text).toContain("Status: behind (map 111111111111, branch 222222222222).");
    expect(r.text).toContain("## Purpose");

    await pushState({ headSha: SHA2, running: { targetSha: SHA2, startedAt: clock - 120_000 } });
    r = await call(READER, "codemap_get", { repo: "core", outline: true });
    expect(r.text).toMatch(/An update to 222222222222 has been running for 2m/);
    expect(r.text).toMatch(/Outline[\s\S]*### Hub/);
    expect(r.text).not.toContain("Purpose text.");

    r = await call(READER, "codemap_get", { repo: "core", section: "Interfaces" });
    expect(r.text).toMatch(/---\n## Interfaces\n\nInterfaces text\.$/);

    const list = await call(READER, "codemap_list");
    expect(list.text).toMatch(/- core: BloxBlast core .* update running, map 111111111111 \(rev 1/);
    expect(list.text).toMatch(/- web: Website .* no map yet, no map/);
  });

  it("only edits an existing map: whole writes are refused unless the run is a rebuild", async () => {
    await firstMap();
    const { run } = await startRun({ targetSha: SHA2, baseSha: SHA1 });
    const draft = await call(MAPPER, "codemap_read_draft", { run });
    expect(draft.text).toMatch(/^\s+1\t## Purpose/);

    const write = await call(MAPPER, "codemap_write", { run, content: mapText("\nnew") });
    expect(write.isError).toBe(true);
    expect(write.text).toMatch(/can't be rewritten: update it with codemap_edit/);

    const miss = await call(MAPPER, "codemap_edit", { run, old_string: "nope", new_string: "x" });
    expect(miss).toMatchObject({ isError: true });
    expect(miss.text).toMatch(/codemap_read_draft/);
    const dup = await call(MAPPER, "codemap_edit", { run, old_string: " text.", new_string: " words." });
    expect(dup.text).toMatch(/appears \d+ times/);

    const edit = await call(MAPPER, "codemap_edit", { run, old_string: "services/mcp-hub: MCP tools.", new_string: "services/mcp-hub: MCP tools (ptero, codemap)." });
    expect(edit).toMatchObject({ isError: false });
    expect(edit.text).toMatch(/1 replacement[\s\S]*ptero, codemap/);

    // Readers still see revision 1 until publish.
    expect((await call(READER, "codemap_get", { repo: "core" })).text).not.toContain("ptero, codemap");
    const status = await admin("run-status", { runId: (await admin("list")).json.repos && ((await admin("get", { repo: "core" })).json.run as { runId: string }).runId });
    expect(status.json).toMatchObject({ state: "running", edits: 1, writes: 0 });

    const pub = await call(MAPPER, "codemap_publish", { run, summary: "Hub now has codemap." });
    expect(pub.text).toMatch(/Published revision 2 .* for commit 222222222222/);
    const got = await call(READER, "codemap_get", { repo: "core" });
    expect(got.text).toContain(`revision 2, commit ${SHA2}`);
    expect(got.text).toContain("ptero, codemap");

    // The run is over: the token no longer works and the writer tools disappear.
    expect((await call(MAPPER, "codemap_edit", { run, old_string: "a", new_string: "b" })).text).toMatch(/no longer active/);
    expect(await tools(MAPPER)).toEqual(["codemap_get", "codemap_list", "codemap_search"]);

    const rebuild = await startRun({ targetSha: SHA3, rebuild: true });
    expect((await call(MAPPER, "codemap_read_draft", { run: rebuild.run })).text).toMatch(/empty.*codemap_write/);
    expect((await call(MAPPER, "codemap_write", { run: rebuild.run, content: mapText("\nRebuilt.") })).isError).toBe(false);
    expect((await call(MAPPER, "codemap_publish", { run: rebuild.run, summary: "Rebuilt." })).isError).toBe(false);
    expect((await call(READER, "codemap_get", { repo: "core" })).text).toContain("Rebuilt.");
  });

  it("scopes run tokens to their environment, their repo and their lifetime", async () => {
    await firstMap();
    const { run, runId } = await startRun({ targetSha: SHA2 });
    // Another environment can't use it (and doesn't even see the tools).
    const other = await connect(READER);
    const r = (await other.callTool({ name: "codemap_edit", arguments: { run, old_string: "Purpose text.", new_string: "x" } })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(await call(MAPPER, "codemap_edit", { run: "cmr_forged-token-value", old_string: "Purpose text.", new_string: "x" })).toMatchObject({ isError: true });
    expect((await call(MAPPER, "codemap_edit", { run: "plain-text-token", old_string: "a", new_string: "b" })).text).toMatch(/isn't a code map run token/);

    // A new run replaces the old one.
    const second = await startRun({ targetSha: SHA3 });
    expect((await call(MAPPER, "codemap_edit", { run, old_string: "Purpose text.", new_string: "x" })).text).toMatch(/no longer active/);
    expect((await admin("run-status", { runId })).json).toMatchObject({ state: "cancelled" });

    // Expiry.
    clock += 61 * 60_000;
    try {
      expect((await call(MAPPER, "codemap_edit", { run: second.run, old_string: "Purpose text.", new_string: "x" })).text).toMatch(/expired/);
      expect((await admin("run-status", { runId: second.runId })).json).toMatchObject({ state: "expired" });
      expect(await tools(MAPPER)).toEqual(["codemap_get", "codemap_list", "codemap_search"]);
    } finally {
      clock -= 61 * 60_000;
    }
  });

  it("checks headings and size on publish, keeps history and rolls back", async () => {
    const { run } = await startRun();
    await call(MAPPER, "codemap_write", { run, content: "## Purpose\n\nOnly this." });
    const pub = await call(MAPPER, "codemap_publish", { run, summary: "x" });
    expect(pub.isError).toBe(true);
    expect(pub.text).toMatch(/missing these sections.*Layout/);
    const big = await call(MAPPER, "codemap_write", { run, content: mapText("x".repeat(256 * 1024)) });
    expect(big.isError).toBe(true);
    expect(big.text).toMatch(/limit is 256 KB/);

    await call(MAPPER, "codemap_write", { run, content: mapText() });
    await call(MAPPER, "codemap_publish", { run, summary: "rev 1" });
    for (let i = 2; i <= 7; i++) {
      const next = await startRun({ targetSha: i % 2 ? SHA1 : SHA2 });
      await call(MAPPER, "codemap_edit", { run: next.run, old_string: "Purpose text.", new_string: `Purpose text.\nv${i}` });
      await call(MAPPER, "codemap_publish", { run: next.run, summary: `rev ${i}` });
    }
    const got = await admin("get", { repo: "core" });
    const history = got.json.history as { revision: number }[];
    expect(history.map((h) => h.revision)).toEqual([7, 6, 5, 4, 3]);
    expect(readdirSync(path.join(dataDir, "codemap", "core")).sort()).toEqual(["history", "map.md", "meta.json"]);

    const old = await admin("get", { repo: "core", revision: 4 });
    expect(old.json.map).toContain("v4");
    expect(old.json.map).not.toContain("v5");

    const rb = await admin("rollback", { repo: "core", revision: 4 });
    expect(rb.json.meta).toMatchObject({ revision: 8, commit: SHA2, summary: "Rolled back to revision 4." });
    expect((await call(READER, "codemap_get", { repo: "core" })).text).not.toContain("v5");
    expect((await admin("rollback", { repo: "core", revision: 1 })).status).toBe(400);
  });

  it("validates admin routes", async () => {
    expect((await admin("start-run", { repo: "core", env: "mapper", targetSha: "not-a-sha" })).status).toBe(400);
    expect((await admin("start-run", { repo: "ghost", env: "mapper", targetSha: SHA1 })).status).toBe(400);
    expect((await admin("start-run", { repo: "../etc", env: "mapper", targetSha: SHA1 })).status).toBe(400);
    const list = await admin("list");
    expect(list.json.repos).toEqual([
      { id: "core", meta: null, run: null },
      { id: "web", meta: null, run: null },
    ]);
    const { runId } = await startRun();
    expect((await admin("cancel-run", { repo: "core", runId })).json).toEqual({ cancelled: true });
    expect((await admin("run-status", { runId })).json).toMatchObject({ state: "cancelled" });
  });
});

describe("parts, search and cited paths", () => {
  it("finds cited repository paths, not prose, URLs, globs or commands", () => {
    const text = "Use `apps/dashboard/server/index.ts:42`, `services/mcp-hub/`, `./scripts/build.sh`, `README.md`, `a/b`, `owner/name`, " +
      "`https://x.y/z`, `src/**/*.ts`, `npm run build`, `--flag/x`, `~/.claude/x.json`, `/etc/passwd`, `deploy/docker-compose.yml`.";
    expect(citedPaths(text)).toEqual(["apps/dashboard/server/index.ts", "deploy/docker-compose.yml", "scripts/build.sh", "services/mcp-hub"]);
  });

  it("searches lines with the heading they're under", () => {
    const hits = searchText("## Layout\n- apps/x\n## Data\n```\n## not a heading\n```\nPostgres apps/y\n", (l) => l.includes("apps/"));
    expect(hits).toEqual([
      { line: 2, heading: "Layout", text: "- apps/x" },
      { line: 7, heading: "Data", text: "Postgres apps/y" },
    ]);
  });

  it("writes, edits, publishes and reads parts, and keeps them through edit-only runs", async () => {
    const { run } = await startRun();
    await call(MAPPER, "codemap_write", { run, content: mapText("\nParts: dashboard.\n") });
    expect((await call(MAPPER, "codemap_write", { run, part: "dashboard", content: "# Dashboard\n## Routes\nserver/index.ts holds the route table.\n" })).isError).toBe(false);
    expect((await call(MAPPER, "codemap_write", { run, part: "Bad Name", content: "x" })).text).toMatch(/isn't a valid part name/);
    const draft = await call(MAPPER, "codemap_read_draft", { run });
    expect(draft.text).toMatch(/^Parts in the draft: dashboard/);
    const pub = await call(MAPPER, "codemap_publish", { run, summary: "First map with a part." });
    expect(pub.text).toMatch(/and 1 part/);

    const main = await call(READER, "codemap_get", { repo: "core" });
    expect(main.text).toMatch(/Parts: dashboard\. Read one with part/);
    const part = await call(READER, "codemap_get", { repo: "core", part: "dashboard", section: "Routes" });
    expect(part.text).toMatch(/## Routes\nserver\/index\.ts holds the route table\.$/);
    expect((await call(READER, "codemap_get", { repo: "core", part: "nope" })).text).toMatch(/no part "nope"\. Parts: dashboard/);

    // An edit-only run starts from the published parts; an existing part can't be rewritten, only edited.
    const second = await startRun({ targetSha: SHA2, baseSha: SHA1 });
    expect((await call(MAPPER, "codemap_write", { run: second.run, part: "dashboard", content: "# x" })).text).toMatch(/already exists/);
    expect((await call(MAPPER, "codemap_edit", { run: second.run, part: "dashboard", old_string: "route table", new_string: "route table and USER_ROUTES" })).isError).toBe(false);
    expect((await call(MAPPER, "codemap_write", { run: second.run, part: "hub", content: "# Hub\nservices/mcp-hub/src/app.ts\n" })).isError).toBe(false);
    expect((await call(MAPPER, "codemap_publish", { run: second.run, summary: "More." })).text).toMatch(/and 2 parts/);
    expect((await call(READER, "codemap_get", { repo: "core", part: "dashboard" })).text).toContain("USER_ROUTES");

    // A third run deletes a part.
    const third = await startRun({ targetSha: SHA3, baseSha: SHA2 });
    expect((await call(MAPPER, "codemap_delete_part", { run: third.run, part: "hub" })).isError).toBe(false);
    await call(MAPPER, "codemap_publish", { run: third.run, summary: "Hub merged." });
    expect((await call(READER, "codemap_get", { repo: "core" })).text).toMatch(/Parts: dashboard\./);
    expect(readdirSync(path.join(dataDir, "codemap", "core", "parts"))).toEqual(["dashboard.md"]);

    // Rolling back brings the old parts back.
    const rb = await admin("rollback", { repo: "core", revision: 2 });
    expect(rb.status).toBe(200);
    expect((await call(READER, "codemap_get", { repo: "core", part: "hub" })).isError).toBe(false);
  });

  it("searches every map and part, by text or regex", async () => {
    const { run } = await startRun();
    await call(MAPPER, "codemap_write", { run, content: mapText() });
    await call(MAPPER, "codemap_write", { run, part: "dashboard", content: "# Dashboard\n## Routes\nUSER_ROUTES lists what users may call.\n" });
    await call(MAPPER, "codemap_publish", { run, summary: "x" });
    const r = await call(READER, "codemap_search", { query: "user_routes" });
    expect(r.text).toBe("core/dashboard:3  [Routes]  USER_ROUTES lists what users may call.");
    const re = await call(READER, "codemap_search", { query: "services/mcp-h(ub|ab)", regex: true, repo: "core" });
    expect(re.text).toMatch(/^core:\d+  \[Hub\]  services\/mcp-hub: MCP tools\.$/);
    expect((await call(READER, "codemap_search", { query: "zzz-none" })).text).toMatch(/No lines in any map/);
    expect((await call(READER, "codemap_search", { query: "(?=x)", regex: true })).text).toMatch(/lookahead/);
    const limited = await call(READER, "codemap_search", { query: "text", limit: 2 });
    expect(limited.text.split("\n")).toHaveLength(3);
    expect(limited.text).toMatch(/more; narrow the query/);
  });

  it("gives the dashboard the paths a map cites", async () => {
    const { run } = await startRun();
    await call(MAPPER, "codemap_write", { run, content: mapText("\nSee `apps/dashboard/server/index.ts`.\n") });
    await call(MAPPER, "codemap_write", { run, part: "hub", content: "# Hub\n`services/mcp-hub/src/app.ts`\n" });
    await call(MAPPER, "codemap_publish", { run, summary: "x" });
    const r = await admin("paths", { repo: "core" });
    expect(r.json).toMatchObject({ commit: SHA1, paths: ["apps/dashboard/server/index.ts", "services/mcp-hub/src/app.ts"] });
    expect((await admin("paths", { repo: "web" })).json).toMatchObject({ commit: null, paths: [] });
  });
});
