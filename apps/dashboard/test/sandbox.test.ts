import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SANDBOX,
  type SandboxSettings,
  interpretKeyCheck,
  keyHint,
  keyWarning,
  publicSandbox,
  sandboxAllowed,
  sandboxHubConfig,
  sandboxTombstoneFiles,
  SANDBOX_CLEANUP,
  testSandboxKey,
  validateSandbox,
} from "../server/sandbox";
import { renderHubConfig } from "../server/ptero";

const LIB = path.resolve(__dirname, "../../../images/t3-env/lib");
const CONFIGURE_MCP = path.join(LIB, "configure-mcp.sh");
const CONFIGURE_AGENTS = path.join(LIB, "configure-agents.sh");
const GUIDANCE = path.join(LIB, "agent-guidance.sh");

const on = (over: Partial<SandboxSettings> = {}): SandboxSettings => ({ ...DEFAULT_SANDBOX, enabled: true, apiKey: "boat_0123456789abcdef", ...over });

describe("cloud sandbox settings", () => {
  it("validates", () => {
    expect(validateSandbox(DEFAULT_SANDBOX)).toBeNull();
    expect(validateSandbox(on())).toBeNull();
    expect(validateSandbox({ ...DEFAULT_SANDBOX, enabled: true })).toMatch(/API key/);
    expect(validateSandbox(on({ apiUrl: "boat.dev" }))).toMatch(/full URL/);
    expect(validateSandbox(on({ apiUrl: "ftp://x" }))).toMatch(/https/);
    expect(validateSandbox(on({ maxSandboxes: 0 }))).toMatch(/maxSandboxes/);
    expect(validateSandbox(on({ autoStopMinutes: 121 }))).toMatch(/autoStopMinutes/);
    expect(validateSandbox(on({ maxCommandTimeoutSec: 1.5 }))).toMatch(/maxCommandTimeoutSec/);
    expect(validateSandbox(on({ defaultSize: "huge" as never }))).toMatch(/Sizes are/);
    expect(validateSandbox(on({ defaultSize: "large", maxSize: "small" }))).toMatch(/default size can't be larger/);
    expect(validateSandbox(on({ defaultSize: "xlarge", maxSize: "xlarge" }))).toBeNull();
    expect(validateSandbox(on({ defaultSnapshot: "bad name" }))).toMatch(/snapshot/);
    expect(validateSandbox(on({ providerEnvironment: "a/b" }))).toMatch(/Environment names/);
    expect(validateSandbox(on({ defaultSnapshot: "web-stack", providerEnvironment: "ci" }))).toBeNull();
  });

  it("only hints, never blocks, on a key without the usual prefix", () => {
    expect(validateSandbox(on({ apiKey: "sk-something" }))).toBeNull();
    expect(keyWarning("sk-something")).toMatch(/start with boat_/);
    expect(keyWarning("boat_x")).toBeUndefined();
  });

  it("never exposes the key to the browser", () => {
    const p = publicSandbox(on());
    expect(p).not.toHaveProperty("apiKey");
    expect(p.keySet).toBe(true);
    expect(p.keyHint).toBe("boat_0…cdef");
    expect(JSON.stringify(p)).not.toContain("0123456789abcdef");
    expect(keyHint("")).toBeUndefined();
    expect(keyHint("short")).toBe("…rt");
  });

  it("sends the key and limits to the MCP hub only while enabled with a key", () => {
    expect(sandboxHubConfig(on({ defaultSnapshot: "web-stack", providerEnvironment: "ci" }))).toEqual({
      apiKey: "boat_0123456789abcdef",
      maxSandboxes: 3,
      autoStopMinutes: 15,
      maxCommandTimeoutSec: 1800,
      defaultSize: "default",
      maxSize: "large",
      defaultSnapshot: "web-stack",
      providerEnvironment: "ci",
    });
    expect(sandboxHubConfig(on({ apiUrl: "https://boat.example/api/v1" }))?.apiUrl).toBe("https://boat.example/api/v1");
    expect(sandboxHubConfig(on({ enabled: false }))).toBeUndefined();
    expect(sandboxHubConfig({ ...DEFAULT_SANDBOX, enabled: true })).toBeUndefined();
  });

  it("gives sandboxes to every environment, or only the picked ones", () => {
    expect(sandboxAllowed(on(), undefined)).toBe(true);
    expect(sandboxAllowed(on({ access: "selected" }), undefined)).toBe(false);
    expect(sandboxAllowed(on({ access: "selected" }), { sandbox: true })).toBe(true);
    expect(sandboxAllowed(on({ enabled: false }), { sandbox: true })).toBe(false);
    expect(validateSandbox(on({ access: "some" as never }))).toMatch(/Access is/);
  });

  it("overwrites the old key file without a key, and removes it and the Daytona one in running containers", () => {
    const files = sandboxTombstoneFiles();
    expect(files.map(({ name, mode, gid, dir }) => ({ name, mode, gid, dir }))).toEqual([
      { name: "etc/t3m-sandbox/", mode: 0o750, gid: 1000, dir: true },
      { name: "etc/t3m-sandbox/config.json", mode: 0o640, gid: 1000, dir: undefined },
    ]);
    const content = JSON.parse(files[1]!.content!);
    expect(content.enabled).toBe(false);
    expect(JSON.stringify(content)).not.toMatch(/apiKey|boat_/);
    expect(SANDBOX_CLEANUP).toContain("rm -rf /etc/t3m-sandbox /etc/t3m-daytona");
  });
});

describe("sandbox key check", () => {
  it("interprets the provider's answer", () => {
    expect(interpretKeyCheck(401, { message: "invalid token" }).message).toMatch(/rejected the API key: invalid token/);
    expect(interpretKeyCheck(403, { code: "scope_denied" }).message).toMatch(/ci preset/);
    expect(interpretKeyCheck(200, { ok: true, sandboxes: [] })).toMatchObject({ ok: true });
    expect(interpretKeyCheck(500, {}).message).toMatch(/500/);
  });

  it("lists sandboxes at the configured API URL with the key as a bearer token", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ ok: true, sandboxes: [] }), { status: 200 });
    }) as typeof fetch;
    const r = await testSandboxKey({ apiKey: "boat_x", apiUrl: "https://boat.example/api/v1" }, fake);
    expect(r.ok).toBe(true);
    expect(calls[0]![0]).toBe("https://boat.example/api/v1/sandboxes?limit=1");
    expect((calls[0]![1]!.headers as Record<string, string>).Authorization).toBe("Bearer boat_x");
    const down = await testSandboxKey({ apiKey: "boat_x", apiUrl: "" }, (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch);
    expect(down).toEqual({ ok: false, message: "Couldn't reach https://boat.dev/api/v1: ECONNREFUSED" });
    const wrong = await testSandboxKey({ apiKey: "dtn_x", apiUrl: "" }, (async () => new Response("{}", { status: 401 })) as typeof fetch);
    expect(wrong.message).toMatch(/start with boat_/);
  });
});

describe("configure-mcp.sh", () => {
  function setup() {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-mcp-"));
    const home = path.join(dir, "home");
    mkdirSync(home);
    const cfg = path.join(dir, "hub.json");
    const server = path.join(dir, "server.mjs");
    writeFileSync(server, "");
    const env = { ...process.env, HOME: home, T3M_HUB_CONFIG: cfg, T3M_SANDBOX_SERVER: server, T3M_NODE: "/opt/t3m/node/bin/node" };
    const run = () => execFileSync("bash", [CONFIGURE_MCP], { env, encoding: "utf8" });
    // Sandboxes are on when hub.json lists the hub's sandbox module.
    const setEnabled = (enabled: boolean) => writeFileSync(cfg, renderHubConfig("http://mcp-hub:8318", "t3mh_tok", enabled ? ["sandbox"] : []));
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
    expect(t.run()).toBe("sandbox: registered\nptero: not enabled\ncodemap: not enabled\n");
    const first = { claude: t.claude(), codex: t.codex() };
    expect(first.claude.numStartups).toBe(4);
    expect(first.claude.mcpServers).toEqual({
      mine: { command: "x" },
      sandbox: { type: "stdio", command: "/opt/t3m/node/bin/node", args: [t.server], env: {} },
    });
    expect(first.codex).toContain('[mcp_servers.mine]\ncommand = "x"\n');
    expect(first.codex).toContain(`[mcp_servers.sandbox]\ncommand = "/opt/t3m/node/bin/node"\nargs = ["${t.server}"]\n`);
    expect(first.codex).toMatch(/tool_timeout_sec = 3660/);
    t.run();
    expect(t.claude()).toEqual(first.claude);
    expect(t.codex()).toBe(first.codex);
    expect(t.codex().match(/\[mcp_servers\.sandbox\]/g)).toHaveLength(1);
  });

  it("removes only its own entries when disabled, and does nothing on a fresh home", () => {
    const t = setup();
    t.setEnabled(false);
    expect(t.run()).toBe("sandbox: not enabled\nptero: not enabled\ncodemap: not enabled\n");
    expect(() => readFileSync(path.join(t.home, ".claude.json"))).toThrow();
    writeFileSync(path.join(t.home, ".claude.json"), JSON.stringify({ mcpServers: { mine: { command: "x" } } }));
    t.setEnabled(true);
    t.run();
    t.setEnabled(false);
    t.run();
    expect(t.claude().mcpServers).toEqual({ mine: { command: "x" } });
    expect(t.codex()).not.toContain("sandbox");
  });

  it("treats a missing or unreadable config, or a missing server, as disabled", () => {
    const t = setup();
    t.setEnabled(true);
    const r = execFileSync("bash", [CONFIGURE_MCP], { env: { ...t.env, T3M_SANDBOX_SERVER: "/nonexistent.mjs" }, encoding: "utf8" });
    expect(r).toMatch(/^sandbox: not enabled\n/);
    const r2 = execFileSync("bash", [CONFIGURE_MCP], { env: { ...t.env, T3M_HUB_CONFIG: "/nonexistent.json" }, encoding: "utf8" });
    expect(r2).toBe("sandbox: not enabled\n");
  });

  it("survives configure-agents.sh rewriting config.toml, in either order", () => {
    const t = setup();
    t.setEnabled(true);
    const agents = () => execFileSync("bash", [CONFIGURE_AGENTS], { env: { ...t.env, PROXY_URL: "http://proxy:8317", PROXY_KEY: "k" } });
    agents();
    t.run();
    agents();
    const toml = t.codex();
    expect(toml).toContain("[mcp_servers.sandbox]");
    expect(toml).toContain("[model_providers.t3proxy]");
    expect(toml.startsWith('# >>> t3-manager head (managed)\nmodel_provider = "t3proxy"')).toBe(true);
    t.run();
    expect(t.codex().match(/\[mcp_servers\.sandbox\]/g)).toHaveLength(1);
    expect(t.codex().trimEnd().endsWith("# <<< t3m-mcp sandbox")).toBe(true);
  });

  it("removes the old daytona entries whether or not sandboxes are enabled", () => {
    for (const enabled of [true, false]) {
      const t = setup();
      writeFileSync(
        path.join(t.home, ".claude.json"),
        JSON.stringify({ mcpServers: { mine: { command: "x" }, daytona: { type: "stdio", command: "n", args: ["/opt/t3m/daytona-mcp/server.mjs"], env: {} } } }),
      );
      mkdirSync(path.join(t.home, ".codex"));
      writeFileSync(
        path.join(t.home, ".codex/config.toml"),
        'model = "gpt-5"\n# >>> t3m-mcp daytona (managed: Settings → Daytona in the T3 Manager dashboard)\n[mcp_servers.daytona]\ncommand = "n"\n# <<< t3m-mcp daytona\n',
      );
      t.setEnabled(enabled);
      t.run();
      expect(Object.keys(t.claude().mcpServers).sort()).toEqual(enabled ? ["mine", "sandbox"] : ["mine"]);
      expect(t.codex()).not.toContain("daytona");
      expect(t.codex()).toContain('model = "gpt-5"');
      expect(t.codex().includes("[mcp_servers.sandbox]")).toBe(enabled);
    }
  });
});

describe("agent-guidance.sh sandbox block", () => {
  it("adds the usage notes only while sandboxes are enabled, and drops the old Daytona notes", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-sguide-"));
    const home = path.join(dir, "home");
    mkdirSync(home);
    const cfg = path.join(dir, "hub.json");
    const guide = path.join(dir, "SANDBOX.md");
    writeFileSync(guide, "## Cloud sandboxes\nUse sandbox_delete.\n");
    const env = { ...process.env, HOME: home, T3M_TOOLS_FILE: "/nonexistent", T3M_INSTRUCTIONS_FILE: "/nonexistent", T3M_HUB_CONFIG: cfg, T3M_SANDBOX_GUIDE: guide };
    const claude = () => readFileSync(path.join(home, ".claude/CLAUDE.md"), "utf8");
    mkdirSync(path.join(home, ".claude"));
    writeFileSync(
      path.join(home, ".claude/CLAUDE.md"),
      "<!-- >>> t3-manager daytona (managed: Settings → Daytona in the dashboard) -->\n## Daytona cloud sandboxes\nold\n<!-- <<< t3-manager daytona -->\n\nmy notes\n",
    );

    writeFileSync(cfg, renderHubConfig("http://mcp-hub:8318", "t3mh_tok", ["sandbox"]));
    execFileSync("bash", [GUIDANCE], { env });
    execFileSync("bash", [GUIDANCE], { env });
    const text = claude();
    expect(text.match(/>>> t3-manager sandbox/g)).toHaveLength(1);
    expect(text).toContain("Use sandbox_delete.");
    expect(text).not.toMatch(/daytona/i);
    expect(text.trimEnd().endsWith("my notes")).toBe(true);
    expect(readFileSync(path.join(home, ".codex/AGENTS.md"), "utf8")).toContain("Use sandbox_delete.");

    writeFileSync(cfg, renderHubConfig("http://mcp-hub:8318", "t3mh_tok", []));
    execFileSync("bash", [GUIDANCE], { env });
    expect(claude()).toBe("my notes\n");
  });

  it("ships neutral guidance that doesn't name the provider", () => {
    const text = readFileSync(path.resolve(__dirname, "../../../images/t3-env/share/SANDBOX.md"), "utf8");
    expect(text).toContain("sandbox_create");
    expect(text).not.toMatch(/boat|daytona/i);
  });
});
