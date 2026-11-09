import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DAYTONA,
  type DaytonaSettings,
  daytonaTarFiles,
  interpretKeyCheck,
  keyHint,
  publicDaytona,
  renderDaytonaConfig,
  testDaytonaKey,
  validateDaytona,
} from "../server/daytona";

const LIB = path.resolve(__dirname, "../../../images/t3-env/lib");
const CONFIGURE_MCP = path.join(LIB, "configure-mcp.sh");
const CONFIGURE_AGENTS = path.join(LIB, "configure-agents.sh");
const GUIDANCE = path.join(LIB, "agent-guidance.sh");

const on = (over: Partial<DaytonaSettings> = {}): DaytonaSettings => ({ ...DEFAULT_DAYTONA, enabled: true, apiKey: "dtn_0123456789abcdef", ...over });

describe("daytona settings", () => {
  it("validates", () => {
    expect(validateDaytona(DEFAULT_DAYTONA)).toBeNull();
    expect(validateDaytona(on())).toBeNull();
    expect(validateDaytona({ ...DEFAULT_DAYTONA, enabled: true })).toMatch(/API key/);
    expect(validateDaytona(on({ apiUrl: "app.daytona.io" }))).toMatch(/full URL/);
    expect(validateDaytona(on({ apiUrl: "ftp://x" }))).toMatch(/https/);
    expect(validateDaytona(on({ target: "asia" }))).toMatch(/Region/);
    expect(validateDaytona(on({ maxSandboxes: 0 }))).toMatch(/maxSandboxes/);
    expect(validateDaytona(on({ autoStopMinutes: 121 }))).toMatch(/autoStopMinutes/);
    expect(validateDaytona(on({ maxCommandTimeoutSec: 1.5 }))).toMatch(/maxCommandTimeoutSec/);
    expect(validateDaytona(on({ defaultSnapshot: "bad name" }))).toMatch(/Snapshot/);
  });

  it("never exposes the key to the browser", () => {
    const p = publicDaytona(on());
    expect(p).not.toHaveProperty("apiKey");
    expect(p.keySet).toBe(true);
    expect(p.keyHint).toBe("dtn_01…cdef");
    expect(JSON.stringify(p)).not.toContain("0123456789abcdef");
    expect(keyHint("")).toBeUndefined();
    expect(keyHint("short")).toBe("…rt");
  });

  it("writes a root:dev 0640 config per environment, without the key when disabled", () => {
    const files = daytonaTarFiles(on({ target: "eu" }), "alice");
    expect(files.map(({ name, mode, gid, dir }) => ({ name, mode, gid, dir }))).toEqual([
      { name: "etc/t3m-daytona/", mode: 0o750, gid: 1000, dir: true },
      { name: "etc/t3m-daytona/config.json", mode: 0o640, gid: 1000, dir: undefined },
    ]);
    expect(JSON.parse(files[1]!.content!)).toEqual({
      enabled: true,
      apiKey: "dtn_0123456789abcdef",
      target: "eu",
      envName: "alice",
      maxSandboxes: 3,
      autoStopMinutes: 15,
      maxCommandTimeoutSec: 1800,
    });
    const off = JSON.parse(renderDaytonaConfig(on({ enabled: false }), "alice"));
    expect(off.enabled).toBe(false);
    expect(off.apiKey).toBe("");
  });
});

describe("daytona key check", () => {
  it("interprets Daytona's answer", () => {
    expect(interpretKeyCheck(401, {}).message).toMatch(/rejected/);
    expect(interpretKeyCheck(200, { name: "t3", permissions: ["write:sandboxes", "delete:sandboxes"], expiresAt: null })).toEqual({
      ok: true,
      keyName: "t3",
      message: "Connected with key “t3”.",
    });
    const r = interpretKeyCheck(200, { name: "ro", permissions: ["write:sandboxes"] });
    expect(r.ok).toBe(false);
    expect(r.missingPermissions).toEqual(["delete:sandboxes"]);
    expect(interpretKeyCheck(500, {}).message).toMatch(/500/);
  });

  it("calls the configured API URL with the key as a bearer token", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ name: "k", permissions: ["write:sandboxes", "delete:sandboxes"] }), { status: 200 });
    }) as typeof fetch;
    const r = await testDaytonaKey({ apiKey: "dtn_x", apiUrl: "https://daytona.example/api" }, fake);
    expect(r.ok).toBe(true);
    expect(calls[0]![0]).toBe("https://daytona.example/api/api-keys/current");
    expect((calls[0]![1]!.headers as Record<string, string>).Authorization).toBe("Bearer dtn_x");
    const down = await testDaytonaKey({ apiKey: "dtn_x", apiUrl: "" }, (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch);
    expect(down).toEqual({ ok: false, message: "Couldn't reach https://app.daytona.io/api: ECONNREFUSED" });
  });
});

describe("configure-mcp.sh", () => {
  function setup() {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-mcp-"));
    const home = path.join(dir, "home");
    mkdirSync(home);
    const cfg = path.join(dir, "config.json");
    const server = path.join(dir, "server.mjs");
    writeFileSync(server, "");
    const env = { ...process.env, HOME: home, T3M_DAYTONA_CONFIG: cfg, T3M_DAYTONA_SERVER: server, T3M_NODE: "/opt/t3m/node/bin/node" };
    const run = () => execFileSync("bash", [CONFIGURE_MCP], { env, encoding: "utf8" });
    const setEnabled = (enabled: boolean) => writeFileSync(cfg, renderDaytonaConfig(on({ enabled }), "alice"));
    const claude = () => JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8"));
    const codex = () => readFileSync(path.join(home, ".codex/config.toml"), "utf8");
    return { dir, home, env, run, setEnabled, claude, codex, server };
  }

  it("registers the server with Claude Code and Codex, idempotently, keeping other servers", () => {
    const t = setup();
    writeFileSync(path.join(t.home, ".claude.json"), JSON.stringify({ numStartups: 4, mcpServers: { mine: { command: "x" } } }));
    mkdirSync(path.join(t.home, ".codex"));
    writeFileSync(path.join(t.home, ".codex/config.toml"), 'model = "gpt-5"\n\n[mcp_servers.mine]\ncommand = "x"\n');
    t.setEnabled(true);
    expect(t.run()).toBe("daytona: registered\n");
    const first = { claude: t.claude(), codex: t.codex() };
    expect(first.claude.numStartups).toBe(4);
    expect(first.claude.mcpServers).toEqual({
      mine: { command: "x" },
      daytona: { type: "stdio", command: "/opt/t3m/node/bin/node", args: [t.server], env: {} },
    });
    expect(first.codex).toContain('[mcp_servers.mine]\ncommand = "x"\n');
    expect(first.codex).toContain(`[mcp_servers.daytona]\ncommand = "/opt/t3m/node/bin/node"\nargs = ["${t.server}"]\n`);
    expect(first.codex).toMatch(/tool_timeout_sec = 3660/);
    t.run();
    expect(t.claude()).toEqual(first.claude);
    expect(t.codex()).toBe(first.codex);
    expect(t.codex().match(/\[mcp_servers\.daytona\]/g)).toHaveLength(1);
  });

  it("removes only its own entries when disabled, and does nothing on a fresh home", () => {
    const t = setup();
    t.setEnabled(false);
    expect(t.run()).toBe("daytona: not enabled\n");
    expect(() => readFileSync(path.join(t.home, ".claude.json"))).toThrow();
    writeFileSync(path.join(t.home, ".claude.json"), JSON.stringify({ mcpServers: { mine: { command: "x" } } }));
    t.setEnabled(true);
    t.run();
    t.setEnabled(false);
    t.run();
    expect(t.claude().mcpServers).toEqual({ mine: { command: "x" } });
    expect(t.codex()).not.toContain("daytona");
  });

  it("treats a missing or unreadable config, or a missing server, as disabled", () => {
    const t = setup();
    t.setEnabled(true);
    const r = execFileSync("bash", [CONFIGURE_MCP], { env: { ...t.env, T3M_DAYTONA_SERVER: "/nonexistent.mjs" }, encoding: "utf8" });
    expect(r).toBe("daytona: not enabled\n");
    const r2 = execFileSync("bash", [CONFIGURE_MCP], { env: { ...t.env, T3M_DAYTONA_CONFIG: "/nonexistent.json" }, encoding: "utf8" });
    expect(r2).toBe("daytona: not enabled\n");
  });

  it("survives configure-agents.sh rewriting config.toml, in either order", () => {
    const t = setup();
    t.setEnabled(true);
    const agents = () => execFileSync("bash", [CONFIGURE_AGENTS], { env: { ...t.env, PROXY_URL: "http://proxy:8317", PROXY_KEY: "k" } });
    agents();
    t.run();
    agents();
    const toml = t.codex();
    expect(toml).toContain("[mcp_servers.daytona]");
    expect(toml).toContain("[model_providers.t3proxy]");
    expect(toml.startsWith('# >>> t3-manager head (managed)\nmodel_provider = "t3proxy"')).toBe(true);
    t.run();
    expect(t.codex().match(/\[mcp_servers\.daytona\]/g)).toHaveLength(1);
    expect(t.codex().trimEnd().endsWith("# <<< t3m-mcp daytona")).toBe(true);
  });
});

describe("agent-guidance.sh daytona block", () => {
  it("adds the usage notes only while Daytona is enabled", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-dguide-"));
    const home = path.join(dir, "home");
    mkdirSync(home);
    const cfg = path.join(dir, "config.json");
    const guide = path.join(dir, "DAYTONA.md");
    writeFileSync(guide, "## Daytona\nUse sandbox_delete.\n");
    const env = { ...process.env, HOME: home, T3M_TOOLS_FILE: "/nonexistent", T3M_INSTRUCTIONS_FILE: "/nonexistent", T3M_DAYTONA_CONFIG: cfg, T3M_DAYTONA_GUIDE: guide };
    const claude = () => readFileSync(path.join(home, ".claude/CLAUDE.md"), "utf8");
    mkdirSync(path.join(home, ".claude"));
    writeFileSync(path.join(home, ".claude/CLAUDE.md"), "my notes\n");

    writeFileSync(cfg, renderDaytonaConfig(on(), "alice"));
    execFileSync("bash", [GUIDANCE], { env });
    execFileSync("bash", [GUIDANCE], { env });
    const text = claude();
    expect(text.match(/>>> t3-manager daytona/g)).toHaveLength(1);
    expect(text).toContain("Use sandbox_delete.");
    expect(text.trimEnd().endsWith("my notes")).toBe(true);
    expect(readFileSync(path.join(home, ".codex/AGENTS.md"), "utf8")).toContain("Use sandbox_delete.");

    writeFileSync(cfg, renderDaytonaConfig(on({ enabled: false }), "alice"));
    execFileSync("bash", [GUIDANCE], { env });
    expect(claude()).toBe("my notes\n");
  });
});
