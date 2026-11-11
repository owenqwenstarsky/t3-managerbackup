/** The ptero MCP tools. Descriptions are written for the agent: short, with the rules that matter. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { wrap } from "../../tools-util.js";
import type { Progress, PteroManager } from "./manager.js";
import { describeError } from "./panel.js";

export const READ_TOOLS = [
  "ptero_list_servers",
  "ptero_server_status",
  "ptero_diagnose",
  "ptero_console_logs",
  "ptero_wait_for",
  "ptero_list_files",
  "ptero_read_file",
  "ptero_download_file",
  "ptero_list_databases",
  "ptero_get_startup",
  "ptero_activity",
] as const;

export const FULL_TOOLS = [
  "ptero_send_command",
  "ptero_power",
  "ptero_edit_file",
  "ptero_write_file",
  "ptero_upload_file",
  "ptero_pull_url",
  "ptero_mkdir",
  "ptero_rename",
  "ptero_copy",
  "ptero_compress",
  "ptero_decompress",
  "ptero_delete",
  "ptero_create_database",
  "ptero_delete_database",
  "ptero_set_startup_variable",
] as const;

export const TOOL_NAMES = [...READ_TOOLS, ...FULL_TOOLS] as const;

const server = z.string().min(1).max(200).describe("Server name, short id or uuid, from ptero_list_servers");
const path = (what = "Path from the server's root") => z.string().min(1).max(1024).describe(`${what}, e.g. /plugins/Essentials/config.yml`);
const confirm = z
  .boolean()
  .optional()
  .describe("Must be true: it states the user agreed to this (or asked for exactly this). Ask them first otherwise.");

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
const FULL_ONLY = " Needs full access to the server.";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

function progressFor(extra: Extra): Progress | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  let n = 0;
  return (message) => {
    void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message } }).catch(() => undefined);
  };
}

export function registerPteroTools(mcp: McpServer, m: PteroManager): void {
  const run = (fn: () => Promise<unknown>) => wrap(describeError, fn);

  // ------------------------------------------------------------ read --

  mcp.registerTool(
    "ptero_list_servers",
    {
      title: "List game servers",
      description:
        "List the Pterodactyl game servers you may use, with your access (read-only or full) and their current state. " +
        "Start here: other tools take the server's name or id.",
      inputSchema: { with_status: z.boolean().optional().describe("Include state and resources (default true)") },
      annotations: READ,
    },
    (a) => run(() => m.listServers(a.with_status ?? true)),
  );

  mcp.registerTool(
    "ptero_server_status",
    {
      title: "Server status",
      description: "State, uptime, CPU/memory/disk against limits, address, Docker image, startup command and your access level for one server.",
      inputSchema: { server },
      annotations: READ,
    },
    (a) => run(() => m.status(a.server)),
  );

  mcp.registerTool(
    "ptero_diagnose",
    {
      title: "Diagnose a server",
      description:
        "One-call triage: status and resource pressure, recent console output, crash reports, JVM crash logs, and errors/warnings from the end of logs/latest.log, with what to read next. " +
        "Use this first when something is wrong.",
      inputSchema: { server, console_lines: z.number().int().min(0).max(150).optional().describe("Console lines to include (default 50)") },
      annotations: READ,
    },
    (a) => run(() => m.diagnose(a.server, a.console_lines ?? 50)),
  );

  mcp.registerTool(
    "ptero_console_logs",
    {
      title: "Recent console output",
      description: "The server's recent console lines (the node keeps about 150). For older output or an offline server, read /logs/latest.log with ptero_read_file.",
      inputSchema: {
        server,
        lines: z.number().int().min(1).max(150).optional().describe("How many lines (default 100)"),
        filter: z.string().max(200).optional().describe("Only lines matching this regex (case-insensitive)"),
      },
      annotations: READ,
    },
    (a) => run(() => m.consoleLogs(a.server, a.lines ?? 100, a.filter)),
  );

  mcp.registerTool(
    "ptero_wait_for",
    {
      title: "Wait for a state or console line",
      description:
        "Wait until the server reaches a state and/or a console line matches a regex, e.g. after someone else restarts it. " +
        "ptero_power already waits for its own start/restart, so you rarely need this.",
      inputSchema: {
        server,
        state: z.enum(["running", "offline", "starting", "stopping"]).optional().describe("State to wait for"),
        console_regex: z.string().max(200).optional().describe('Regex a new console line must match, e.g. "Done \\\\("'),
        timeout_sec: z.number().int().min(1).max(300).optional().describe("Give up after this many seconds (default 60)"),
      },
      annotations: READ,
    },
    (a, extra) => run(() => m.waitFor(a.server, { state: a.state, consoleRegex: a.console_regex, timeoutSec: a.timeout_sec ?? 60 }, progressFor(extra))),
  );

  mcp.registerTool(
    "ptero_list_files",
    {
      title: "List files",
      description: "List a folder on the server (folders first; size and age). Up to 500 entries.",
      inputSchema: {
        server,
        path: z.string().max(1024).optional().describe('Folder (default "/")'),
        pattern: z.string().max(200).optional().describe('Glob on names, e.g. "*.jar"'),
      },
      annotations: READ,
    },
    (a) => run(() => m.listFiles(a.server, a.path ?? "/", a.pattern)),
  );

  mcp.registerTool(
    "ptero_read_file",
    {
      title: "Read a file",
      description:
        "Read a text file with line numbers (like cat -n). Defaults to the first 2000 lines; use offset/limit to page, tail for the end of logs, grep to search. " +
        "Big files and .gz logs work too. Binary files are refused (use ptero_download_file). Output is capped at 100 KB.",
      inputSchema: {
        server,
        path: path(),
        offset: z.number().int().min(1).optional().describe("First line to show (1-based)"),
        limit: z.number().int().min(1).max(10000).optional().describe("Lines to show (default 2000; with grep: matches, default 200)"),
        tail: z.number().int().min(1).max(10000).optional().describe("Show the last N lines (grep then searches only these)"),
        grep: z.string().max(200).optional().describe("Only lines matching this regex (case-insensitive)"),
        context: z.number().int().min(0).max(10).optional().describe("Lines of context around grep matches"),
      },
      annotations: READ,
    },
    (a) => run(() => m.readFile(a.server, a.path, a)),
  );

  mcp.registerTool(
    "ptero_download_file",
    {
      title: "Download a file into your environment",
      description:
        "Get a one-time link and curl command that saves a server file into your environment (binary files, jars, big logs, world-independent analysis). Run the command right away.",
      inputSchema: {
        server,
        path: path(),
        local_path: z.string().max(1024).optional().describe("Where to save it locally (default ./<file name>)"),
      },
      annotations: READ,
    },
    (a) => run(() => m.downloadFile(a.server, a.path, a.local_path)),
  );

  mcp.registerTool(
    "ptero_list_databases",
    {
      title: "List MySQL databases",
      description:
        "The server's MySQL databases. With show_credentials (full access only) you also get the password and mysql:// and jdbc:mysql:// URLs, " +
        "to configure this server's plugins or to connect and inspect the data. Never use them for anything other than this server.",
      inputSchema: { server, show_credentials: z.boolean().optional().describe("Include password and connection URLs (full access only)") },
      annotations: READ,
    },
    (a) => run(() => m.listDatabases(a.server, a.show_credentials ?? false)),
  );

  mcp.registerTool(
    "ptero_get_startup",
    {
      title: "Startup settings",
      description: "The startup command, Docker image options and startup variables (e.g. server jar, version) with which ones are editable.",
      inputSchema: { server },
      annotations: READ,
    },
    (a) => run(() => m.getStartup(a.server)),
  );

  mcp.registerTool(
    "ptero_activity",
    {
      title: "Panel activity log",
      description: "Who did what on the server recently (restarts, file edits, console commands), from the panel's activity log.",
      inputSchema: { server, limit: z.number().int().min(1).max(100).optional().describe("Entries (default 25)") },
      annotations: READ,
    },
    (a) => run(() => m.activity(a.server, a.limit ?? 25)),
  );

  // ------------------------------------------------------- full access --

  mcp.registerTool(
    "ptero_send_command",
    {
      title: "Run a console command",
      description:
        "Run one console command (as the server console, with operator rights) and return the output that follows. " +
        "Don't use it to stop or restart (use ptero_power), or to op players, change the whitelist or ban unless the user asked." +
        FULL_ONLY,
      inputSchema: {
        server,
        command: z.string().min(1).max(1000).describe('Command without a leading slash, e.g. "plugins" or "lp user Steve info"'),
        wait_seconds: z.number().int().min(1).max(60).optional().describe("How long to collect output (default 3)"),
        until_regex: z.string().max(200).optional().describe("Stop collecting once a line matches this regex"),
      },
      annotations: DESTRUCTIVE,
    },
    (a, extra) => run(() => m.sendCommand(a.server, a.command, a.wait_seconds ?? 3, a.until_regex, progressFor(extra))),
  );

  mcp.registerTool(
    "ptero_power",
    {
      title: "Start, stop, restart or kill",
      description:
        "Change the server's power state. With wait (default on), returns once it's running (and the ready line printed) or offline, with the last console lines. " +
        "A start while the server is still stopping waits for it to go offline first. \"already running/offline … no start was sent\" means nothing happened: check ptero_server_status. " +
        "Players on the server are disconnected: ask the user before stopping or restarting a server people may be playing on, unless they asked. " +
        "kill skips saving and needs confirm: true." +
        FULL_ONLY,
      inputSchema: {
        server,
        signal: z.enum(["start", "stop", "restart", "kill"]).describe("Power action"),
        wait: z.boolean().optional().describe("Wait for the result (default true)"),
        until_regex: z.string().max(200).optional().describe("Console line meaning 'started' (default: the server's configured ready line, else state only)"),
        timeout_sec: z.number().int().min(5).max(300).optional().describe("How long to wait (default 120)"),
        confirm,
      },
      annotations: DESTRUCTIVE,
    },
    (a, extra) =>
      run(() =>
        m.power(a.server, { signal: a.signal, confirm: a.confirm, wait: a.wait ?? true, untilRegex: a.until_regex, timeoutSec: a.timeout_sec ?? 120 }, progressFor(extra)),
      ),
  );

  mcp.registerTool(
    "ptero_edit_file",
    {
      title: "Edit a file",
      description:
        "Replace an exact string in a server text file, like your Edit tool: old_string must match exactly (indentation included) and be unique unless replace_all. " +
        "Read the file first. You only send the change, not the whole file. Plugins pick changes up after a reload or restart." +
        FULL_ONLY,
      inputSchema: {
        server,
        path: path(),
        old_string: z.string().min(1).describe("Exact text to replace"),
        new_string: z.string().describe("Replacement text"),
        replace_all: z.boolean().optional().describe("Replace every occurrence (default false)"),
      },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => m.editFile(a.server, a.path, a.old_string, a.new_string, a.replace_all ?? false)),
  );

  mcp.registerTool(
    "ptero_write_file",
    {
      title: "Write a new file",
      description:
        "Create a text file (up to 1 MB), creating missing folders. Refuses to replace an existing file unless overwrite; to change part of a file use ptero_edit_file." +
        FULL_ONLY,
      inputSchema: {
        server,
        path: path(),
        content: z.string().describe("The whole file content"),
        overwrite: z.boolean().optional().describe("Replace the file if it exists (default false)"),
      },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => m.writeFile(a.server, a.path, a.content, a.overwrite ?? false)),
  );

  mcp.registerTool(
    "ptero_upload_file",
    {
      title: "Upload a file from your environment",
      description:
        "Get a one-time link and curl command that uploads a file from your environment to the server (e.g. a plugin jar you downloaded), up to 100 MB. Run the command right away; it prints the result. " +
        "Only upload plugins or files when the user asked for them on this server." +
        FULL_ONLY,
      inputSchema: {
        server,
        local_path: z.string().min(1).max(1024).describe("File in your environment, e.g. ./build/libs/MyPlugin.jar"),
        directory: z.string().max(1024).optional().describe('Destination folder on the server (default "/")'),
        name: z.string().max(255).optional().describe("File name on the server (default: the local file's name)"),
        overwrite: z.boolean().optional().describe("Replace an existing file (default false)"),
      },
      annotations: WRITE,
    },
    (a) => run(() => m.uploadFile(a.server, a.local_path, a.directory ?? "/", a.name, a.overwrite ?? false)),
  );

  mcp.registerTool(
    "ptero_pull_url",
    {
      title: "Download a URL onto the server",
      description:
        "Have the node download an http(s) URL straight into a server folder, e.g. a plugin release from GitHub, Modrinth or Hangar. " +
        "Only fetch what the user asked for, from the project's official source." +
        FULL_ONLY,
      inputSchema: {
        server,
        url: z.string().url().max(2048).describe("http(s) URL"),
        directory: z.string().max(1024).optional().describe('Destination folder (default "/plugins")'),
        filename: z.string().max(255).optional().describe("File name to save as (default: from the server's response)"),
      },
      annotations: WRITE,
    },
    (a) => run(() => m.pullUrl(a.server, a.url, a.directory ?? "/plugins", a.filename)),
  );

  mcp.registerTool(
    "ptero_mkdir",
    {
      title: "Create a folder",
      description: "Create a folder (and missing parents)." + FULL_ONLY,
      inputSchema: { server, path: path("Folder path") },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (a) => run(() => m.mkdir(a.server, a.path)),
  );

  mcp.registerTool(
    "ptero_rename",
    {
      title: "Move or rename",
      description: "Move or rename files and folders (full paths). World data and the server root can't be moved." + FULL_ONLY,
      inputSchema: {
        server,
        moves: z
          .array(z.object({ from: path("Current path"), to: path("New path") }))
          .min(1)
          .max(50)
          .describe("Moves to make"),
      },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => m.rename(a.server, a.moves)),
  );

  mcp.registerTool(
    "ptero_copy",
    {
      title: "Copy a file",
      description: 'Duplicate a file next to itself (the panel names it "<name> copy.<ext>"). Handy as a backup before a big edit.' + FULL_ONLY,
      inputSchema: { server, path: path() },
      annotations: WRITE,
    },
    (a) => run(() => m.copy(a.server, a.path)),
  );

  mcp.registerTool(
    "ptero_compress",
    {
      title: "Compress into an archive",
      description: "Create a .tar.gz archive of files/folders that share a folder; the archive is created in that folder." + FULL_ONLY,
      inputSchema: { server, paths: z.array(path("File or folder")).min(1).max(50).describe("What to include") },
      annotations: WRITE,
    },
    (a) => run(() => m.compress(a.server, a.paths)),
  );

  mcp.registerTool(
    "ptero_decompress",
    {
      title: "Extract an archive",
      description: "Extract an archive (zip, tar.gz, …) into its own folder, overwriting files with the same names." + FULL_ONLY,
      inputSchema: { server, path: path("Archive path") },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => m.decompress(a.server, a.path)),
  );

  mcp.registerTool(
    "ptero_delete",
    {
      title: "Delete files or folders",
      description:
        "Permanently delete files or folders (up to 50). Ask the user first, naming what you'll delete, unless they asked for exactly this; then pass confirm: true. " +
        "World data and the server root are refused." +
        FULL_ONLY,
      inputSchema: { server, paths: z.array(path("File or folder")).min(1).max(50).describe("What to delete"), confirm },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => m.delete(a.server, a.paths, a.confirm)),
  );

  mcp.registerTool(
    "ptero_create_database",
    {
      title: "Create a MySQL database",
      description:
        "Create a MySQL database for one of this server's plugins and get its credentials and URLs to put in the plugin's config. " +
        "Only for this server's own plugins: never for other projects, apps or testing. The panel limits how many a server may have." +
        FULL_ONLY,
      inputSchema: {
        server,
        name: z.string().min(1).max(48).describe('Name, e.g. "luckperms" (the panel adds a s<id>_ prefix)'),
        remote: z.string().max(255).optional().describe('Hosts allowed to connect (default "%" = anywhere)'),
      },
      annotations: WRITE,
    },
    (a) => run(() => m.createDatabase(a.server, a.name, a.remote ?? "%")),
  );

  mcp.registerTool(
    "ptero_delete_database",
    {
      title: "Delete a MySQL database",
      description: "Permanently delete one of the server's databases and all its data. Ask the user first unless they asked for exactly this; then pass confirm: true." + FULL_ONLY,
      inputSchema: { server, database: z.string().min(1).max(100).describe("Database id or name"), confirm },
      annotations: DESTRUCTIVE,
    },
    (a) => run(() => m.deleteDatabase(a.server, a.database, a.confirm)),
  );

  mcp.registerTool(
    "ptero_set_startup_variable",
    {
      title: "Set a startup variable",
      description: "Change an editable startup variable (e.g. the server jar or Minecraft version; see ptero_get_startup). Applies on the next restart." + FULL_ONLY,
      inputSchema: {
        server,
        key: z.string().min(1).max(191).describe("Variable key, e.g. SERVER_JARFILE"),
        value: z.string().max(4096).describe("New value"),
      },
      annotations: { ...DESTRUCTIVE, idempotentHint: true },
    },
    (a) => run(() => m.setStartupVariable(a.server, a.key, a.value)),
  );
}
