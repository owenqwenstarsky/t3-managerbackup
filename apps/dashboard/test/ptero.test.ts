import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildHubState, modulesFor, newMcpToken, tokenHash } from "../server/mcphub";
import {
  DEFAULT_PTERO,
  HUB_APPLY_SCRIPT,
  hubTarFiles,
  normalizePanelUrl,
  publicPtero,
  pteroHubConfig,
  pteroKeyWarning,
  renderHubConfig,
  type PteroSettings,
  validatePtero,
} from "../server/ptero";
import { renderSandboxConfig, DEFAULT_SANDBOX } from "../server/sandbox";

const LIB = path.resolve(__dirname, "../../../images/t3-env/lib");
const CONFIGURE_MCP = path.join(LIB, "configure-mcp.sh");
const CONFIGURE_AGENTS = path.join(LIB, "configure-agents.sh");
const GUIDANCE = path.join(LIB, "agent-guidance.sh");
const KEY = "ptlc_0123456789abcdefSECRET";

const on = (over: Partial<PteroSettings> = {}): PteroSettings => ({
  ...DEFAULT_PTERO,
  enabled: true,
  apiKey: KEY,
  panelUrl: "https://panel.example",
  servers: [
    { id: "1a2b3c4d", name: "Lobby", mode: "full", readyPattern: "Done \\(" },
    { id: "9f8e7d6c", name: "Survival", mode: "read-only" },
  ],
  ...over,
});

describe("Pterodactyl settings", () => {
  it("validates", () => {
    expect(validatePtero(DEFAULT_PTERO)).toBeNull();
    expect(validatePtero(on())).toBeNull();
    expect(validatePtero(on({ apiKey: "" }))).toMatch(/Client API key/);
    expect(validatePtero(on({ panelUrl: "" }))).toMatch(/panel URL/);
    expect(validatePtero(on({ panelUrl: "panel.example" }))).toMatch(/full URL/);
    expect(validatePtero(on({ servers: [{ id: "../etc", name: "x", mode: "full" }] }))).toMatch(/identifier/);
    expect(validatePtero(on({ servers: [{ id: "1a2b3c4d", name: "a", mode: "full" }, { id: "1a2b3c4d", name: "b", mode: "full" }] }))).toMatch(/twice/);
    expect(validatePtero(on({ servers: [{ id: "1a2b3c4d", name: "a", mode: "full", readyPattern: "(" }] }))).toMatch(/regular expression/);
  });

  it("blocks Application API keys even when disabled", () => {
    expect(validatePtero(on({ apiKey: "ptla_abcdef" }))).toMatch(/Application API key/);
    expect(validatePtero({ ...DEFAULT_PTERO, apiKey: "ptla_abcdef" })).toMatch(/Application API key/);
    expect(pteroKeyWarning("abc")).toMatch(/ptlc_/);
    expect(pteroKeyWarning(KEY)).toBeUndefined();
  });

  it("normalizes panel URLs", () => {
    expect(normalizePanelUrl(" https://panel.example/api/client/ ")).toBe("https://panel.example");
    expect(normalizePanelUrl("https://panel.example/")).toBe("https://panel.example");
  });

  it("never shows the key to the browser", () => {
    const p = publicPtero(on());
    expect(JSON.stringify(p)).not.toContain("SECRET");
    expect(p).toMatchObject({ keySet: true, keyHint: "ptlc_0…CRET", servers: on().servers });
  });

  it("gives the hub the key only while enabled", () => {
    expect(pteroHubConfig(on())).toMatchObject({ apiKey: KEY, panelUrl: "https://panel.example" });
    expect(pteroHubConfig(on({ enabled: false }))).toBeUndefined();
    expect(pteroHubConfig(on({ apiKey: "" }))).toBeUndefined();
  });
});

describe("hub state and environment files", () => {
  const token = newMcpToken();
  const envs = {
    alice: { createdAt: 1, mcpToken: token, features: { ptero: true } },
    bob: { createdAt: 1, mcpToken: newMcpToken(), features: { ptero: false } },
    carol: { createdAt: 1, features: { ptero: true } },
  };

  it("lists only opted-in environments with tokens, as hashes", () => {
    const s = buildHubState({ envs, ptero: on(), publicUrl: "http://mcp-hub:8318" });
    expect(s.envs).toEqual([{ name: "alice", tokenHash: tokenHash(token), modules: ["ptero"] }]);
    expect(JSON.stringify(s)).not.toContain(token);
    expect(s.modules.ptero).toMatchObject({ apiKey: KEY });
    const off = buildHubState({ envs, ptero: on({ enabled: false }), publicUrl: "http://mcp-hub:8318" });
    expect(off).toEqual({ publicUrl: "http://mcp-hub:8318", modules: {}, envs: [] });
    expect(modulesFor(envs.alice, on())).toEqual(["ptero"]);
    expect(modulesFor(undefined, on())).toEqual([]);
  });

  it("writes hub.json root:dev 0640 and never the panel key", () => {
    const files = hubTarFiles("http://mcp-hub:8318", token, ["ptero"]);
    expect(files.map((f) => [f.name, f.mode.toString(8), f.gid])).toEqual([
      ["etc/t3m-mcp/", "750", 1000],
      ["etc/t3m-mcp/hub.json", "640", 1000],
    ]);
    const content = files[1]?.content ?? "";
    expect(JSON.parse(content)).toEqual({ url: "http://mcp-hub:8318", token, modules: ["ptero"] });
    expect(content).not.toContain("ptlc_");
    expect(JSON.parse(renderHubConfig("http://mcp-hub:8318", token, []))).toEqual({ modules: [] });
    expect(JSON.parse(renderHubConfig("http://mcp-hub:8318", undefined, ["ptero"]))).toEqual({ modules: [] });
    expect(HUB_APPLY_SCRIPT).toContain("PTERO.md");
  });
});

describe("configure-mcp.sh hub modules", () => {
  function setup() {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-hubmcp-"));
    const home = path.join(dir, "home");
    mkdirSync(home);
    const sandboxCfg = path.join(dir, "sandbox.json");
    const hubCfg = path.join(dir, "hub.json");
    const server = path.join(dir, "server.mjs");
    writeFileSync(server, "");
    const env = { ...process.env, HOME: home, T3M_SANDBOX_CONFIG: sandboxCfg, T3M_SANDBOX_SERVER: server, T3M_HUB_CONFIG: hubCfg, T3M_NODE: "/opt/t3m/node/bin/node" };
    const run = () => execFileSync("bash", [CONFIGURE_MCP], { env, encoding: "utf8" });
    const sandbox = (enabled: boolean) => writeFileSync(sandboxCfg, renderSandboxConfig({ ...DEFAULT_SANDBOX, enabled, apiKey: "boat_x" }, "alice"));
    const hub = (modules: string[]) => writeFileSync(hubCfg, renderHubConfig("http://mcp-hub:8318", "t3mh_tok", modules));
    const claude = () => JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8"));
    const codex = () => readFileSync(path.join(home, ".codex/config.toml"), "utf8");
    return { home, env, run, sandbox, hub, claude, codex };
  }

  it("registers ptero over HTTP in both agents, idempotently, next to other servers", () => {
    const t = setup();
    writeFileSync(path.join(t.home, ".claude.json"), JSON.stringify({ mcpServers: { mine: { command: "x" } } }));
    t.sandbox(false);
    t.hub(["ptero"]);
    expect(t.run()).toBe("sandbox: not enabled\nptero: registered\ncodemap: not enabled\n");
    const first = { claude: t.claude(), codex: t.codex() };
    expect(first.claude.mcpServers).toEqual({
      mine: { command: "x" },
      ptero: { type: "http", url: "http://mcp-hub:8318/mcp/ptero", headers: { Authorization: "Bearer t3mh_tok" } },
    });
    expect(first.codex).toContain('[mcp_servers.ptero]\nurl = "http://mcp-hub:8318/mcp/ptero"\nhttp_headers = { Authorization = "Bearer t3mh_tok" }\n');
    expect(first.codex).toContain("tool_timeout_sec = 360\n");
    t.run();
    expect(t.claude()).toEqual(first.claude);
    expect(t.codex()).toBe(first.codex);
  });

  it("handles ptero and sandbox independently, in both directions", () => {
    const t = setup();
    t.sandbox(true);
    t.hub(["ptero"]);
    t.run();
    expect(Object.keys(t.claude().mcpServers).sort()).toEqual(["ptero", "sandbox"]);
    t.hub([]);
    expect(t.run()).toBe("sandbox: registered\nptero: not enabled\ncodemap: not enabled\n");
    expect(Object.keys(t.claude().mcpServers)).toEqual(["sandbox"]);
    expect(t.codex()).not.toContain("ptero");
    t.hub(["ptero"]);
    t.sandbox(false);
    t.run();
    expect(Object.keys(t.claude().mcpServers)).toEqual(["ptero"]);
    expect(t.codex()).not.toContain("[mcp_servers.sandbox]");
    expect(t.codex().match(/\[mcp_servers\.ptero\]/g)).toHaveLength(1);
  });

  it("treats a hub.json without a token, or an unknown module, as off", () => {
    const t = setup();
    t.sandbox(false);
    writeFileSync(path.join(t.home, "..", "hub.json"), JSON.stringify({ url: "http://mcp-hub:8318", modules: ["ptero"] }));
    expect(t.run()).toBe("sandbox: not enabled\nptero: not enabled\ncodemap: not enabled\n");
    t.hub(["something-else"]);
    expect(t.run()).toBe("sandbox: not enabled\nptero: not enabled\ncodemap: not enabled\n");
  });

  it("survives configure-agents.sh rewriting config.toml", () => {
    const t = setup();
    t.sandbox(true);
    t.hub(["ptero"]);
    const agents = () => execFileSync("bash", [CONFIGURE_AGENTS], { env: { ...t.env, PROXY_URL: "http://proxy:8317", PROXY_KEY: "k" } });
    agents();
    t.run();
    agents();
    t.run();
    const toml = t.codex();
    expect(toml).toContain("[model_providers.t3proxy]");
    expect(toml.match(/\[mcp_servers\.ptero\]/g)).toHaveLength(1);
    expect(toml.match(/\[mcp_servers\.sandbox\]/g)).toHaveLength(1);
  });
});

describe("agent-guidance.sh ptero block", () => {
  it("adds the usage notes only while this environment has ptero", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-pguide-"));
    const home = path.join(dir, "home");
    mkdirSync(home);
    const hubCfg = path.join(dir, "hub.json");
    const guide = path.join(dir, "PTERO.md");
    writeFileSync(guide, "## Pterodactyl game servers\nAsk first.\n");
    const env = {
      ...process.env,
      HOME: home,
      T3M_TOOLS_FILE: "/nonexistent",
      T3M_INSTRUCTIONS_FILE: "/nonexistent",
      T3M_SANDBOX_CONFIG: "/nonexistent",
      T3M_HUB_CONFIG: hubCfg,
      T3M_PTERO_GUIDE: guide,
    };
    mkdirSync(path.join(home, ".claude"));
    writeFileSync(path.join(home, ".claude/CLAUDE.md"), "my notes\n");
    const claude = () => readFileSync(path.join(home, ".claude/CLAUDE.md"), "utf8");

    writeFileSync(hubCfg, renderHubConfig("http://mcp-hub:8318", "t3mh_tok", ["ptero"]));
    execFileSync("bash", [GUIDANCE], { env });
    execFileSync("bash", [GUIDANCE], { env });
    expect(claude().match(/>>> t3-manager ptero/g)).toHaveLength(1);
    expect(claude()).toContain("Ask first.");
    expect(claude().trimEnd().endsWith("my notes")).toBe(true);
    expect(readFileSync(path.join(home, ".codex/AGENTS.md"), "utf8")).toContain("Ask first.");

    writeFileSync(hubCfg, renderHubConfig("http://mcp-hub:8318", undefined, []));
    execFileSync("bash", [GUIDANCE], { env });
    expect(claude()).toBe("my notes\n");
  });

  it("ships guidance with the purpose rules", () => {
    const text = readFileSync(path.resolve(__dirname, "../../../images/t3-env/share/PTERO.md"), "utf8");
    expect(text).toMatch(/Only when the user's request is about these servers/);
    expect(text).toMatch(/Databases are only for that server's own plugins/);
    expect(text).toMatch(/confirm: true/);
    expect(text).toMatch(/Ask the user before/);
  });
});
