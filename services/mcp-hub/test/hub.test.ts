import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHub, type Hub } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import { createPteroModule } from "../src/modules/ptero/index.js";
import { HttpPanelClient } from "../src/modules/ptero/panel.js";
import { FULL_TOOLS, READ_TOOLS, TOOL_NAMES } from "../src/modules/ptero/tools.js";
import { FakePanel, KEY } from "./fake-panel.js";

const SECRET = "mgmt-secret";
const TOKEN = "env-token-alice";
const LOBBY = "1a2b3c4d";
const SURVIVAL = "9f8e7d6c";
const HIDDEN = "deadbeef";

let panel: FakePanel;
let hub: Hub;
let agentSrv: Server;
let adminSrv: Server;
let agentUrl = "";
let adminUrl = "";
const clients: Client[] = [];

async function listen(handler: (req: never, res: never) => Promise<void>): Promise<[Server, string]> {
  const s = createServer((req, res) => void handler(req as never, res as never));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return [s, `http://127.0.0.1:${(s.address() as AddressInfo).port}`];
}

function pteroConfig(over: Record<string, unknown> = {}) {
  return {
    panelUrl: panel.url,
    apiKey: KEY,
    servers: [
      { id: LOBBY, name: "Lobby", mode: "full", readyPattern: "Done \\(" },
      { id: SURVIVAL, name: "Survival", mode: "read-only" },
    ],
    ...over,
  };
}

async function admin(method: string, path: string, body?: unknown, secret = SECRET): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${adminUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function pushState(modules: string[] = ["ptero"], config = pteroConfig(), scopes?: Record<string, unknown>) {
  const r = await admin("PUT", "/admin/state", {
    publicUrl: agentUrl,
    modules: { ptero: config },
    envs: [
      { name: "alice", tokenHash: hashToken(TOKEN), modules, ...(scopes ? { scopes } : {}) },
      { name: "bob", tokenHash: hashToken("env-token-bob"), modules: [] },
    ],
  });
  expect(r.status).toBe(200);
}

async function connect(token = TOKEN): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${agentUrl}/mcp/ptero`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

let mcp: Client;
async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const r = (await mcp.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
  return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
}

beforeAll(async () => {
  panel = new FakePanel();
  await panel.start();
  panel.addServer({ id: LOBBY, name: "Lobby" });
  panel.addServer({ id: SURVIVAL, name: "Survival" });
  panel.addServer({ id: HIDDEN, name: "Secret Staff Server" });
  panel.setFile(LOBBY, "/server.properties", "level-name=world\nmotd=hi\n");
  panel.setFile(LOBBY, "/world/level.dat", new Uint8Array([1, 2, 3]));
  panel.setFile(LOBBY, "/plugins/Essentials/config.yml", "settings:\n  debug: false\n  motd: Welcome\n");
  panel.setFile(LOBBY, "/logs/latest.log", "[INFO] Starting\n[WARN] Plugin X is outdated\n[ERROR] Could not pass event\njava.lang.NullPointerException\n[INFO] Done\n");
  panel.setFile(LOBBY, "/crash-reports/crash-2026-11-10.txt", "---- Minecraft Crash Report ----");
  panel.setFile(SURVIVAL, "/server.properties", "motd=survival\n");

  hub = createHub({
    managementKey: SECRET,
    modules: [createPteroModule({ clientFor: (c) => new HttpPanelClient(c.panelUrl, c.apiKey, { retryBaseMs: 1 }) })],
    log: () => {},
  });
  [agentSrv, agentUrl] = await listen(hub.agent);
  [adminSrv, adminUrl] = await listen(hub.admin);
  await pushState();
  mcp = await connect();
});

afterEach(async () => {
  while (clients.length > 1) await clients.pop()?.close();
});

afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await hub.close();
  agentSrv.closeAllConnections();
  adminSrv.closeAllConnections();
  agentSrv.close();
  adminSrv.close();
  await panel.stop();
});

describe("hub endpoints", () => {
  it("rejects bad tokens, disabled modules and unknown modules", async () => {
    const post = (path: string, token?: string) =>
      fetch(`${agentUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await post("/mcp/ptero")).status).toBe(401);
    expect((await post("/mcp/ptero", "wrong")).status).toBe(401);
    const bob = await post("/mcp/ptero", "env-token-bob");
    expect(bob.status).toBe(403);
    expect(JSON.stringify(await bob.json())).toMatch(/Settings → Pterodactyl/);
    expect((await post("/mcp/sandbox", TOKEN)).status).toBe(404);
    expect((await fetch(`${agentUrl}/mcp/ptero`, { headers: { Authorization: `Bearer ${TOKEN}`, Accept: "text/event-stream" } })).status).toBe(405);
    expect((await fetch(`${agentUrl}/healthz`)).status).toBe(200);
  });

  it("protects the admin API", async () => {
    expect((await admin("GET", "/admin/health", undefined, "nope")).status).toBe(401);
    const h = await admin("GET", "/admin/health");
    expect(h.json).toMatchObject({ ok: true, envs: 2, modules: [{ id: "ptero", configured: true }] });
    expect(JSON.stringify(h.json)).not.toContain(KEY);
    const bad = await admin("PUT", "/admin/state", { modules: { ptero: { panelUrl: "nope" } }, envs: [] });
    expect(bad.status).toBe(400);
    const original = hub.store.get();
    const duplicate = await admin("PUT", "/admin/state", { ...original, envs: [original.envs[0], { ...original.envs[0], name: "duplicate" }] });
    expect(duplicate).toEqual({ status: 400, json: { error: "environments share a token" } });
    expect(hub.store.get()).toBe(original);
  });

  it("returns a 413 response for an oversized admin request", async () => {
    const r = await admin("PUT", "/admin/state", "x".repeat(4 * 1024 * 1024));
    expect(r.status).toBe(413);
    expect(r.json.error).toMatch(/request body over/);
  });

  it("lists every tool with annotations", async () => {
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) {
      if ((READ_TOOLS as readonly string[]).includes(t.name)) expect(t.annotations?.readOnlyHint).toBe(true);
      if ((FULL_TOOLS as readonly string[]).includes(t.name)) expect(t.annotations?.readOnlyHint).toBe(false);
    }
    const instructions = mcp.getInstructions() ?? "";
    expect(instructions).toMatch(/only for that server's own plugins/);
  });

  it("serves the dashboard's test and server list", async () => {
    const t = await admin("POST", "/admin/modules/ptero/test", {});
    expect(t.json).toMatchObject({ ok: true, account: { username: "t3-agent" } });
    expect((t.json.warnings as string[]).some((w) => w.includes("Survival is read-only"))).toBe(true);
    expect((t.json.nodes as { reachable: boolean }[])[0]?.reachable).toBe(true);
    const bad = await admin("POST", "/admin/modules/ptero/test", { config: pteroConfig({ apiKey: "ptlc_wrong" }) });
    expect(bad.json).toMatchObject({ ok: false });
    const list = await admin("POST", "/admin/modules/ptero/servers", {});
    expect((list.json.servers as { id: string }[]).map((s) => s.id)).toEqual([LOBBY, SURVIVAL, HIDDEN]);
  });
});

describe("ptero tools", () => {
  it("only shows allowlisted servers", async () => {
    const r = await call("ptero_list_servers");
    expect(r.text).toContain("Lobby [id 1a2b3c4d, full]");
    expect(r.text).toContain("Survival [id 9f8e7d6c, read-only]");
    expect(r.text).not.toContain("Secret");
    const hidden = await call("ptero_server_status", { server: HIDDEN });
    expect(hidden.isError).toBe(true);
    expect(hidden.text).toMatch(/No server "deadbeef"/);
    expect(panel.requests.some((q) => q.path.includes(HIDDEN))).toBe(false);
  });

  it("reports status and diagnoses", async () => {
    const s = await call("ptero_server_status", { server: "lobby" });
    expect(JSON.parse(s.text)).toMatchObject({ name: "Lobby", state: "running", yourAccess: "full", address: "play.example:25565" });
    const d = await call("ptero_diagnose", { server: "Lobby" });
    expect(d.isError).toBe(false);
    expect(d.text).toContain("## Console");
    expect(d.text).toContain("/crash-reports/crash-2026-11-10.txt");
    expect(d.text).toMatch(/\[ERROR\] Could not pass event/);
    expect(d.text).toMatch(/NullPointerException/);
    expect(d.text).not.toContain("[INFO] Starting");
  });

  it("reads files with line numbers, tail and grep, and big files via Wings", async () => {
    const r = await call("ptero_read_file", { server: "Lobby", path: "plugins/Essentials/config.yml" });
    expect(r.text).toContain("     3\t  motd: Welcome");
    const t = await call("ptero_read_file", { server: "Lobby", path: "/logs/latest.log", tail: 1 });
    expect(t.text).toContain("     5\t[INFO] Done");
    const big = `${"x".repeat(1000)}\n`.repeat(5000) + "needle\n";
    panel.setFile(LOBBY, "/logs/big.log", big);
    panel.requests.length = 0;
    const g = await call("ptero_read_file", { server: "Lobby", path: "/logs/big.log", grep: "needle" });
    expect(g.text).toContain("  5001\tneedle");
    expect(panel.calls("GET", "/wings/download")).toHaveLength(1);
    expect(panel.calls("GET", "/files/contents")).toHaveLength(0);
    panel.setFile(LOBBY, "/plugins/x.jar", new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]));
    expect((await call("ptero_read_file", { server: "Lobby", path: "/plugins/x.jar" })).text).toMatch(/binary/);
  });

  it("lets read-only servers be inspected but not changed", async () => {
    expect((await call("ptero_read_file", { server: "Survival", path: "/server.properties" })).isError).toBe(false);
    for (const [tool, args] of [
      ["ptero_edit_file", { path: "/server.properties", old_string: "survival", new_string: "x" }],
      ["ptero_power", { signal: "restart" }],
      ["ptero_delete", { paths: ["/server.properties"], confirm: true }],
      ["ptero_list_databases", { show_credentials: true }],
    ] as const) {
      const r = await call(tool, { server: "Survival", ...args });
      expect(r.isError, tool).toBe(true);
      expect(r.text).toMatch(/read-only/);
    }
    expect(panel.file(SURVIVAL, "/server.properties")).toBe("motd=survival\n");
  });

  it("edits files like the Edit tool", async () => {
    const r = await call("ptero_edit_file", { server: "Lobby", path: "/plugins/Essentials/config.yml", old_string: "debug: false", new_string: "debug: true" });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/1 replacement \(line 2\)/);
    expect(panel.file(LOBBY, "/plugins/Essentials/config.yml")).toBe("settings:\n  debug: true\n  motd: Welcome\n");
    const miss = await call("ptero_edit_file", { server: "Lobby", path: "/plugins/Essentials/config.yml", old_string: "debug: false", new_string: "x" });
    expect(miss.isError).toBe(true);
    const write = panel.calls("POST", "/files/write").at(-1);
    expect(write?.body).toBe("settings:\n  debug: true\n  motd: Welcome\n");
  });

  it("writes new files but won't clobber without overwrite", async () => {
    const r = await call("ptero_write_file", { server: "Lobby", path: "/plugins/New/config.yml", content: "a: 1\n" });
    expect(r.text).toMatch(/Created/);
    expect(panel.file(LOBBY, "/plugins/New/config.yml")).toBe("a: 1\n");
    const again = await call("ptero_write_file", { server: "Lobby", path: "/plugins/New/config.yml", content: "b: 2\n" });
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/already exists/);
  });

  it("requires confirm and guards world data when deleting", async () => {
    panel.setFile(LOBBY, "/plugins/Old-1.0.jar", "old");
    const noConfirm = await call("ptero_delete", { server: "Lobby", paths: ["/plugins/Old-1.0.jar"] });
    expect(noConfirm.isError).toBe(true);
    expect(noConfirm.text).toMatch(/Ask the user/);
    expect(panel.file(LOBBY, "/plugins/Old-1.0.jar")).toBe("old");
    const world = await call("ptero_delete", { server: "Lobby", paths: ["/world"], confirm: true });
    expect(world.isError).toBe(true);
    expect(panel.srv(LOBBY).files.has("/world/level.dat")).toBe(true);
    const root = await call("ptero_delete", { server: "Lobby", paths: ["/"], confirm: true });
    expect(root.isError).toBe(true);
    const ok = await call("ptero_delete", { server: "Lobby", paths: ["/plugins/Old-1.0.jar", "/nope.txt"], confirm: true });
    expect(ok.text).toMatch(/Deleted[\s\S]*Old-1.0.jar[\s\S]*Not found \(skipped\): \/nope.txt/);
    expect(panel.file(LOBBY, "/plugins/Old-1.0.jar")).toBeUndefined();
  });

  it("stops before deleting files if the world configuration cannot be read", async () => {
    const path = "/plugins/Guarded.jar";
    panel.setFile(LOBBY, path, "keep this");
    panel.failures.set("GET /api/client/servers/1a2b3c4d/files/contents", [403]);
    const r = await call("ptero_delete", { server: "Lobby", paths: [path], confirm: true });
    expect(r.isError).toBe(true);
    expect(panel.file(LOBBY, path)).toBe("keep this");
  });

  it("uploads and downloads through one-time links", async () => {
    const r = await call("ptero_upload_file", { server: "Lobby", local_path: "./build/MyPlugin.jar", directory: "/plugins" });
    const url = /'(http[^']+\/transfer\/[^']+)'/.exec(r.text)?.[1];
    expect(url).toBeDefined();
    expect(r.text).toContain("curl --fail-with-body -sS -T './build/MyPlugin.jar'");
    const data = Buffer.from("PK\u0003\u0004 plugin bytes");
    const up = await fetch(url as string, { method: "PUT", body: data });
    expect(up.status).toBe(200);
    expect(await up.json()).toMatchObject({ ok: true, path: "/plugins/MyPlugin.jar", size: data.length });
    expect(Buffer.from(panel.srv(LOBBY).files.get("/plugins/MyPlugin.jar") as Uint8Array)).toEqual(data);
    expect((await fetch(url as string, { method: "PUT", body: data })).status).toBe(404);

    const d = await call("ptero_download_file", { server: "Lobby", path: "/plugins/MyPlugin.jar" });
    const dl = /'(http[^']+\/transfer\/[^']+)'/.exec(d.text)?.[1];
    const got = await fetch(dl as string);
    expect(Buffer.from(await got.arrayBuffer())).toEqual(data);
    expect((await fetch(dl as string)).status).toBe(404);

    const exists = await call("ptero_upload_file", { server: "Lobby", local_path: "MyPlugin.jar", directory: "/plugins" });
    expect(exists.isError).toBe(true);
  });

  it("keeps a file added after its upload link was issued", async () => {
    const path = "/plugins/Concurrent.jar";
    const r = await call("ptero_upload_file", { server: "Lobby", local_path: "Concurrent.jar", directory: "/plugins" });
    const url = /'(http[^']+\/transfer\/[^']+)'/.exec(r.text)?.[1];
    expect(url).toBeDefined();
    panel.setFile(LOBBY, path, "original");
    const upload = await fetch(url as string, { method: "PUT", body: "another file" });
    expect(await upload.json()).toMatchObject({ error: expect.stringMatching(/already exists/) });
    expect(panel.file(LOBBY, path)).toBe("original");
  });

  it("keeps a file created while the upload is being written", async () => {
    const path = "/plugins/Racing.jar";
    const r = await call("ptero_upload_file", { server: "Lobby", local_path: "Racing.jar", directory: "/plugins" });
    const url = /'(http[^']+\/transfer\/[^']+)'/.exec(r.text)?.[1];
    expect(url).toBeDefined();
    panel.afterWingsUpload = () => panel.setFile(LOBBY, path, "original");
    try {
      const upload = await fetch(url as string, { method: "PUT", body: "another file" });
      expect(await upload.json()).toMatchObject({ error: expect.stringMatching(/created while uploading/) });
    } finally {
      panel.afterWingsUpload = undefined;
    }
    expect(panel.file(LOBBY, path)).toBe("original");
    expect([...panel.srv(LOBBY).files.keys()].filter((k) => k.includes("t3m-upload"))).toEqual([]);
  });

  it("preserves quotes in the requested upload filename", async () => {
    const name = 'Say "hi".txt';
    const r = await call("ptero_upload_file", { server: "Lobby", local_path: "hello.txt", directory: "/plugins", name });
    const url = /'(http[^']+\/transfer\/[^']+)'/.exec(r.text)?.[1];
    expect(url).toBeDefined();
    const response = await fetch(url as string, { method: "PUT", body: "hello" });
    expect(await response.json()).toMatchObject({ ok: true, path: "/plugins/" + name });
  });

  it("downloads files with Unicode names", async () => {
    const path = "/plugins/日本語.txt";
    panel.setFile(LOBBY, path, "content");
    const r = await call("ptero_download_file", { server: "Lobby", path });
    const url = /'(http[^']+\/transfer\/[^']+)'/.exec(r.text)?.[1];
    expect(url).toBeDefined();
    const response = await fetch(url as string);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E.txt");
    expect(await response.text()).toBe("content");
  });

  it("runs console commands and refuses stop", async () => {
    const r = await call("ptero_send_command", { server: "Lobby", command: "list", wait_seconds: 5, until_regex: "players online" });
    expect(r.text).toContain("There are 0 of a max of 20 players online");
    expect(r.text).not.toContain("\u001b");
    expect((await call("ptero_send_command", { server: "Lobby", command: "stop" })).text).toMatch(/ptero_power/);
    expect((await call("ptero_send_command", { server: "Lobby", command: "minecraft:stop" })).text).toMatch(/ptero_power/);
  });

  it("restarts and waits for the ready line; kill needs confirm", async () => {
    const r = await call("ptero_power", { server: "Lobby", signal: "restart", timeout_sec: 10 });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/restart done .* state running and the console matched/);
    expect(r.text).toContain("Stopping server");
    const k = await call("ptero_power", { server: "Lobby", signal: "kill" });
    expect(k.isError).toBe(true);
    expect(k.text).toMatch(/confirm: true/);
    expect(panel.srv(LOBBY).state).toBe("running");
  });

  it("stop then start works even when the panel's state lags the node's", async () => {
    panel.staleMs = 300;
    try {
      const stop = await call("ptero_power", { server: "Lobby", signal: "stop", timeout_sec: 10 });
      expect(stop.isError).toBe(false);
      expect(stop.text).toMatch(/stop done .* state offline\./);
      expect(stop.text).not.toMatch(/still reports/);
      const start = await call("ptero_power", { server: "Lobby", signal: "start", timeout_sec: 10 });
      expect(start.isError).toBe(false);
      expect(start.text).toMatch(/start done .* state running and the console matched/);
      expect(panel.srv(LOBBY).state).toBe("running");
    } finally {
      panel.staleMs = 0;
    }
  });

  it("start while the server is still stopping waits for it to go offline, then starts", async () => {
    panel.stepMs = 150;
    try {
      await call("ptero_power", { server: "Lobby", signal: "stop", wait: false });
      await new Promise((r) => setTimeout(r, 200));
      expect(panel.srv(LOBBY).state).toBe("stopping");
      const start = await call("ptero_power", { server: "Lobby", signal: "start", timeout_sec: 10 });
      expect(start.isError).toBe(false);
      expect(start.text).toMatch(/start done .* state running and the console matched/);
      expect(panel.srv(LOBBY).state).toBe("running");
    } finally {
      panel.stepMs = 20;
    }
  });

  it("start on a running server says no start was sent", async () => {
    expect(panel.srv(LOBBY).state).toBe("running");
    const r = await call("ptero_power", { server: "Lobby", signal: "start" });
    expect(r.text).toMatch(/already running, up 60m, so no start was sent/);
  });

  it("manages databases for the server", async () => {
    const c = await call("ptero_create_database", { server: "Lobby", name: "luckperms" });
    const created = JSON.parse(c.text).created;
    expect(created).toMatchObject({ name: "s1_luckperms", password: "p@ss:w/rd#1" });
    expect(created.jdbcUrl).toBe("jdbc:mysql://db.example:3306/s1_luckperms?user=u1_luckperms&password=p%40ss%3Aw%2Frd%231");
    const hidden = await call("ptero_list_databases", { server: "Lobby" });
    expect(hidden.text).not.toContain("p@ss");
    const shown = await call("ptero_list_databases", { server: "Lobby", show_credentials: true });
    expect(shown.text).toContain("mysql://u1_luckperms:");
    expect((await call("ptero_create_database", { server: "Lobby", name: "bad-name!" })).isError).toBe(true);
    expect((await call("ptero_delete_database", { server: "Lobby", database: "luckperms" })).isError).toBe(true);
    const del = await call("ptero_delete_database", { server: "Lobby", database: "luckperms", confirm: true });
    expect(del.text).toMatch(/Deleted database s1_luckperms/);
    expect(panel.srv(LOBBY).databases).toHaveLength(0);
  });

  it("refuses a database name that matches more than one database", async () => {
    await call("ptero_create_database", { server: "Lobby", name: "luckperms" });
    await call("ptero_create_database", { server: "Lobby", name: "old_luckperms" });
    const amb = await call("ptero_delete_database", { server: "Lobby", database: "luckperms", confirm: true });
    expect(amb.isError).toBe(true);
    expect(amb.text).toMatch(/more than one database.*nothing was deleted/);
    expect(panel.srv(LOBBY).databases).toHaveLength(2);
    const exact = await call("ptero_delete_database", { server: "Lobby", database: "s1_luckperms", confirm: true });
    expect(exact.text).toMatch(/Deleted database s1_luckperms/);
    expect(panel.srv(LOBBY).databases.map((d) => d.name)).toEqual(["s1_old_luckperms"]);
  });

  it("reads and sets startup variables", async () => {
    const g = JSON.parse((await call("ptero_get_startup", { server: "Lobby" })).text);
    expect(g.variables[0]).toMatchObject({ key: "SERVER_JARFILE", editable: true });
    const s = await call("ptero_set_startup_variable", { server: "Lobby", key: "SERVER_JARFILE", value: "paper.jar" });
    expect(s.text).toMatch(/from "server.jar" to "paper.jar".*next restart/);
    expect((await call("ptero_set_startup_variable", { server: "Lobby", key: "BUILD_NUMBER", value: "1" })).text).toMatch(/isn't editable/);
  });

  it("moves, copies, compresses and pulls", async () => {
    panel.setFile(LOBBY, "/plugins/A.jar", "a");
    expect((await call("ptero_rename", { server: "Lobby", moves: [{ from: "/plugins/A.jar", to: "/plugins/disabled/A.jar" }] })).isError).toBe(false);
    expect(panel.file(LOBBY, "/plugins/disabled/A.jar")).toBe("a");
    expect((await call("ptero_rename", { server: "Lobby", moves: [{ from: "/world", to: "/old" }] })).isError).toBe(true);
    expect((await call("ptero_copy", { server: "Lobby", path: "/server.properties" })).text).toContain("/server copy.properties");
    expect((await call("ptero_compress", { server: "Lobby", paths: ["/plugins/disabled"] })).text).toMatch(/Created Lobby:\/plugins\/archive-1.tar.gz/);
    const p = await call("ptero_pull_url", { server: "Lobby", url: "https://example.com/dl/Cool-2.0.jar" });
    expect(p.text).toMatch(/to Lobby:\/plugins\/Cool-2.0.jar/);
    const blocked = await call("ptero_pull_url", { server: "Lobby", url: "https://blocked.example/x.jar" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toMatch(/ptero_upload_file/);
  });

  it("drops access as soon as the dashboard turns the module off", async () => {
    await pushState([]);
    await expect(connect()).rejects.toThrow();
    await pushState();
    const again = await connect();
    expect((await again.listTools()).tools.length).toBe(TOOL_NAMES.length);
  });

  it("preserves pending transfers on an unchanged sync and revokes them on opt-out", async () => {
    const download = await call("ptero_download_file", { server: "Lobby", path: "/server.properties" });
    expect(download.isError).toBe(false);
    expect(hub.transfers.pending).toBe(1);
    try {
      await pushState();
      expect(hub.transfers.pending).toBe(1);
      await pushState([]);
      expect(hub.transfers.pending).toBe(0);
    } finally {
      await pushState();
    }
  });
});

describe("per-environment access and the audit log", () => {
  it("applies the environment's own server access", async () => {
    try {
      // Read-only everywhere, except full on Survival; Lobby hidden.
      await pushState(["ptero"], pteroConfig(), { ptero: { base: "read-only", servers: { [LOBBY]: "hidden", [SURVIVAL]: "full" } } });
      const c = await connect();
      const r = (await c.callTool({ name: "ptero_list_servers", arguments: {} })) as { content: { text: string }[] };
      const text = r.content.map((x) => x.text).join("\n");
      expect(text).toContain("Survival");
      expect(text).not.toContain("Lobby");
      const status = (await c.callTool({ name: "ptero_server_status", arguments: { server: "Lobby" } })) as { isError?: boolean; content: { text: string }[] };
      expect(status.isError).toBe(true);
      expect(status.content[0]!.text).toMatch(/No server "Lobby" is available/);
      const write = (await c.callTool({ name: "ptero_write_file", arguments: { server: "Survival", path: "/scoped.txt", content: "x" } })) as { isError?: boolean };
      expect(write.isError).not.toBe(true);
      // A broken scope makes the module unavailable rather than falling back to everything.
      await pushState(["ptero"], pteroConfig(), { ptero: { base: "everything" } });
      await expect(connect()).rejects.toThrow();
    } finally {
      await pushState();
    }
  });

  it("records tool calls that change things, not reads, without file contents", async () => {
    const before = ((await admin("GET", "/admin/audit")).json.head as number) ?? 0;
    await call("ptero_read_file", { server: "Lobby", path: "/server.properties" });
    await call("ptero_write_file", { server: "Lobby", path: "/audit-me.txt", content: "secret contents" });
    await call("ptero_write_file", { server: "Survival", path: "/nope.txt", content: "x" });
    const r = await admin("GET", `/admin/audit?after=${before}`);
    const entries = r.json.entries as { env: string; module: string; action: string; target?: string; outcome: string; detail?: Record<string, unknown>; error?: string }[];
    expect(entries.map((e) => [e.env, e.module, e.action, e.target, e.outcome])).toEqual([
      ["alice", "ptero", "ptero_write_file", "Lobby", "ok"],
      ["alice", "ptero", "ptero_write_file", "Survival", "error"],
    ]);
    expect(entries[0]!.detail).toMatchObject({ path: "/audit-me.txt", content: "[15 chars]" });
    expect(entries[1]!.error).toMatch(/read-only/);
    expect(JSON.stringify(entries)).not.toContain("secret contents");
  });
});
