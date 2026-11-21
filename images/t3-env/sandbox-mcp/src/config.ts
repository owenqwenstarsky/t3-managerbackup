/**
 * Where the server finds the MCP hub, and the limits the hub gives it.
 *
 * The dashboard writes /etc/t3m-mcp/hub.json (root:dev 0640): the hub's URL,
 * this environment's token and the hub modules it may use. Sandboxes are on
 * when "sandbox" is one of them. The provider key stays in the hub; the hub
 * answers POST /api/sandbox/config with the limits (read again on every tool
 * call, so new limits apply without restarting the agent).
 */
import { readFileSync } from "node:fs";
import { SIZE_NAMES, type Size, sizeRank } from "./provider.js";

export const DEFAULT_HUB_CONFIG = "/etc/t3m-mcp/hub.json";

export interface HubAccess {
  /** Base URL of the hub's agent port, without a trailing slash. */
  url: string;
  token: string;
}

export interface SandboxConfig {
  hub: HubAccess;
  /** Environment name, used as the t3m-env label (the hub sets it either way). */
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
  /** The sandbox user's home. */
  home: string;
  /** Directories files can be transferred to and from directly. */
  transferRoots: string[];
  /** Where other files are copied before a download. */
  staging: string;
}

export class ConfigError extends Error {}

export const NOT_CONFIGURED =
  "Cloud sandboxes aren't set up for this environment. An admin can enable them in the T3 Manager dashboard under Settings → Cloud sandboxes.";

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

/** The hub's answer to /api/sandbox/config, clamped, plus how to reach the hub. */
export function parseConfig(raw: unknown, hub: HubAccess): SandboxConfig {
  if (!raw || typeof raw !== "object") throw new ConfigError(NOT_CONFIGURED);
  const r = raw as Record<string, unknown>;
  const maxSize = size(r.maxSize, "large");
  let defaultSize = size(r.defaultSize, "default");
  if (sizeRank(defaultSize) > sizeRank(maxSize)) defaultSize = maxSize;
  const roots = Array.isArray(r.transferRoots) ? r.transferRoots.filter((x): x is string => typeof x === "string" && x.startsWith("/")) : [];
  const home = str(r.home) ?? "/home/user";
  return {
    hub,
    envName: (str(r.envName) ?? "unknown").slice(0, 63),
    maxSandboxes: num(r.maxSandboxes, 3, 1, 20),
    autoStopMinutes: num(r.autoStopMinutes, 15, 5, 120),
    maxCommandTimeoutSec: num(r.maxCommandTimeoutSec, 1800, 30, 3600),
    defaultSize,
    maxSize,
    defaultSnapshot: str(r.defaultSnapshot),
    home,
    transferRoots: roots.length ? roots : [home, "/tmp"],
    staging: str(r.staging) ?? "/tmp",
  };
}

/** Reads hub.json. Throws ConfigError with an agent-facing message when sandboxes aren't on here. */
export function readHubAccess(file = process.env.T3M_HUB_CONFIG || DEFAULT_HUB_CONFIG): HubAccess {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES") {
      throw new ConfigError(`Can't read ${file} (permission denied). An admin can fix it by saving Settings → Cloud sandboxes in the T3 Manager dashboard again.`);
    }
    throw new ConfigError(NOT_CONFIGURED);
  }
  let v: { url?: unknown; token?: unknown; modules?: unknown };
  try {
    v = JSON.parse(text) as typeof v;
  } catch {
    throw new ConfigError(`${file} isn't valid JSON. An admin can fix it by saving Settings → Cloud sandboxes in the T3 Manager dashboard again.`);
  }
  const url = str(v.url);
  const token = str(v.token);
  if (!url || !token || !Array.isArray(v.modules) || !v.modules.includes("sandbox")) throw new ConfigError(NOT_CONFIGURED);
  return { url: url.replace(/\/+$/, ""), token };
}
