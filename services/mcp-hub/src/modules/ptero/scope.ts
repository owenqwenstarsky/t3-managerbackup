/**
 * The admin's allowlist. Servers that aren't listed don't exist as far as the
 * agent is concerned; read-only servers refuse anything that changes them.
 * Only the config's id ever goes into a panel URL, never the agent's string.
 */
import { ToolError } from "../../errors.js";
import type { PteroConfig, ServerEntry } from "./config.js";

export type Need = "read" | "full";

export function describeServers(cfg: PteroConfig): string {
  if (!cfg.servers.length) return "none (an admin adds servers in the T3 Manager dashboard, Settings → Pterodactyl)";
  return cfg.servers.map((s) => `${s.name} (${s.id}, ${s.mode})`).join(", ");
}

export function resolve(cfg: PteroConfig, ref: string, need: Need): ServerEntry {
  const r = ref.trim();
  const lower = r.toLowerCase();
  const found =
    cfg.servers.find((s) => s.id === lower) ??
    cfg.servers.find((s) => s.uuid !== undefined && s.uuid.toLowerCase() === lower) ??
    cfg.servers.find((s) => s.uuid !== undefined && lower.length >= 8 && s.uuid.toLowerCase().startsWith(lower)) ??
    cfg.servers.find((s) => s.name.toLowerCase() === lower);
  if (!found) throw new ToolError(`No server "${r}" is available to you. Available: ${describeServers(cfg)}.`);
  if (need === "full" && found.mode !== "full") {
    throw new ToolError(
      `${found.name} is read-only for agents: you can inspect it but not change it. ` +
        "Tell the user what you'd change so they can do it in the panel, or an admin can give agents full access to it in the T3 Manager dashboard (Settings → Pterodactyl).",
    );
  }
  return found;
}
