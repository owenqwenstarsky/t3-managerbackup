/**
 * Cloud sandboxes for the agents (Settings → Cloud sandboxes), provided by
 * boat.dev.
 *
 * The image ships a stdio MCP server (images/t3-env/sandbox-mcp) that Claude
 * Code and Codex start per session. The dashboard writes one file per
 * environment, /etc/t3m-sandbox/config.json (root:dev 0640), holding the
 * account API key, the limits and the environment's name (the sandboxes'
 * t3m-env label). The server reads it on every tool call, so a new key or new
 * limits apply without restarting agents. The image's configure-mcp.sh, run
 * as dev on every start and right after a save, registers or removes the
 * server in ~/.claude.json and ~/.codex/config.toml; agent-guidance.sh adds or
 * removes the usage notes in CLAUDE.md / AGENTS.md / GEMINI.md.
 *
 * Agent-facing text never names the provider; only this admin side does.
 */

export const SANDBOX_DIR = "/etc/t3m-sandbox";
export const SANDBOX_CONFIG_FILE = `${SANDBOX_DIR}/config.json`;
/** Where the Daytona integration this replaced kept its config; removed on sync. */
export const LEGACY_DAYTONA_DIR = "/etc/t3m-daytona";
export const CONFIGURE_MCP_SCRIPT = "/usr/local/lib/t3m/configure-mcp.sh";
export const AGENT_GUIDANCE_SCRIPT = "/usr/local/lib/t3m/agent-guidance.sh";
export const SANDBOX_SERVER = "/opt/t3m/sandbox-mcp/server.mjs";
export const DEFAULT_SANDBOX_API_URL = "https://boat.dev/api/v1";
const DEV_GID = 1000;

/** Machine sizes, smallest first. */
export const SANDBOX_SIZES = ["small", "default", "large", "xlarge"] as const;
export type SandboxSize = (typeof SANDBOX_SIZES)[number];
export const SIZE_LABELS: Record<SandboxSize, string> = {
  small: "small: 2 vCPU, 4 GB RAM",
  default: "default: 4 vCPU, 8 GB RAM",
  large: "large: 8 vCPU, 16 GB RAM",
  xlarge: "xlarge: 16 vCPU, 32 GB RAM ($100 plan or higher)",
};

export const SANDBOX_LIMITS = {
  maxSandboxes: { min: 1, max: 20, default: 3 },
  autoStopMinutes: { min: 5, max: 120, default: 15 },
  maxCommandTimeoutSec: { min: 60, max: 3600, default: 1800 },
} as const;

export interface SandboxSettings {
  enabled: boolean;
  /** Never sent to the browser. */
  apiKey: string;
  /** Empty: boat.dev's API (https://boat.dev/api/v1). */
  apiUrl: string;
  maxSandboxes: number;
  autoStopMinutes: number;
  maxCommandTimeoutSec: number;
  /** Size when the agent doesn't pick one. */
  defaultSize: SandboxSize;
  /** Largest size agents may create. */
  maxSize: SandboxSize;
  /** Empty: a clean machine. Otherwise a saved snapshot name. */
  defaultSnapshot: string;
  /** Empty: sandboxes get none of the account's secrets (noEnv). Otherwise a boat environment name. */
  providerEnvironment: string;
  updatedAt?: number;
}

export const DEFAULT_SANDBOX: SandboxSettings = {
  enabled: false,
  apiKey: "",
  apiUrl: "",
  maxSandboxes: SANDBOX_LIMITS.maxSandboxes.default,
  autoStopMinutes: SANDBOX_LIMITS.autoStopMinutes.default,
  maxCommandTimeoutSec: SANDBOX_LIMITS.maxCommandTimeoutSec.default,
  defaultSize: "default",
  maxSize: "large",
  defaultSnapshot: "",
  providerEnvironment: "",
};

/** What the browser sees: no key, only whether one is saved and a hint. */
export interface PublicSandbox extends Omit<SandboxSettings, "apiKey"> {
  keySet: boolean;
  keyHint?: string;
}

export function keyHint(key: string): string | undefined {
  if (!key) return undefined;
  return key.length <= 12 ? "…" + key.slice(-2) : `${key.slice(0, 6)}…${key.slice(-4)}`;
}

export function publicSandbox(d: SandboxSettings): PublicSandbox {
  const { apiKey, ...rest } = d;
  return { ...rest, keySet: apiKey !== "", keyHint: keyHint(apiKey) };
}

/** "" or an http(s) URL without a trailing slash. */
export function normalizeApiUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

const sizeRank = (s: SandboxSize) => SANDBOX_SIZES.indexOf(s);

/** Returns an error message, or null when the settings are usable. */
export function validateSandbox(d: SandboxSettings): string | null {
  if (d.enabled && !d.apiKey) return "Add an API key to enable cloud sandboxes";
  if (/\s/.test(d.apiKey)) return "The API key can't contain spaces";
  if (d.apiUrl) {
    let u: URL;
    try {
      u = new URL(d.apiUrl);
    } catch {
      return `API URL must be a full URL, like ${DEFAULT_SANDBOX_API_URL}`;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return "API URL must start with https://";
  }
  for (const [k, lim] of Object.entries(SANDBOX_LIMITS)) {
    const v = d[k as keyof typeof SANDBOX_LIMITS];
    if (!Number.isInteger(v) || v < lim.min || v > lim.max) return `${k} must be a whole number from ${lim.min} to ${lim.max}`;
  }
  if (!SANDBOX_SIZES.includes(d.defaultSize) || !SANDBOX_SIZES.includes(d.maxSize)) return `Sizes are ${SANDBOX_SIZES.join(", ")}`;
  if (sizeRank(d.defaultSize) > sizeRank(d.maxSize)) return "The default size can't be larger than the largest allowed size";
  if (d.defaultSnapshot && !/^[A-Za-z0-9._-]{1,120}$/.test(d.defaultSnapshot)) return "Saved snapshot names use letters, digits and . _ -";
  if (d.providerEnvironment && !/^[A-Za-z0-9._-]{1,120}$/.test(d.providerEnvironment)) return "Environment names use letters, digits and . _ -";
  return null;
}

/** A non-blocking hint about the key, or undefined. */
export function keyWarning(key: string): string | undefined {
  if (key && !key.startsWith("boat_")) return "boat.dev API keys start with boat_. Check that you pasted the right key.";
  return undefined;
}

/** The file the MCP server reads, for one environment. */
export function renderSandboxConfig(d: SandboxSettings, envName: string): string {
  const out = {
    enabled: d.enabled && d.apiKey !== "",
    apiKey: d.enabled ? d.apiKey : "",
    apiUrl: d.apiUrl || undefined,
    envName,
    maxSandboxes: d.maxSandboxes,
    autoStopMinutes: d.autoStopMinutes,
    maxCommandTimeoutSec: d.maxCommandTimeoutSec,
    defaultSize: d.defaultSize,
    maxSize: d.maxSize,
    defaultSnapshot: d.defaultSnapshot || undefined,
    providerEnvironment: d.providerEnvironment || undefined,
  };
  return JSON.stringify(out, null, 2) + "\n";
}

/** The managed files for a tar archive extracted at /. Disabled: the key is not written at all. */
export function sandboxTarFiles(d: SandboxSettings, envName: string): { name: string; content?: string; mode: number; gid?: number; dir?: boolean }[] {
  const dir = SANDBOX_DIR.replace(/^\//, "");
  return [
    { name: `${dir}/`, dir: true, mode: 0o750, gid: DEV_GID },
    { name: `${dir}/config.json`, content: renderSandboxConfig(d, envName), mode: 0o640, gid: DEV_GID },
  ];
}

/**
 * Runs as root after the files are copied in: ownership by name, in case the
 * archive's ids didn't stick. Also removes the old Daytona config (and its key).
 */
export const SANDBOX_FIX_PERMISSIONS = `set -e
chown root:dev ${SANDBOX_DIR} ${SANDBOX_CONFIG_FILE} 2>/dev/null || chown 0:1000 ${SANDBOX_DIR} ${SANDBOX_CONFIG_FILE}
chmod 0750 ${SANDBOX_DIR}
chmod 0640 ${SANDBOX_CONFIG_FILE}
rm -rf ${LEGACY_DAYTONA_DIR}`;

/**
 * Runs as dev in a running container: registers or removes the MCP server and
 * the CLAUDE.md / AGENTS.md notes now. Prints "missing" on images that predate
 * the sandbox server, so the dashboard can say the image needs a rebuild.
 */
export const SANDBOX_APPLY_SCRIPT = `if [ -x ${CONFIGURE_MCP_SCRIPT} ] && [ -f ${SANDBOX_SERVER} ]; then
  ${CONFIGURE_MCP_SCRIPT} && ${AGENT_GUIDANCE_SCRIPT} && echo applied
else
  echo missing
fi`;

export interface SandboxTestResult {
  ok: boolean;
  message: string;
}

/**
 * Interprets GET {apiUrl}/sandboxes?limit=1. That needs only sandbox.read,
 * which a key with the `ci` preset has (it has no account.read, so /me won't do).
 */
export function interpretKeyCheck(status: number, body: unknown): SandboxTestResult {
  const b = (body ?? {}) as { code?: unknown; message?: unknown };
  const why = typeof b.message === "string" ? `: ${b.message}` : "";
  if (status === 401) return { ok: false, message: `boat.dev rejected the API key${why}` };
  if (status === 403) {
    return { ok: false, message: `The key works but may not list sandboxes${why}. Create a key with the ci preset (create, run, files and delete its own sandboxes).` };
  }
  if (status < 200 || status >= 300) return { ok: false, message: `boat.dev answered ${status}${why}` };
  return { ok: true, message: "Connected to boat.dev. The key can list sandboxes; use one with the ci preset so it can also create, use and delete them." };
}

export async function testSandboxKey(d: Pick<SandboxSettings, "apiKey" | "apiUrl">, fetchImpl: typeof fetch = fetch): Promise<SandboxTestResult> {
  if (!d.apiKey) return { ok: false, message: "No API key saved" };
  const base = d.apiUrl || DEFAULT_SANDBOX_API_URL;
  try {
    const res = await fetchImpl(`${base}/sandboxes?limit=1`, {
      headers: { Authorization: `Bearer ${d.apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => undefined);
    const r = interpretKeyCheck(res.status, body);
    const warn = keyWarning(d.apiKey);
    return r.ok || !warn ? r : { ...r, message: `${r.message} ${warn}` };
  } catch (e) {
    return { ok: false, message: `Couldn't reach ${base}: ${(e as Error).message}` };
  }
}
