/** MCP tool definitions. Descriptions are written for the agent: short, with the rules that matter. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SIZE_NAMES, type Size, describeError, describeSize } from "./provider.js";
import type { ExecResult, Manager } from "./manager.js";

export const TOOL_NAMES = [
  "sandbox_create",
  "sandbox_list",
  "sandbox_upload_repo",
  "sandbox_exec",
  "sandbox_download",
  "sandbox_delete",
] as const;

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function fail(e: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: describeError(e) }] };
}

async function wrap(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(e);
  }
}

export function formatExec(r: ExecResult): string {
  const status = r.timedOut ? "TIMED OUT" : `exit code ${r.exitCode}`;
  const parts = [`${status} after ${r.durationSec}s (cwd ${r.cwd})`];
  parts.push(r.stdout ? `--- stdout ---\n${r.stdout.replace(/\n$/, "")}` : "--- stdout: (empty) ---");
  if (r.stderr) parts.push(`--- stderr ---\n${r.stderr.replace(/\n$/, "")}`);
  parts.push(`Full logs in the sandbox: ${r.stdoutLog}, ${r.stderrLog}`);
  return parts.join("\n");
}

const sandboxId = z.string().min(1).describe("Sandbox id from sandbox_create or sandbox_list");

export function registerTools(server: McpServer, manager: Manager): void {
  server.registerTool(
    "sandbox_create",
    {
      title: "Create a cloud sandbox",
      description:
        "Create a cloud Linux VM (Ubuntu, passwordless sudo, Docker installed, internet access) for builds and tests this environment can't run itself, e.g. Docker or heavy test suites. " +
        "Treat it as your own build machine: install the toolchain the repo needs directly on it (apt-get, rustup, uv, nvm, ...) and build and test natively. " +
        "Don't wrap ordinary builds in `docker run`; use Docker only when the task needs it (Dockerfiles, docker compose, tests that start containers, service databases). " +
        "Next: sandbox_upload_repo, then one sandbox_exec to install the toolchain and dependencies, then build and test. " +
        "Installed software persists for the sandbox's life; reuse one sandbox per task (number per environment is limited). " +
        "It stops after a few idle minutes and is then deleted automatically. Always sandbox_delete it when done.",
      inputSchema: {
        name: z.string().max(63).optional().describe("Optional name"),
        size: z
          .enum(SIZE_NAMES as [Size, ...Size[]])
          .optional()
          .describe(`Machine size (default set by the admin, usually "default"). ${SIZE_NAMES.map((s) => `${s}: ${describeSize(s)}`).join("; ")}. The admin may cap the largest size.`),
        fromSnapshot: z.string().max(200).optional().describe("Saved snapshot to start from, if the admin told you about one (default: the admin's default, else a clean machine)"),
        envVars: z.record(z.string(), z.string()).optional().describe("Environment variables for the sandbox"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (args) => wrap(() => manager.create(args)),
  );

  server.registerTool(
    "sandbox_list",
    {
      title: "List sandboxes",
      description: "List this environment's cloud sandboxes with state, size, age and whether this session created them.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => wrap(() => manager.list()),
  );

  server.registerTool(
    "sandbox_upload_repo",
    {
      title: "Upload a git repository",
      description:
        "Copy a committed git ref from this environment into the sandbox (as a git bundle with history, or files only). " +
        "Only COMMITTED work is uploaded: commit first. Uploading again to the same dest updates it to the new commit (build caches stay). " +
        "Works for private repos: nothing is cloned from a git server.",
      inputSchema: {
        sandboxId,
        repoPath: z.string().optional().describe("Local path inside the repository (default: current directory)"),
        ref: z.string().optional().describe("Branch, tag or HEAD to upload (default HEAD)"),
        dest: z.string().optional().describe("Directory in the sandbox (default ~/repo)"),
        history: z.boolean().optional().describe("true (default): git bundle with history. false: files only via git archive, no .git"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (args) => wrap(() => manager.uploadRepo(args)),
  );

  server.registerTool(
    "sandbox_exec",
    {
      title: "Run a shell command in a sandbox",
      description:
        "Run a shell command (bash) in the sandbox and wait for it. Default cwd is the uploaded repository. " +
        "Returns the exit code and the start and end of stdout/stderr; full logs stay in the sandbox. " +
        "Each call is a fresh non-interactive bash: cd, export and ~/.bashrc setup (nvm, cargo env) don't carry over, so chain steps with && or source a setup file you wrote. " +
        "Files and installed software do persist between calls. Run installs non-interactively (apt-get install -y). Raise timeoutSec for long builds and installs.",
      inputSchema: {
        sandboxId,
        command: z.string().min(1).describe('Shell command, e.g. "npm ci && npm test"'),
        cwd: z.string().optional().describe("Working directory (default: the uploaded repo, else home)"),
        env: z.record(z.string(), z.string()).optional().describe("Extra environment variables"),
        timeoutSec: z.number().int().min(1).optional().describe("Kill after this many seconds (default 600; capped by the admin's limit)"),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      const token = extra._meta?.progressToken;
      try {
        const r = await manager.exec(args, (elapsed, total) => {
          if (token === undefined) return;
          void extra
            .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: elapsed, total, message: `running for ${elapsed}s` } })
            .catch(() => undefined);
        });
        const res = ok(formatExec(r));
        if (r.timedOut) res.isError = true;
        return res;
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "sandbox_download",
    {
      title: "Download a file from a sandbox",
      description: "Copy one file from the sandbox into this environment, e.g. a test report or build artifact. Archive directories with tar first.",
      inputSchema: {
        sandboxId,
        remotePath: z.string().min(1).describe("File in the sandbox (relative paths are under its home, /home/user)"),
        localPath: z.string().min(1).describe("Destination here (relative to the current directory)"),
        overwrite: z.boolean().optional().describe("Replace an existing local file"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (args) => wrap(() => manager.download(args)),
  );

  server.registerTool(
    "sandbox_delete",
    {
      title: "Delete a sandbox",
      description: "Delete a sandbox and everything in it. Do this as soon as you're done with it.",
      inputSchema: { sandboxId },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => wrap(() => manager.remove(args.sandboxId)),
  );
}
