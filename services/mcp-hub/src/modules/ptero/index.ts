/** The Pterodactyl module: /mcp/ptero. */
import { defineModule } from "../types.js";
import { applyPteroScope, pteroConfigSchema, type PteroConfig } from "./config.js";
import type { ConsoleSession, WsFactory } from "./console.js";
import { PteroManager } from "./manager.js";
import { describeError, HttpPanelClient, PanelError, type PanelClient, type PanelServer } from "./panel.js";
import { registerPteroTools } from "./tools.js";

export const INSTRUCTIONS = `Tools for BloxBlast's Minecraft servers on the Pterodactyl panel. Rules:
- Use them only when the user's request is about these servers. Don't use the servers as general compute or storage.
- Databases are only for that server's own plugins: never create or use them for other projects, apps or tests.
- Don't upload, install or test plugins, or change configs, unless the user asked for it on that server.
- Deleting files or databases, killing, and stopping or restarting a server players may be on: ask the user first unless they asked for exactly that. confirm: true means they agreed.
- Diagnose with ptero_diagnose, then read logs and configs before changing anything. Edit with ptero_edit_file (exact replacements).
- The panel's rate limit is shared by everyone: don't poll in loops.
- Keep database passwords out of repositories, commits and chat beyond what the user needs.`;

/** Permissions that let a subuser change a server (a read-only server's key shouldn't have them). */
export const WRITE_PERMISSIONS = [
  "control.console",
  "control.start",
  "control.stop",
  "control.restart",
  "file.create",
  "file.update",
  "file.delete",
  "file.archive",
  "database.create",
  "database.update",
  "database.delete",
  "database.view_password",
  "startup.update",
  "startup.docker-image",
  "settings.reinstall",
  "backup.restore",
  "user.create",
  "user.update",
];

export const READ_NEEDS = ["websocket.connect", "file.read", "file.read-content", "database.read", "startup.read"];
export const FULL_NEEDS = [
  ...READ_NEEDS,
  "control.console",
  "control.start",
  "control.stop",
  "control.restart",
  "file.create",
  "file.update",
  "file.delete",
  "file.archive",
  "database.create",
  "database.delete",
  "database.view_password",
  "startup.update",
];

const has = (perms: string[], p: string) => perms.includes("*") || perms.includes(p);

export interface PteroModuleDeps {
  clientFor?: (cfg: PteroConfig) => PanelClient;
  wsFactory?: WsFactory;
  now?: () => number;
}

export interface PteroTestResult {
  ok: boolean;
  message: string;
  account?: { username: string; admin: boolean };
  serverCount?: number;
  nodes?: { node: string; reachable: boolean; detail: string }[];
  warnings: string[];
}

export function listedServer(s: PanelServer) {
  return {
    id: s.id,
    uuid: s.uuid,
    name: s.name,
    description: s.description,
    node: s.node,
    isOwner: s.isOwner,
    suspended: s.suspended,
  };
}

export function createPteroModule(deps: PteroModuleDeps = {}) {
  const sessions = new Set<ConsoleSession>();
  const clientFor = deps.clientFor ?? ((cfg: PteroConfig) => new HttpPanelClient(cfg.panelUrl, cfg.apiKey));

  async function test(cfg: PteroConfig): Promise<PteroTestResult> {
    const client = clientFor(cfg);
    const warnings: string[] = [];
    let account: Awaited<ReturnType<PanelClient["account"]>>;
    try {
      account = await client.account();
    } catch (e) {
      const msg =
        e instanceof PanelError && e.status === 401
          ? "The panel rejected this key. Use a Client API key (Account → API Credentials, starts with ptlc_)."
          : describeError(e, "admin");
      return { ok: false, message: msg, warnings };
    }
    if (account.admin) {
      warnings.push(
        `"${account.username}" is a panel administrator, so agents' actions run with admin rights on every server it can see. Prefer a dedicated user added as a subuser on just the servers agents need.`,
      );
    }
    const first = await client.listServers(1);
    const probeTargets = new Map<string, string>();
    for (const entry of cfg.servers) {
      try {
        const d = await client.server(entry.id);
        if (!probeTargets.has(d.node)) probeTargets.set(d.node, entry.id);
        if (entry.mode === "read-only") {
          const extra = WRITE_PERMISSIONS.filter((p) => has(d.permissions, p));
          if (extra.length) {
            warnings.push(
              `${entry.name} is read-only for agents, but the key's user can change it (${d.permissions.includes("*") ? "owner or admin" : extra.join(", ")}). The hub refuses writes, but limiting the subuser's permissions in the panel is safer.`,
            );
          }
        }
        const needs = entry.mode === "full" ? FULL_NEEDS : READ_NEEDS;
        const missing = needs.filter((p) => !has(d.permissions, p));
        if (missing.length) warnings.push(`On ${entry.name} the key's user lacks: ${missing.join(", ")}. Those tools will fail there.`);
      } catch (e) {
        warnings.push(`${entry.name} (${entry.id}): ${e instanceof PanelError && e.status === 404 ? "this key's user can't see it" : describeError(e, "admin").replace(/\.$/, "")}.`);
      }
    }
    if (!cfg.servers.length) for (const s of first.items.slice(0, 5)) if (!probeTargets.has(s.node)) probeTargets.set(s.node, s.id);
    const nodes: PteroTestResult["nodes"] = [];
    for (const [node, id] of probeTargets) {
      try {
        const ws = await client.websocket(id);
        const p = await client.wingsProbe(ws.socket);
        nodes.push({ node, ...p });
        if (!p.reachable) warnings.push(`The MCP hub can't reach node ${node} (${p.detail}). Console, uploads and big downloads on its servers will fail.`);
      } catch (e) {
        nodes.push({ node, reachable: false, detail: describeError(e, "admin") });
      }
    }
    return {
      ok: true,
      message: `Connected as ${account.username}; the key sees ${first.total || first.items.length} server(s).`,
      account: { username: account.username, admin: account.admin },
      serverCount: first.total || first.items.length,
      nodes,
      warnings,
    };
  }

  return defineModule<PteroConfig>({
    id: "ptero",
    title: "Pterodactyl",
    configSchema: pteroConfigSchema,
    instructions: INSTRUCTIONS,
    applyScope: applyPteroScope,
    registerTools(server, ctx) {
      const manager = new PteroManager(ctx.config, ctx.transfers, { clientFor, wsFactory: deps.wsFactory, now: deps.now, sessions });
      registerPteroTools(server, manager);
    },
    test,
    adminRoutes: {
      /** Every server the key can see (all=true: every server on the panel, for admin keys). */
      async servers(cfg, args) {
        const client = clientFor(cfg);
        const out: PanelServer[] = [];
        for (let page = 1; page <= 40; page++) {
          const p = await client.listServers(page, args.all === true);
          out.push(...p.items);
          if (page >= p.totalPages) break;
        }
        return { servers: out.map(listedServer) };
      },
    },
    describeError,
    async shutdown() {
      for (const s of [...sessions]) s.close();
    },
  });
}
