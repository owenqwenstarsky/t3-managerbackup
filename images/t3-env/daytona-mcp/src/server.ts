/**
 * t3m Daytona MCP server (stdio). Claude Code and Codex start one per agent
 * session. When the session ends (stdin closes or a signal arrives), every
 * sandbox this process created is deleted.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Manager } from "./manager.js";
import { installShutdown } from "./shutdown.js";
import { registerTools } from "./tools.js";

export const VERSION = "0.1.0";

async function main(): Promise<void> {
  const manager = new Manager();
  const server = new McpServer({ name: "t3m-daytona", version: VERSION });
  registerTools(server, manager);
  const transport = new StdioServerTransport();
  const shutdown = installShutdown({ stdin: process.stdin, proc: process, manager, closeServer: () => server.close() });
  await server.connect(transport);
  // After connect: the protocol layer installs its own transport handlers.
  server.server.onclose = () => void shutdown("connection closed");
}

main().catch((e) => {
  process.stderr.write(`[t3m-daytona] fatal: ${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(1);
});
