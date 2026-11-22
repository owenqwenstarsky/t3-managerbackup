/**
 * t3m MCP hub: one internal service on the control and environment networks that hosts
 * every T3 Manager MCP endpoint. Environments reach the agent port with their
 * own token; the dashboard manages it on the admin port. Credentials (like the
 * Pterodactyl key) live only here, never in environments.
 *
 * Env: MCP_HUB_MANAGEMENT_PASSWORD (required for the admin API), DATA_DIR
 * (/data), AGENT_PORT (8318), ADMIN_PORT (8319), HOST (0.0.0.0),
 * MCP_HUB_PUBLIC_URL (http://mcp-hub:8318, until the dashboard pushes one),
 * GATEWAY_{PROXY,DASHBOARD}_{PORT,UPSTREAM}, GATEWAY_WAIT_SECONDS (60) (see gateway/index.ts).
 */
import { createServer, type Server } from "node:http";
import { startGateways } from "./gateway/index.js";
import { createHub } from "./app.js";
import { builtinModules } from "./modules/index.js";
import { VERSION } from "./version.js";

const env = (name: string, fallback = "") => process.env[name]?.trim() || fallback;
const log = (msg: string) => process.stderr.write(`[mcp-hub] ${msg}\n`);

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
}

async function main(): Promise<void> {
  const managementKey = env("MCP_HUB_MANAGEMENT_PASSWORD");
  const host = env("HOST", "0.0.0.0");
  const agentPort = Number(env("AGENT_PORT", "8318"));
  const adminPort = Number(env("ADMIN_PORT", "8319"));
  if (!managementKey) log("MCP_HUB_MANAGEMENT_PASSWORD isn't set: the dashboard can't manage the hub until it is.");

  const dataDir = env("DATA_DIR", "/data");
  const hub = createHub({
    dataDir,
    managementKey,
    publicUrl: env("MCP_HUB_PUBLIC_URL", `http://mcp-hub:${agentPort}`),
    modules: builtinModules({ dataDir }),
    log,
  });
  const agent = createServer((req, res) => void hub.agent(req, res));
  const admin = createServer((req, res) => void hub.admin(req, res));
  // Tool calls can wait for minutes (power with wait, uploads).
  agent.requestTimeout = 0;
  agent.headersTimeout = 60_000;
  await listen(agent, agentPort, host);
  await listen(admin, adminPort, host);
  const gateways = await startGateways(process.env, host, log);
  log(`v${VERSION} listening: agents on ${host}:${agentPort}, admin on ${host}:${adminPort}; ${hub.store.get().envs.length} environment(s) known`);

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: shutting down`);
    const force = setTimeout(() => process.exit(0), 10_000);
    force.unref();
    const hubClosed = hub.close(); // Marks readiness false synchronously.
    const servers = [agent, admin, ...gateways];
    const closed = servers.map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    }));
    await hubClosed;
    for (const gateway of gateways) gateway.closeAllConnections();
    await Promise.all(closed);
    process.exit(0);
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void stop(sig));
}

main().catch((e) => {
  log(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
