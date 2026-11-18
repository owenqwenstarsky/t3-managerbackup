/**
 * Settings written by the dashboard (Settings → Cloud sandboxes) to
 * /etc/t3m-sandbox/config.json, root:dev 0640. Read again on every tool call,
 * so a new key or new limits apply without restarting the agent.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { SIZE_NAMES, type Size, sizeRank } from "./provider.js";

export const DEFAULT_CONFIG_FILE = "/etc/t3m-sandbox/config.json";

export interface SandboxConfig {
  enabled: boolean;
  apiKey: string;
  /** undefined: the provider's public API. */
  apiUrl?: string;
  /** Environment name, used as the t3m-env label. */
  envName: string;
  maxSandboxes: number;
  /** Idle minutes before a sandbox stops (and with it, its disk is erased). */
  autoStopMinutes: number;
  maxCommandTimeoutSec: number;
  /** Size when the agent doesn't pick one. Never above maxSize. */
  defaultSize: Size;
  /** Largest size agents may create. */
  maxSize: Size;
  /** Saved snapshot new sandboxes start from. */
  defaultSnapshot?: string;
  /** Named provider environment (repos, secrets) to attach. undefined: none of the account's secrets. */
  providerEnvironment?: string;
}

export class ConfigError extends Error {}

export const NOT_CONFIGURED =
  "Cloud sandboxes aren't set up for this environment. An admin can enable them and add an API key in the T3 Manager dashboard under Settings → Cloud sandboxes.";

function num(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : def;
  return Math.min(max, Math.max(min, n));
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function size(v: unknown, def: Size): Size {
  return typeof v === "string" && (SIZE_NAMES as string[]).includes(v) ? (v as Size) : def;
}

/** Parses the file's JSON. Throws ConfigError with an agent-facing message. */
export function parseConfig(raw: unknown): SandboxConfig {
  if (!raw || typeof raw !== "object") throw new ConfigError(NOT_CONFIGURED);
  const r = raw as Record<string, unknown>;
  const apiKey = str(r.apiKey) ?? "";
  if (r.enabled !== true || !apiKey) throw new ConfigError(NOT_CONFIGURED);
  const maxSize = size(r.maxSize, "large");
  let defaultSize = size(r.defaultSize, "default");
  if (sizeRank(defaultSize) > sizeRank(maxSize)) defaultSize = maxSize;
  return {
    enabled: true,
    apiKey,
    apiUrl: str(r.apiUrl),
    envName: (str(r.envName) ?? hostname()).slice(0, 63),
    maxSandboxes: num(r.maxSandboxes, 3, 1, 20),
    autoStopMinutes: num(r.autoStopMinutes, 15, 5, 120),
    maxCommandTimeoutSec: num(r.maxCommandTimeoutSec, 1800, 30, 3600),
    defaultSize,
    maxSize,
    defaultSnapshot: str(r.defaultSnapshot),
    providerEnvironment: str(r.providerEnvironment),
  };
}

export function loadConfig(file = process.env.T3M_SANDBOX_CONFIG || DEFAULT_CONFIG_FILE): SandboxConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES") {
      throw new ConfigError(`Can't read ${file} (permission denied). An admin can fix it with Settings → Cloud sandboxes → Apply to environments in the T3 Manager dashboard.`);
    }
    throw new ConfigError(NOT_CONFIGURED);
  }
  try {
    return parseConfig(JSON.parse(text));
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${file} isn't valid JSON. Save Settings → Cloud sandboxes in the dashboard again.`);
  }
}
