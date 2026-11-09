/**
 * Daytona cloud sandboxes for the agents (Settings → Daytona).
 *
 * The image ships a stdio MCP server (images/t3-env/daytona-mcp) that Claude
 * Code and Codex start per session. The dashboard writes one file per
 * environment, /etc/t3m-daytona/config.json (root:dev 0640), holding the org
 * API key, the limits and the environment's name (the sandboxes' t3m-env
 * label). The server reads it on every tool call, so a new key or new limits
 * apply without restarting agents. The image's configure-mcp.sh, run as dev on
 * every start and right after a save, registers or removes the server in
 * ~/.claude.json and ~/.codex/config.toml; agent-guidance.sh adds or removes
 * the usage notes in CLAUDE.md / AGENTS.md.
 */

export const DAYTONA_DIR = "/etc/t3m-daytona";
export const DAYTONA_CONFIG_FILE = `${DAYTONA_DIR}/config.json`;
export const CONFIGURE_MCP_SCRIPT = "/usr/local/lib/t3m/configure-mcp.sh";
export const AGENT_GUIDANCE_SCRIPT = "/usr/local/lib/t3m/agent-guidance.sh";
export const DEFAULT_DAYTONA_API_URL = "https://app.daytona.io/api";
const DEV_GID = 1000;

export const DAYTONA_TARGETS = ["", "us", "eu"] as const;

export const DAYTONA_LIMITS = {
  maxSandboxes: { min: 1, max: 20, default: 3 },
  autoStopMinutes: { min: 5, max: 120, default: 15 },
  maxCommandTimeoutSec: { min: 60, max: 3600, default: 1800 },
} as const;

export interface DaytonaSettings {
  enabled: boolean;
  /** Never sent to the browser. */
  apiKey: string;
  /** Empty: Daytona's cloud (https://app.daytona.io/api). */
  apiUrl: string;
  /** Empty: the organisation's default region. */
  target: string;
  maxSandboxes: number;
  autoStopMinutes: number;
  maxCommandTimeoutSec: number;
  /** Empty: Daytona's default snapshot. */
  defaultSnapshot: string;
  updatedAt?: number;
}

export const DEFAULT_DAYTONA: DaytonaSettings = {
  enabled: false,
  apiKey: "",
  apiUrl: "",
  target: "",
  maxSandboxes: DAYTONA_LIMITS.maxSandboxes.default,
  autoStopMinutes: DAYTONA_LIMITS.autoStopMinutes.default,
  maxCommandTimeoutSec: DAYTONA_LIMITS.maxCommandTimeoutSec.default,
  defaultSnapshot: "",
};

/** What the browser sees: no key, only whether one is saved and a hint. */
export interface PublicDaytona extends Omit<DaytonaSettings, "apiKey"> {
  keySet: boolean;
  keyHint?: string;
}

export function keyHint(key: string): string | undefined {
  if (!key) return undefined;
  return key.length <= 12 ? "…" + key.slice(-2) : `${key.slice(0, 6)}…${key.slice(-4)}`;
}

export function publicDaytona(d: DaytonaSettings): PublicDaytona {
  const { apiKey, ...rest } = d;
  return { ...rest, keySet: apiKey !== "", keyHint: keyHint(apiKey) };
}

/** "" or an http(s) URL without a trailing slash. */
export function normalizeApiUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Returns an error message, or null when the settings are usable. */
export function validateDaytona(d: DaytonaSettings): string | null {
  if (d.enabled && !d.apiKey) return "Add an API key to enable Daytona";
  if (/\s/.test(d.apiKey)) return "The API key can't contain spaces";
  if (d.apiUrl) {
    let u: URL;
    try {
      u = new URL(d.apiUrl);
    } catch {
      return "API URL must be a full URL, like https://app.daytona.io/api";
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return "API URL must start with https://";
  }
  if (!(DAYTONA_TARGETS as readonly string[]).includes(d.target)) return "Region must be us, eu or the default";
  for (const [k, lim] of Object.entries(DAYTONA_LIMITS)) {
    const v = d[k as keyof typeof DAYTONA_LIMITS];
    if (!Number.isInteger(v) || v < lim.min || v > lim.max) return `${k} must be a whole number from ${lim.min} to ${lim.max}`;
  }
  if (d.defaultSnapshot && !/^[A-Za-z0-9._:/@-]{1,200}$/.test(d.defaultSnapshot)) return "Snapshot names use letters, digits and . _ : / @ -";
  return null;
}

/** The file the MCP server reads, for one environment. */
export function renderDaytonaConfig(d: DaytonaSettings, envName: string): string {
  const out = {
    enabled: d.enabled && d.apiKey !== "",
    apiKey: d.enabled ? d.apiKey : "",
    apiUrl: d.apiUrl || undefined,
    target: d.target || undefined,
    envName,
    maxSandboxes: d.maxSandboxes,
    autoStopMinutes: d.autoStopMinutes,
    maxCommandTimeoutSec: d.maxCommandTimeoutSec,
    defaultSnapshot: d.defaultSnapshot || undefined,
  };
  return JSON.stringify(out, null, 2) + "\n";
}

/** The managed files for a tar archive extracted at /. Disabled: the key is not written at all. */
export function daytonaTarFiles(d: DaytonaSettings, envName: string): { name: string; content?: string; mode: number; gid?: number; dir?: boolean }[] {
  const dir = DAYTONA_DIR.replace(/^\//, "");
  return [
    { name: `${dir}/`, dir: true, mode: 0o750, gid: DEV_GID },
    { name: `${dir}/config.json`, content: renderDaytonaConfig(d, envName), mode: 0o640, gid: DEV_GID },
  ];
}

/** Runs as root after the files are copied in: ownership by name, in case the archive's ids didn't stick. */
export const DAYTONA_FIX_PERMISSIONS = `set -e
chown root:dev ${DAYTONA_DIR} ${DAYTONA_CONFIG_FILE} 2>/dev/null || chown 0:1000 ${DAYTONA_DIR} ${DAYTONA_CONFIG_FILE}
chmod 0750 ${DAYTONA_DIR}
chmod 0640 ${DAYTONA_CONFIG_FILE}`;

/**
 * Runs as dev in a running container: registers or removes the MCP server and
 * the CLAUDE.md / AGENTS.md notes now. Prints "missing" on images that predate
 * the Daytona integration, so the dashboard can say the image needs a rebuild.
 */
export const DAYTONA_APPLY_SCRIPT = `if [ -x ${CONFIGURE_MCP_SCRIPT} ] && [ -f /opt/t3m/daytona-mcp/server.mjs ]; then
  ${CONFIGURE_MCP_SCRIPT} && ${AGENT_GUIDANCE_SCRIPT} && echo applied
else
  echo missing
fi`;

export interface DaytonaTestResult {
  ok: boolean;
  message: string;
  keyName?: string;
  /** Permissions the MCP server needs that the key lacks. */
  missingPermissions?: string[];
}

export const REQUIRED_PERMISSIONS = ["write:sandboxes", "delete:sandboxes"];

/** Interprets GET {apiUrl}/api-keys/current. */
export function interpretKeyCheck(status: number, body: unknown): DaytonaTestResult {
  if (status === 401) return { ok: false, message: "Daytona rejected the API key" };
  if (status === 403) return { ok: false, message: "The API key isn't allowed to read its own details. Check its permissions in Daytona." };
  if (status < 200 || status >= 300) return { ok: false, message: `Daytona answered ${status}` };
  const b = (body ?? {}) as { name?: unknown; permissions?: unknown; expiresAt?: unknown };
  const perms = Array.isArray(b.permissions) ? b.permissions.filter((p): p is string => typeof p === "string") : undefined;
  const missing = perms ? REQUIRED_PERMISSIONS.filter((p) => !perms.includes(p)) : [];
  const keyName = typeof b.name === "string" ? b.name : undefined;
  if (missing.length) {
    return { ok: false, keyName, missingPermissions: missing, message: `The key works but lacks ${missing.join(" and ")}, which creating and deleting sandboxes needs` };
  }
  const expires = typeof b.expiresAt === "string" ? ` It expires ${b.expiresAt.slice(0, 10)}.` : "";
  return { ok: true, keyName, message: `Connected${keyName ? ` with key “${keyName}”` : ""}.${expires}` };
}

export async function testDaytonaKey(d: Pick<DaytonaSettings, "apiKey" | "apiUrl">, fetchImpl: typeof fetch = fetch): Promise<DaytonaTestResult> {
  if (!d.apiKey) return { ok: false, message: "No API key saved" };
  const base = d.apiUrl || DEFAULT_DAYTONA_API_URL;
  try {
    const res = await fetchImpl(`${base}/api-keys/current`, {
      headers: { Authorization: `Bearer ${d.apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => undefined);
    return interpretKeyCheck(res.status, body);
  } catch (e) {
    return { ok: false, message: `Couldn't reach ${base}: ${(e as Error).message}` };
  }
}
