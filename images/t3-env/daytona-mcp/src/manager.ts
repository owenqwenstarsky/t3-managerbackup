/**
 * What the tools do, independent of MCP. One Manager per server process
 * (= one agent session); it labels everything it creates with its session id
 * so it can delete it all when the session ends.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { type DaytonaConfig, loadConfig } from "./config.js";
import { type SandboxClient, type SandboxInfo, SdkClient, ToolError, isLive } from "./daytona.js";
import { packRepo } from "./git.js";
import { ENV_NAME, STREAM_LIMIT, formatAge, formatBytes, shq, truncateMiddle } from "./output.js";

export const LABEL_MANAGED = "t3m-managed";
export const LABEL_ENV = "t3m-env";
export const LABEL_SESSION = "t3m-session";
export const LOG_DIR = "/tmp/t3m-logs";
export const DEFAULT_EXEC_TIMEOUT_SEC = 600;
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

export interface ManagerOptions {
  loadConfig?: () => DaytonaConfig;
  clientFor?: (cfg: DaytonaConfig) => SandboxClient;
  sessionId?: string;
  /** Poll interval while a command runs (also keeps the sandbox from auto-stopping). */
  pollMs?: number;
  cwd?: () => string;
  now?: () => number;
}

export interface CreateInput {
  name?: string;
  snapshot?: string;
  image?: string;
  cpu?: number;
  memory?: number;
  disk?: number;
  envVars?: Record<string, string>;
}

export interface UploadInput {
  sandboxId: string;
  repoPath?: string;
  ref?: string;
  dest?: string;
  history?: boolean;
}

export interface ExecInput {
  sandboxId: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutSec?: number;
}

export interface ExecResult {
  exitCode: number | null;
  timedOut: boolean;
  durationSec: number;
  stdout: string;
  stderr: string;
  stdoutLog: string;
  stderrLog: string;
  cwd: string;
}

export interface DownloadInput {
  sandboxId: string;
  remotePath: string;
  localPath: string;
  overwrite?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function defaultClientFactory(): (cfg: DaytonaConfig) => SandboxClient {
  let key = "";
  let client: SandboxClient | undefined;
  return (cfg) => {
    const k = `${cfg.apiKey}\n${cfg.apiUrl ?? ""}\n${cfg.target ?? ""}`;
    if (!client || k !== key) {
      client = new SdkClient(cfg);
      key = k;
    }
    return client;
  };
}

export class Manager {
  readonly sessionId: string;
  private readonly loadCfg: () => DaytonaConfig;
  private readonly clientFor: (cfg: DaytonaConfig) => SandboxClient;
  private readonly pollMs: number;
  private readonly cwd: () => string;
  private readonly now: () => number;
  /** Sandboxes created by this session, with the client that created them. */
  private readonly created = new Map<string, SandboxClient>();
  /** Where sandbox_upload_repo put the code, per sandbox: the default cwd for exec. */
  private readonly repoDirs = new Map<string, string>();
  private lastClient: SandboxClient | undefined;
  private lastEnv: string | undefined;

  constructor(opts: ManagerOptions = {}) {
    this.sessionId = opts.sessionId ?? randomUUID();
    this.loadCfg = opts.loadConfig ?? (() => loadConfig());
    this.clientFor = opts.clientFor ?? defaultClientFactory();
    this.pollMs = opts.pollMs ?? 5000;
    this.cwd = opts.cwd ?? (() => process.cwd());
    this.now = opts.now ?? Date.now;
  }

  private ctx(): { cfg: DaytonaConfig; client: SandboxClient } {
    const cfg = this.loadCfg();
    const client = this.clientFor(cfg);
    this.lastClient = client;
    this.lastEnv = cfg.envName;
    return { cfg, client };
  }

  private envLabels(cfg: DaytonaConfig) {
    return { [LABEL_MANAGED]: "1", [LABEL_ENV]: cfg.envName };
  }

  /** Fetches a sandbox and refuses one that isn't this environment's. */
  private async owned(client: SandboxClient, cfg: DaytonaConfig, id: string): Promise<SandboxInfo> {
    if (!id?.trim()) throw new ToolError("sandboxId is required. sandbox_list shows this environment's sandboxes.");
    const s = await client.get(id.trim());
    if (s.labels[LABEL_MANAGED] !== "1" || s.labels[LABEL_ENV] !== cfg.envName) {
      throw new ToolError(`Sandbox ${id} doesn't belong to this environment, so these tools won't touch it.`);
    }
    return s;
  }

  private async running(client: SandboxClient, cfg: DaytonaConfig, id: string): Promise<SandboxInfo> {
    const s = await this.owned(client, cfg, id);
    if (s.state !== "started") {
      throw new ToolError(
        `Sandbox ${s.id} is ${s.state}, not started. Sandboxes stop after ${cfg.autoStopMinutes} idle minutes and are then deleted; create a new one.`,
      );
    }
    return s;
  }

  async create(input: CreateInput) {
    const { cfg, client } = this.ctx();
    const live = (await client.list(this.envLabels(cfg))).filter(isLive);
    if (live.length >= cfg.maxSandboxes) {
      throw new ToolError(
        `This environment already has ${live.length} sandbox(es), the limit is ${cfg.maxSandboxes}: ${live.map((s) => `${s.id} (${s.state})`).join(", ")}. Delete one you no longer need with sandbox_delete.`,
      );
    }
    const wantsResources = input.cpu !== undefined || input.memory !== undefined || input.disk !== undefined;
    if (wantsResources && !input.image) {
      throw new ToolError("cpu, memory and disk can only be set together with image (for example image: \"node:22\"). Snapshots have fixed sizes.");
    }
    for (const k of Object.keys(input.envVars ?? {})) {
      if (!ENV_NAME.test(k)) throw new ToolError(`Invalid environment variable name: ${k}`);
    }
    const s = await client.create({
      name: input.name,
      image: input.image,
      snapshot: input.image ? undefined : input.snapshot || cfg.defaultSnapshot,
      resources: wantsResources ? { cpu: input.cpu, memory: input.memory, disk: input.disk } : undefined,
      envVars: input.envVars,
      labels: { ...this.envLabels(cfg), [LABEL_SESSION]: this.sessionId },
      autoStopInterval: cfg.autoStopMinutes,
      // Deleted as soon as it stops: an idle or orphaned sandbox removes itself.
      autoDeleteInterval: 0,
    });
    this.created.set(s.id, client);
    return {
      sandboxId: s.id,
      name: s.name,
      state: s.state,
      resources: `${s.cpu} vCPU, ${s.memory} GiB RAM, ${s.disk} GiB disk`,
      note: `Stops after ${cfg.autoStopMinutes} idle minutes and is then deleted. Delete it with sandbox_delete as soon as you're done. Sandboxes in use by this environment: ${live.length + 1}/${cfg.maxSandboxes}.`,
    };
  }

  async list() {
    const { cfg, client } = this.ctx();
    const all = (await client.list(this.envLabels(cfg))).filter(isLive);
    const now = this.now();
    return {
      limit: cfg.maxSandboxes,
      sandboxes: all.map((s) => ({
        sandboxId: s.id,
        name: s.name,
        state: s.state,
        age: s.createdAt ? formatAge(now - Date.parse(s.createdAt)) : undefined,
        resources: `${s.cpu} vCPU, ${s.memory} GiB RAM, ${s.disk} GiB disk`,
        createdByThisSession: s.labels[LABEL_SESSION] === this.sessionId,
        repoDir: this.repoDirs.get(s.id),
      })),
    };
  }

  private async resolvePath(client: SandboxClient, id: string, p: string): Promise<string> {
    if (p === "~" || p.startsWith("~/")) return path.posix.join(await client.homeDir(id), p.slice(1));
    if (p.startsWith("/")) return path.posix.normalize(p);
    return path.posix.join(await client.homeDir(id), p);
  }

  async uploadRepo(input: UploadInput) {
    const { cfg, client } = this.ctx();
    const s = await this.running(client, cfg, input.sandboxId);
    const localDir = path.resolve(this.cwd(), input.repoPath ?? ".");
    const history = input.history ?? true;
    const packed = await packRepo(localDir, input.ref?.trim() || "HEAD", history);
    try {
      const dest = await this.resolvePath(client, s.id, input.dest?.trim() || "~/repo");
      const remoteFile = `/tmp/t3m-upload-${randomUUID()}.${packed.kind === "bundle" ? "bundle" : "tar"}`;
      await client.upload(s.id, packed.file, remoteFile);
      const script =
        packed.kind === "bundle"
          ? [
              "set -e",
              `command -v git >/dev/null 2>&1 || { echo 'git is not installed in this sandbox: upload again with history: false, or use an image that has git' >&2; rm -f ${shq(remoteFile)}; exit 3; }`,
              `mkdir -p ${shq(dest)} && cd ${shq(dest)}`,
              "[ -d .git ] || git init -q",
              `git fetch -q --force --no-tags ${shq(remoteFile)} ${shq(`+${packed.bundleRef}:refs/t3m/upload`)}`,
              `git -c advice.detachedHead=false checkout -q -f -B ${shq(packed.branch)} refs/t3m/upload`,
              "git reset -q --hard refs/t3m/upload",
              `rm -f ${shq(remoteFile)}`,
              "git rev-parse HEAD",
            ].join("\n")
          : ["set -e", `mkdir -p ${shq(dest)}`, `tar -xf ${shq(remoteFile)} -C ${shq(dest)}`, `rm -f ${shq(remoteFile)}`].join("\n");
      const r = await client.run(s.id, `sh -c ${shq(script)} 2>&1`, 600);
      if (r.exitCode !== 0) throw new ToolError(`Unpacking the repository in the sandbox failed (exit ${r.exitCode}):\n${truncateMiddle(r.output, 4096)}`);
      if (packed.kind === "bundle") {
        const got = r.output.trim().split("\n").pop()?.trim();
        if (got !== packed.sha) throw new ToolError(`The sandbox checked out ${got ?? "nothing"}, expected ${packed.sha}.`);
      }
      this.repoDirs.set(s.id, dest);
      return {
        sandboxId: s.id,
        dest,
        commit: packed.sha,
        subject: packed.subject,
        branch: packed.kind === "bundle" ? packed.branch : undefined,
        method: packed.kind === "bundle" ? "git bundle (full history)" : "git archive (files only, no .git)",
        size: formatBytes(packed.bytes),
        warning: [
          packed.dirty,
          packed.kind === "archive" ? "Files deleted since an earlier upload to the same dest are not removed." : undefined,
        ]
          .filter(Boolean)
          .join(" ") || undefined,
        next: `sandbox_exec runs in ${dest} by default.`,
      };
    } finally {
      await packed.cleanup();
    }
  }

  async exec(input: ExecInput, onProgress?: (elapsedSec: number, totalSec: number) => void): Promise<ExecResult> {
    const { cfg, client } = this.ctx();
    if (!input.command?.trim()) throw new ToolError("command is required.");
    const s = await this.running(client, cfg, input.sandboxId);
    for (const k of Object.keys(input.env ?? {})) {
      if (!ENV_NAME.test(k)) throw new ToolError(`Invalid environment variable name: ${k}`);
    }
    const timeoutSec = Math.min(Math.max(1, Math.round(input.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC)), cfg.maxCommandTimeoutSec);
    const cwd = input.cwd?.trim() ? await this.resolvePath(client, s.id, input.cwd.trim()) : (this.repoDirs.get(s.id) ?? (await client.homeDir(s.id)));
    const tag = randomUUID().slice(0, 12);
    const marker = `t3m-cmd-${tag}`;
    const out = `${LOG_DIR}/${tag}.out`;
    const err = `${LOG_DIR}/${tag}.err`;
    const envArgs = Object.entries(input.env ?? {}).map(([k, v]) => shq(`${k}=${v}`)).join(" ");
    // Runs in its own process group (setsid) under a marker name, so a
    // timeout can kill the whole tree. Output goes to log files in the sandbox.
    const wrapper = [
      `mkdir -p ${LOG_DIR}`,
      `cd ${shq(cwd)} || { echo "t3m: no such directory: ${cwd.replace(/["\\$`]/g, "")}" >${shq(err)}; exit 97; }`,
      `if command -v setsid >/dev/null 2>&1; then S="setsid -w"; else S=""; fi`,
      `if command -v bash >/dev/null 2>&1; then SH=bash; else SH=sh; fi`,
      `$S env ${envArgs} "$SH" -c ${shq(input.command)} ${marker} </dev/null >${shq(out)} 2>${shq(err)}`,
    ].join("\n");
    const sessionId = `t3m-${tag}`;
    const started = this.now();
    const cmdId = await client.startCommand(s.id, sessionId, `sh -c ${shq(wrapper)}`);
    let exitCode: number | undefined;
    let timedOut = false;
    try {
      for (;;) {
        exitCode = await client.commandExitCode(s.id, sessionId, cmdId);
        if (exitCode !== undefined) break;
        const elapsed = (this.now() - started) / 1000;
        if (elapsed >= timeoutSec) {
          timedOut = true;
          await this.kill(client, s.id, marker);
          break;
        }
        onProgress?.(Math.round(elapsed), timeoutSec);
        await sleep(Math.min(this.pollMs, Math.max(50, (timeoutSec - elapsed) * 1000)));
      }
    } finally {
      await client.endSession(s.id, sessionId).catch(() => undefined);
    }
    const [stdout, stderr] = await Promise.all([this.readLog(client, s.id, out), this.readLog(client, s.id, err)]);
    return {
      exitCode: timedOut ? null : (exitCode ?? null),
      timedOut,
      durationSec: Math.round((this.now() - started) / 1000),
      stdout,
      stderr: timedOut ? `${stderr}${stderr ? "\n" : ""}t3m: killed after ${timeoutSec}s (timeoutSec). Raise timeoutSec (max ${cfg.maxCommandTimeoutSec}) or run less at once.` : stderr,
      stdoutLog: out,
      stderrLog: err,
      cwd,
    };
  }

  private async kill(client: SandboxClient, id: string, marker: string): Promise<void> {
    // Each match is a process-group leader (setsid), so pkill -g takes its children
    // too (dash's kill builtin can't signal a group). The [x] trick keeps pgrep
    // from matching this script's own command line.
    const pat = shq(`${marker.slice(0, -1)}[${marker.slice(-1)}]`);
    const script = `for sig in TERM KILL; do for p in $(pgrep -f ${pat} 2>/dev/null); do pkill -$sig -g $p 2>/dev/null; kill -$sig $p 2>/dev/null; done; [ $sig = TERM ] && sleep 3; done; true`;
    await client.run(id, `sh -c ${shq(script)}`, 30).catch(() => undefined);
  }

  /** Start and end of a log file, read inside the sandbox so huge logs aren't transferred. */
  private async readLog(client: SandboxClient, id: string, file: string): Promise<string> {
    const head = Math.floor(STREAM_LIMIT / 4);
    const tail = STREAM_LIMIT - head;
    const script = `f=${shq(file)}; [ -f "$f" ] || exit 0; n=$(wc -c <"$f"); if [ "$n" -le ${STREAM_LIMIT} ]; then cat "$f"; else head -c ${head} "$f"; printf '\\n… [%s bytes omitted; full output in %s] …\\n' $((n - ${head + tail})) "$f"; tail -c ${tail} "$f"; fi`;
    try {
      const r = await client.run(id, `sh -c ${shq(script)}`, 60);
      return truncateMiddle(r.output, STREAM_LIMIT + 512);
    } catch {
      return `(couldn't read ${file})`;
    }
  }

  async download(input: DownloadInput) {
    const { cfg, client } = this.ctx();
    const s = await this.running(client, cfg, input.sandboxId);
    const remote = await this.resolvePath(client, s.id, input.remotePath.trim());
    const local = path.resolve(this.cwd(), input.localPath);
    if (existsSync(local) && !input.overwrite) throw new ToolError(`${local} already exists. Pass overwrite: true to replace it.`);
    const size = await client.fileSize(s.id, remote);
    if (size > MAX_DOWNLOAD_BYTES) {
      throw new ToolError(`${remote} is ${formatBytes(size)}; downloads are limited to ${formatBytes(MAX_DOWNLOAD_BYTES)}. Compress or split it in the sandbox first.`);
    }
    await mkdir(path.dirname(local), { recursive: true });
    await client.download(s.id, remote, local);
    return { sandboxId: s.id, remotePath: remote, localPath: local, size: formatBytes(size) };
  }

  async remove(sandboxId: string) {
    const { cfg, client } = this.ctx();
    const s = await this.owned(client, cfg, sandboxId);
    await client.remove(s.id);
    this.created.delete(s.id);
    this.repoDirs.delete(s.id);
    return { sandboxId: s.id, deleted: true };
  }

  /**
   * Deletes everything this session created. Called when the agent session
   * ends; never throws. Returns the ids it deleted.
   */
  async cleanup(timeoutMs = 20_000): Promise<string[]> {
    const ids = new Map<string, SandboxClient>(this.created);
    let client = this.lastClient;
    let env = this.lastEnv;
    try {
      const c = this.ctx();
      client = c.client;
      env = c.cfg.envName;
    } catch {
      // Disabled since: still clean up with the last client we used.
    }
    if (client && env) {
      try {
        const mine = await client.list({ [LABEL_MANAGED]: "1", [LABEL_ENV]: env, [LABEL_SESSION]: this.sessionId });
        for (const s of mine.filter(isLive)) if (!ids.has(s.id)) ids.set(s.id, client);
      } catch {
        // fall back to what we remember
      }
    }
    const deleted: string[] = [];
    const work = Promise.allSettled(
      [...ids].map(async ([id, c]) => {
        await c.remove(id);
        deleted.push(id);
        this.created.delete(id);
      }),
    );
    await Promise.race([work, sleep(timeoutMs)]);
    return deleted;
  }
}
