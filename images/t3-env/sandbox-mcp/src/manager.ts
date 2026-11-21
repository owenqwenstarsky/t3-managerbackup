/**
 * What the tools do, independent of MCP. One Manager per server process
 * (= one agent session); it labels everything it creates with its session id
 * so it can delete it all when the session ends.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { SandboxConfig } from "./config.js";
import { HubClient, loadConfig } from "./hubclient.js";
import { LABEL_ENV, LABEL_MANAGED, LABEL_SESSION } from "./labels.js";
import {
  SIZES,
  type SandboxClient,
  type SandboxInfo,
  type Size,
  ToolError,
  describeSize,
  isDead,
  isLive,
  isUsable,
  sizeRank,
} from "./provider.js";
import { packRepo } from "./git.js";
import { ENV_NAME, STREAM_LIMIT, formatAge, formatBytes, shq, truncateMiddle } from "./output.js";

export { LABEL_ENV, LABEL_MANAGED, LABEL_SESSION };
export const LOG_DIR = "/tmp/t3m-logs";
export const DEFAULT_EXEC_TIMEOUT_SEC = 600;
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
/** Extend a sandbox's auto-stop deadline at most this often. */
export const EXTEND_EVERY_MS = 60_000;

export interface ManagerOptions {
  loadConfig?: () => SandboxConfig | Promise<SandboxConfig>;
  clientFor?: (cfg: SandboxConfig) => SandboxClient;
  sessionId?: string;
  /** Poll interval while a command runs. */
  pollMs?: number;
  cwd?: () => string;
  now?: () => number;
}

export interface CreateInput {
  name?: string;
  size?: Size;
  fromSnapshot?: string;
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

function defaultClientFactory(): (cfg: SandboxConfig) => SandboxClient {
  let key = "";
  let client: SandboxClient | undefined;
  return (cfg) => {
    const k = JSON.stringify([cfg.hub.url, cfg.hub.token, cfg.home, cfg.transferRoots, cfg.staging]);
    if (!client || k !== key) {
      client = new HubClient(cfg);
      key = k;
    }
    return client;
  };
}

export class Manager {
  readonly sessionId: string;
  private readonly loadCfg: () => SandboxConfig | Promise<SandboxConfig>;
  private readonly clientFor: (cfg: SandboxConfig) => SandboxClient;
  private readonly pollMs: number;
  private readonly cwd: () => string;
  private readonly now: () => number;
  /** Sandboxes created by this session, with the client that created them. */
  private readonly created = new Map<string, SandboxClient>();
  /** Where sandbox_upload_repo put the code, per sandbox: the default cwd for exec. */
  private readonly repoDirs = new Map<string, string>();
  /** When this session last moved each sandbox's auto-stop deadline. */
  private readonly extendedAt = new Map<string, number>();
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

  private async ctx(): Promise<{ cfg: SandboxConfig; client: SandboxClient }> {
    const cfg = await this.loadCfg();
    const client = this.clientFor(cfg);
    this.lastClient = client;
    this.lastEnv = cfg.envName;
    return { cfg, client };
  }

  private envLabels(cfg: SandboxConfig) {
    return { [LABEL_MANAGED]: "1", [LABEL_ENV]: cfg.envName };
  }

  /** Fetches a sandbox and refuses one that isn't this environment's. */
  private async owned(client: SandboxClient, cfg: SandboxConfig, id: string): Promise<SandboxInfo> {
    if (!id?.trim()) throw new ToolError("sandboxId is required. sandbox_list shows this environment's sandboxes.");
    const s = await client.get(id.trim());
    if (s.labels[LABEL_MANAGED] !== "1" || s.labels[LABEL_ENV] !== cfg.envName) {
      throw new ToolError(`Sandbox ${id} doesn't belong to this environment, so these tools won't touch it.`);
    }
    return s;
  }

  private async running(client: SandboxClient, cfg: SandboxConfig, id: string): Promise<SandboxInfo> {
    const s = await this.owned(client, cfg, id);
    if (!isUsable(s)) {
      if (isLive(s)) throw new ToolError(`Sandbox ${s.id} is still starting (${s.state}). Try again in a few seconds.`);
      throw new ToolError(
        `Sandbox ${s.id} is ${s.state}, not running${s.error ? ` (${s.error})` : ""}. Sandboxes stop after ${cfg.autoStopMinutes} idle minutes and are then deleted; create a new one.`,
      );
    }
    await this.touch(client, cfg, s.id);
    return s;
  }

  /**
   * The provider stops a sandbox at a fixed deadline; moving the deadline on
   * every use makes that an idle timeout. Throttled, and never fails a tool call.
   */
  private async touch(client: SandboxClient, cfg: SandboxConfig, id: string, force = false): Promise<void> {
    const now = this.now();
    if (!force && now - (this.extendedAt.get(id) ?? -Infinity) < EXTEND_EVERY_MS) return;
    this.extendedAt.set(id, now);
    await client.extend(id, cfg.autoStopMinutes * 60).catch(() => undefined);
  }

  /** Deletes the records of this environment's stopped or failed sandboxes. Best effort. */
  private async sweep(client: SandboxClient, all: SandboxInfo[]): Promise<void> {
    await Promise.allSettled(all.filter(isDead).map((s) => client.remove(s.id)));
  }

  async create(input: CreateInput) {
    const { cfg, client } = await this.ctx();
    const all = await client.list(this.envLabels(cfg));
    await this.sweep(client, all);
    const live = all.filter(isLive);
    if (live.length >= cfg.maxSandboxes) {
      throw new ToolError(
        `This environment already has ${live.length} sandbox(es), the limit is ${cfg.maxSandboxes}: ${live.map((s) => `${s.id} (${s.state})`).join(", ")}. Delete one you no longer need with sandbox_delete.`,
      );
    }
    const size = input.size ?? cfg.defaultSize;
    if (!(size in SIZES)) throw new ToolError(`Unknown size ${size}. Sizes: ${Object.keys(SIZES).join(", ")}.`);
    if (sizeRank(size) > sizeRank(cfg.maxSize)) {
      throw new ToolError(`Size ${size} is above this environment's limit, ${cfg.maxSize} (${describeSize(cfg.maxSize)}). Pick ${cfg.maxSize} or smaller, or ask an admin to raise the limit.`);
    }
    for (const k of Object.keys(input.envVars ?? {})) {
      if (!ENV_NAME.test(k)) throw new ToolError(`Invalid environment variable name: ${k}`);
    }
    const s = await client.create({
      name: input.name?.trim() || undefined,
      size,
      fromSnapshot: input.fromSnapshot?.trim() || cfg.defaultSnapshot,
      envVars: input.envVars,
      labels: { ...this.envLabels(cfg), [LABEL_SESSION]: this.sessionId },
      // Stops after this long unless used again (see touch); its disk is erased when it stops.
      // The hub applies the admin's time and provider environment whatever is sent here.
      ttlSeconds: cfg.autoStopMinutes * 60,
    });
    this.created.set(s.id, client);
    this.extendedAt.set(s.id, this.now());
    return {
      sandboxId: s.id,
      name: s.name,
      state: s.state,
      size: s.size ?? size,
      resources: `${s.cpu} vCPU, ${s.memory} GB RAM, ${s.disk} GB disk`,
      next:
        "Upload the repo with sandbox_upload_repo, then install the toolchain the repo needs directly on the sandbox (apt-get install -y, rustup, uv, nvm, ...) and build and test natively. " +
        "Docker is also installed: use it for Dockerfiles, docker compose and tests that start containers, not to wrap an ordinary build.",
      note: `Stops after ${cfg.autoStopMinutes} idle minutes and is then deleted. Delete it with sandbox_delete as soon as you're done. Sandboxes in use by this environment: ${live.length + 1}/${cfg.maxSandboxes}.`,
    };
  }

  async list() {
    const { cfg, client } = await this.ctx();
    const found = await client.list(this.envLabels(cfg));
    await this.sweep(client, found);
    const all = found.filter(isLive);
    await Promise.all(all.filter((s) => s.labels[LABEL_SESSION] === this.sessionId && isUsable(s)).map((s) => this.touch(client, cfg, s.id)));
    const now = this.now();
    return {
      limit: cfg.maxSandboxes,
      sandboxes: all.map((s) => ({
        sandboxId: s.id,
        name: s.name,
        state: s.state,
        age: s.createdAt ? formatAge(now - Date.parse(s.createdAt)) : undefined,
        size: s.size,
        resources: `${s.cpu} vCPU, ${s.memory} GB RAM, ${s.disk} GB disk`,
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
    const { cfg, client } = await this.ctx();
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
    const { cfg, client } = await this.ctx();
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
    const started = this.now();
    const processId = await client.startCommand(s.id, `sh -c ${shq(wrapper)}`);
    let exitCode: number | undefined;
    let timedOut = false;
    let finished = false;
    try {
      for (;;) {
        exitCode = await client.commandExitCode(s.id, processId);
        if (exitCode !== undefined) {
          finished = true;
          break;
        }
        const elapsed = (this.now() - started) / 1000;
        if (elapsed >= timeoutSec) {
          timedOut = true;
          await this.kill(client, s.id, processId, marker);
          finished = true;
          break;
        }
        onProgress?.(Math.round(elapsed), timeoutSec);
        // A long command keeps its sandbox from stopping.
        await this.touch(client, cfg, s.id);
        await sleep(Math.min(this.pollMs, Math.max(50, (timeoutSec - elapsed) * 1000)));
      }
    } finally {
      // Polling failed: don't leave the command running unattended.
      if (!finished) await this.kill(client, s.id, processId, marker);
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

  private async kill(client: SandboxClient, id: string, processId: string, marker: string): Promise<void> {
    // The provider stops the process and what it started; the marker kill
    // below catches anything that escaped (e.g. a daemonized child).
    await client.stopCommand(id, processId).catch(() => undefined);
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
    const { cfg, client } = await this.ctx();
    const s = await this.running(client, cfg, input.sandboxId);
    const remote = await this.resolvePath(client, s.id, input.remotePath.trim());
    const local = path.resolve(this.cwd(), input.localPath);
    if (existsSync(local) && !input.overwrite) throw new ToolError(`${local} already exists. Pass overwrite: true to replace it.`);
    // Files can only be transferred from some directories: copy others to the staging directory first.
    const { roots, staging } = await client.transferDirs(s.id);
    const inRoot = roots.some((r) => remote === r || remote.startsWith(r.endsWith("/") ? r : `${r}/`));
    let from = remote;
    if (!inRoot) {
      from = path.posix.join(staging, `t3m-dl-${randomUUID()}`);
      const r = await client.run(s.id, `sh -c ${shq(`if [ -d ${shq(remote)} ]; then echo "is a directory" >&2; exit 2; fi; cp -- ${shq(remote)} ${shq(from)}`)} 2>&1`, 600);
      if (r.exitCode !== 0) throw new ToolError(`Couldn't read ${remote}: ${truncateMiddle(r.output.trim(), 1024)}${r.output.includes("is a directory") ? ". Archive directories with tar first." : ""}`);
    }
    try {
      const info = await client.fileInfo(s.id, from);
      if (info.isDir) throw new ToolError(`${remote} is a directory. Archive it with tar first, then download the archive.`);
      if (info.size > MAX_DOWNLOAD_BYTES) {
        throw new ToolError(`${remote} is ${formatBytes(info.size)}; downloads are limited to ${formatBytes(MAX_DOWNLOAD_BYTES)}. Compress or split it in the sandbox first.`);
      }
      await mkdir(path.dirname(local), { recursive: true });
      await client.download(s.id, from, local);
      return { sandboxId: s.id, remotePath: remote, localPath: local, size: formatBytes(info.size) };
    } finally {
      if (from !== remote) await client.run(s.id, `rm -f ${shq(from)}`, 30).catch(() => undefined);
    }
  }

  async remove(sandboxId: string) {
    const { cfg, client } = await this.ctx();
    const s = await this.owned(client, cfg, sandboxId);
    await client.remove(s.id);
    this.created.delete(s.id);
    this.repoDirs.delete(s.id);
    this.extendedAt.delete(s.id);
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
      const c = await this.ctx();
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
