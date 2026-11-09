/**
 * Settings written by the dashboard (Settings → Daytona) to
 * /etc/t3m-daytona/config.json, root:dev 0640. Read again on every tool call,
 * so a new key or new limits apply without restarting the agent.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

export const DEFAULT_CONFIG_FILE = "/etc/t3m-daytona/config.json";

export interface DaytonaConfig {
  enabled: boolean;
  apiKey: string;
  apiUrl?: string;
  target?: string;
  /** Environment name, used as the t3m-env label. */
  envName: string;
  maxSandboxes: number;
  autoStopMinutes: number;
  maxCommandTimeoutSec: number;
  defaultSnapshot?: string;
}

export class ConfigError extends Error {}

export const NOT_CONFIGURED =
  "Daytona isn't set up for this environment. An admin can enable it and add an API key in the T3 Manager dashboard under Settings → Daytona.";

function num(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : def;
  return Math.min(max, Math.max(min, n));
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Parses the file's JSON. Throws ConfigError with an agent-facing message. */
export function parseConfig(raw: unknown): DaytonaConfig {
  if (!raw || typeof raw !== "object") throw new ConfigError(NOT_CONFIGURED);
  const r = raw as Record<string, unknown>;
  const apiKey = str(r.apiKey) ?? "";
  if (r.enabled !== true || !apiKey) throw new ConfigError(NOT_CONFIGURED);
  return {
    enabled: true,
    apiKey,
    apiUrl: str(r.apiUrl),
    target: str(r.target),
    envName: (str(r.envName) ?? hostname()).slice(0, 63),
    maxSandboxes: num(r.maxSandboxes, 3, 1, 20),
    autoStopMinutes: num(r.autoStopMinutes, 15, 5, 120),
    maxCommandTimeoutSec: num(r.maxCommandTimeoutSec, 1800, 30, 3600),
    defaultSnapshot: str(r.defaultSnapshot),
  };
}

export function loadConfig(file = process.env.T3M_DAYTONA_CONFIG || DEFAULT_CONFIG_FILE): DaytonaConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES") {
      throw new ConfigError(`Can't read ${file} (permission denied). An admin can fix it with Settings → Daytona → Apply to environments in the T3 Manager dashboard.`);
    }
    throw new ConfigError(NOT_CONFIGURED);
  }
  try {
    return parseConfig(JSON.parse(text));
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${file} isn't valid JSON. Save Settings → Daytona in the dashboard again.`);
  }
}
