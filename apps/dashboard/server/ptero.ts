/**
 * Pterodactyl tools for the agents (Settings → Pterodactyl), served by the MCP
 * hub (services/mcp-hub, module "ptero").
 *
 * The panel key never enters an environment: agents run as dev with sudo and
 * could read anything written there. The dashboard pushes the key, the panel
 * URL and the server allowlist to the hub (mcphub.ts), plus a token hash per
 * opted-in environment. Each environment gets only /etc/t3m-mcp/hub.json
 * (root:dev 0640): the hub's URL, its own token and the modules it may use.
 * The image's configure-mcp.sh registers the hub's HTTP endpoint from that;
 * agent-guidance.sh adds share/PTERO.md to CLAUDE.md / AGENTS.md / GEMINI.md and installs
 * the ptero-servers skill (share/skills/) for Claude Code, Codex and Gemini CLI.
 *
 * Opt-in is per environment (EnvRecord.features.ptero), on top of the global
 * switch, so not everyone gets access to the game servers.
 */
import { keyHint, SANDBOX_HUB_MARKER } from "./sandbox.js";

export const HUB_DIR = "/etc/t3m-mcp";
export const HUB_CONFIG_FILE = `${HUB_DIR}/hub.json`;
export const CONFIGURE_MCP_SCRIPT = "/usr/local/lib/t3m/configure-mcp.sh";
export const AGENT_GUIDANCE_SCRIPT = "/usr/local/lib/t3m/agent-guidance.sh";
/** Present on images whose configure-mcp.sh knows the hub. */
export const PTERO_GUIDE = "/usr/local/share/t3m/PTERO.md";
export const CODEMAP_GUIDE = "/usr/local/share/t3m/CODEMAP.md";
const DEV_GID = 1000;
export const MAX_PTERO_SERVERS = 200;

export const PTERO_MODES = ["read-only", "full"] as const;
export type PteroMode = (typeof PTERO_MODES)[number];

export interface PteroServerSetting {
  /** The panel's short identifier (8 hex characters). */
  id: string;
  uuid?: string;
  name: string;
  mode: PteroMode;
  /** Console line meaning "started", e.g. "Done \\(". */
  readyPattern?: string;
}

export interface PteroSettings {
  enabled: boolean;
  /** Client API key (ptlc_…). Never sent to the browser or into environments. */
  apiKey: string;
  /** https://panel.example.com */
  panelUrl: string;
  /** Servers agents may see. Anything else is invisible to them. */
  servers: PteroServerSetting[];
  updatedAt?: number;
}

export const DEFAULT_PTERO: PteroSettings = { enabled: false, apiKey: "", panelUrl: "", servers: [] };

export interface PublicPtero extends Omit<PteroSettings, "apiKey"> {
  keySet: boolean;
  keyHint?: string;
}

export function publicPtero(d: PteroSettings): PublicPtero {
  const { apiKey, ...rest } = d;
  return { ...rest, keySet: apiKey !== "", keyHint: keyHint(apiKey) };
}

/** "https://panel.example" from what an admin pastes (trailing slash, /api, /api/client). */
export function normalizePanelUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/api(\/client)?$/i, "");
}

/** Returns an error message, or null when the settings are usable. */
export function validatePtero(d: PteroSettings): string | null {
  if (d.enabled && !d.apiKey) return "Add a Client API key to enable the Pterodactyl tools";
  if (d.enabled && !d.panelUrl) return "Add the panel URL to enable the Pterodactyl tools";
  if (/\s/.test(d.apiKey)) return "The API key can't contain spaces";
  if (d.apiKey.startsWith("ptla_")) {
    return "That's an Application API key, which can create, suspend and delete servers. Use a Client API key (Account → API Credentials, starts with ptlc_).";
  }
  if (d.panelUrl) {
    let u: URL;
    try {
      u = new URL(d.panelUrl);
    } catch {
      return "Panel URL must be a full URL, like https://panel.example.com";
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return "Panel URL must start with https://";
    if (u.search || u.hash) return "Panel URL can't have a query or fragment";
  }
  if (d.servers.length > MAX_PTERO_SERVERS) return `At most ${MAX_PTERO_SERVERS} servers`;
  const seen = new Set<string>();
  for (const s of d.servers) {
    if (!/^[0-9a-f]{8}$/.test(s.id)) return `"${s.id}" isn't a server identifier (8 hex characters, as in the panel's URL)`;
    if (seen.has(s.id)) return `Server ${s.id} is listed twice`;
    seen.add(s.id);
    if (!s.name.trim() || s.name.length > 200) return `Server ${s.id} needs a name (up to 200 characters)`;
    if (!PTERO_MODES.includes(s.mode)) return `Server ${s.name}: mode must be read-only or full`;
    if (s.readyPattern !== undefined) {
      if (s.readyPattern.length > 200) return `Server ${s.name}: the ready line pattern is limited to 200 characters`;
      try {
        new RegExp(s.readyPattern);
      } catch {
        return `Server ${s.name}: the ready line pattern isn't a valid regular expression`;
      }
      // The hub runs patterns on a linear-time engine, which has no lookahead or backreferences.
      if (/\(\?[=!]|\\[1-9]|\\k</.test(s.readyPattern)) {
        return `Server ${s.name}: the ready line pattern can't use lookahead or backreferences`;
      }
    }
  }
  return null;
}

/** A non-blocking hint about the key, or undefined. */
export function pteroKeyWarning(key: string): string | undefined {
  if (key && !key.startsWith("ptlc_")) return "Pterodactyl Client API keys start with ptlc_. Check that you pasted the right key (Pelican keys may differ).";
  return undefined;
}

/** True when the tools can be offered at all. */
export function pteroActive(d: PteroSettings): boolean {
  return d.enabled && d.apiKey !== "" && d.panelUrl !== "";
}

/** The module config pushed to the hub (with the key), or undefined when off. */
export function pteroHubConfig(d: PteroSettings): Record<string, unknown> | undefined {
  if (!pteroActive(d)) return undefined;
  return {
    panelUrl: d.panelUrl,
    apiKey: d.apiKey,
    servers: d.servers.map((s) => ({ id: s.id, ...(s.uuid ? { uuid: s.uuid } : {}), name: s.name, mode: s.mode, ...(s.readyPattern ? { readyPattern: s.readyPattern } : {}) })),
  };
}

// --------------------------------------------------- environment files --

/** /etc/t3m-mcp/hub.json for one environment. No modules: no token either. */
export function renderHubConfig(url: string, token: string | undefined, modules: string[]): string {
  const out = modules.length && token ? { url, token, modules } : { modules: [] };
  return `${JSON.stringify(out, null, 2)}\n`;
}

export function hubTarFiles(url: string, token: string | undefined, modules: string[]): { name: string; content?: string; mode: number; gid?: number; dir?: boolean }[] {
  const dir = HUB_DIR.replace(/^\//, "");
  return [
    { name: `${dir}/`, dir: true, mode: 0o750, gid: DEV_GID },
    { name: `${dir}/hub.json`, content: renderHubConfig(url, token, modules), mode: 0o640, gid: DEV_GID },
  ];
}

/** Runs as root after the files are copied in: ownership by name, in case the archive's ids didn't stick. */
export const HUB_FIX_PERMISSIONS = `set -e
chown root:dev ${HUB_DIR} ${HUB_CONFIG_FILE} 2>/dev/null || chown 0:1000 ${HUB_DIR} ${HUB_CONFIG_FILE}
chmod 0750 ${HUB_DIR}
chmod 0640 ${HUB_CONFIG_FILE}`;

/**
 * Runs as dev in a running container: registers or removes the hub's MCP
 * servers and the agents' notes now. Prints "missing" on images that predate
 * the hub, so the dashboard can say the image needs a rebuild. An image that
 * knows the hub but predates a module the environment now has (code maps) is
 * still applied (its other modules, e.g. ptero, keep working) and also
 * prints "missing". So does an image whose sandbox server still expects the
 * key in the environment (no features/sandbox-hub marker).
 */
export function hubApplyScript(modules: string[]): string {
  const codemapCheck = modules.includes("codemap") ? `\n  [ -f ${CODEMAP_GUIDE} ] || echo missing` : "";
  const sandboxCheck = modules.includes("sandbox") ? `\n  [ -f ${SANDBOX_HUB_MARKER} ] || echo missing` : "";
  return `if [ -x ${CONFIGURE_MCP_SCRIPT} ] && [ -f ${PTERO_GUIDE} ]; then
  ${CONFIGURE_MCP_SCRIPT} && ${AGENT_GUIDANCE_SCRIPT} || exit 1${codemapCheck}${sandboxCheck}
  echo applied
else
  echo missing
fi`;
}

/** The apply script for an environment without code maps (kept for older callers and tests). */
export const HUB_APPLY_SCRIPT = hubApplyScript([]);
