/**
 * Cloud sandboxes for the agents (Settings → Cloud sandboxes), provided by
 * boat.dev and served by the MCP hub (services/mcp-hub, module "sandbox").
 *
 * The account key never enters an environment: agents run as dev with sudo
 * and could read anything written there. The dashboard pushes the key and
 * the limits to the hub (mcphub.ts), and environments that may use sandboxes
 * get "sandbox" in their /etc/t3m-mcp/hub.json modules. The image's stdio MCP
 * server (images/t3-env/sandbox-mcp) reaches the provider through the hub
 * with that token; the hub enforces each environment's limits, labels and
 * ownership, signs file transfer URLs, sweeps leftovers and lets admins list
 * and stop every sandbox. configure-mcp.sh and agent-guidance.sh register the
 * server and its notes from hub.json, like the other hub modules.
 *
 * Images from before the move read /etc/t3m-sandbox/config.json, which held
 * the key. The dashboard overwrites that file with a keyless marker (tar
 * can't delete) and removes the folder in running containers; those images
 * have no sandboxes until they're updated.
 *
 * Access is for every environment, or only the ones an admin picks
 * (EnvRecord.features.sandbox).
 *
 * Agent-facing text never names the provider; only this admin side does.
 */

export const SANDBOX_DIR = "/etc/t3m-sandbox";
export const SANDBOX_CONFIG_FILE = `${SANDBOX_DIR}/config.json`;
/** Where the Daytona integration this replaced kept its config; removed on sync. */
export const LEGACY_DAYTONA_DIR = "/etc/t3m-daytona";
export const SANDBOX_SERVER = "/opt/t3m/sandbox-mcp/server.mjs";
/** Present on images whose sandbox server goes through the hub. */
export const SANDBOX_HUB_MARKER = "/usr/local/share/t3m/features/sandbox-hub";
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

export const SANDBOX_ACCESS = ["all", "selected"] as const;
export type SandboxAccess = (typeof SANDBOX_ACCESS)[number];

export interface SandboxSettings {
  enabled: boolean;
  /** "all": every environment; "selected": only those with features.sandbox. */
  access: SandboxAccess;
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
  access: "all",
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
  if (!SANDBOX_ACCESS.includes(d.access)) return `Access is ${SANDBOX_ACCESS.join(" or ")}`;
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

/** True when sandboxes can be offered at all. */
export function sandboxActive(d: SandboxSettings): boolean {
  return d.enabled && d.apiKey !== "";
}

/** Whether one environment may use sandboxes, given its opt-in. */
export function sandboxAllowed(d: SandboxSettings, features: { sandbox?: boolean } | undefined): boolean {
  return sandboxActive(d) && (d.access === "all" || features?.sandbox === true);
}

/** The module config pushed to the hub (with the key), or undefined when off. */
export function sandboxHubConfig(d: SandboxSettings): Record<string, unknown> | undefined {
  if (!sandboxActive(d)) return undefined;
  return {
    apiKey: d.apiKey,
    ...(d.apiUrl ? { apiUrl: d.apiUrl } : {}),
    maxSandboxes: d.maxSandboxes,
    autoStopMinutes: d.autoStopMinutes,
    maxCommandTimeoutSec: d.maxCommandTimeoutSec,
    defaultSize: d.defaultSize,
    maxSize: d.maxSize,
    ...(d.defaultSnapshot ? { defaultSnapshot: d.defaultSnapshot } : {}),
    ...(d.providerEnvironment ? { providerEnvironment: d.providerEnvironment } : {}),
  };
}

/**
 * What /etc/t3m-sandbox/config.json now holds: no key. Older images read it
 * and report sandboxes as off; newer ones don't read it at all.
 */
export const SANDBOX_TOMBSTONE = `${JSON.stringify({ enabled: false, movedTo: "mcp-hub" }, null, 2)}\n`;

/** Overwrites the old key file in a container (works on stopped ones too: tar can't delete). */
export function sandboxTombstoneFiles(): { name: string; content?: string; mode: number; gid?: number; dir?: boolean }[] {
  const dir = SANDBOX_DIR.replace(/^\//, "");
  return [
    { name: `${dir}/`, dir: true, mode: 0o750, gid: DEV_GID },
    { name: `${dir}/config.json`, content: SANDBOX_TOMBSTONE, mode: 0o640, gid: DEV_GID },
  ];
}

/** Runs as root in a running container: the old key file and the Daytona one before it go entirely. */
export const SANDBOX_CLEANUP = `rm -rf ${SANDBOX_DIR} ${LEGACY_DAYTONA_DIR}`;

export interface LiveSandbox {
  id: string;
  name: string;
  env?: string;
  session?: string;
  state: string;
  size?: string;
  cpu: number;
  memory: number;
  disk: number;
  createdAt?: string;
  error?: string;
}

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
