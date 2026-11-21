/**
 * A SandboxClient whose "sandboxes" are local temp directories: commands run
 * in a real local shell, so the scripts the manager sends are exercised for real.
 * Like the provider, files can only be transferred under the home and the
 * staging directory.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxConfig } from "../src/config.js";
import { type CreateParams, ProviderError, SIZES, type SandboxClient, type SandboxInfo } from "../src/provider.js";

export function config(over: Partial<SandboxConfig> = {}): SandboxConfig {
  return {
    hub: { url: "http://hub.invalid", token: "t" },
    envName: "alice",
    maxSandboxes: 2,
    autoStopMinutes: 15,
    maxCommandTimeoutSec: 600,
    defaultSize: "default",
    maxSize: "large",
    home: "/home/user",
    transferRoots: ["/home/user", "/tmp"],
    staging: "/tmp",
    ...over,
  };
}

interface Box extends SandboxInfo {
  home: string;
  staging: string;
}

export class LocalClient implements SandboxClient {
  readonly boxes = new Map<string, Box>();
  readonly creates: CreateParams[] = [];
  readonly removed: string[] = [];
  readonly extends: { id: string; ttlSeconds: number }[] = [];
  readonly stopped: string[] = [];
  readonly downloads: string[] = [];
  private readonly procs = new Map<string, { child: ChildProcess; exit?: number }>();
  private n = 0;

  add(labels: Record<string, string>, state = "ready"): Box {
    const id = `sb-${++this.n}`;
    const box: Box = {
      id,
      name: id,
      state,
      labels,
      size: "default",
      ...SIZES.default,
      createdAt: new Date().toISOString(),
      home: mkdtempSync(path.join(tmpdir(), "t3m-box-")),
      staging: mkdtempSync(path.join(tmpdir(), "t3m-stage-")),
    };
    this.boxes.set(id, box);
    return box;
  }

  private box(id: string): Box {
    const b = this.boxes.get(id);
    if (!b) throw new ProviderError(404, "sandbox_not_found", `no sandbox ${id}`);
    return b;
  }

  private transferable(id: string, p: string): void {
    const b = this.box(id);
    if (![b.home, b.staging].some((r) => p.startsWith(`${r}/`))) throw new ProviderError(400, "invalid_path", `${p} is outside the allowed directories`);
  }

  async create(p: CreateParams) {
    this.creates.push(p);
    const b = this.add(p.labels);
    b.size = p.size;
    return b;
  }
  async list(labels: Record<string, string>) {
    return [...this.boxes.values()].filter((b) => Object.entries(labels).every(([k, v]) => b.labels[k] === v));
  }
  async get(id: string) {
    return this.box(id);
  }
  async remove(id: string) {
    const b = this.box(id);
    rmSync(b.home, { recursive: true, force: true });
    rmSync(b.staging, { recursive: true, force: true });
    this.boxes.delete(id);
    this.removed.push(id);
  }
  async extend(id: string, ttlSeconds: number) {
    this.box(id);
    this.extends.push({ id, ttlSeconds });
  }
  async homeDir(id: string) {
    return this.box(id).home;
  }
  async transferDirs(id: string) {
    const b = this.box(id);
    return { roots: [b.home, b.staging], staging: b.staging };
  }
  async run(id: string, command: string) {
    try {
      const output = execFileSync("sh", ["-c", command], { cwd: this.box(id).home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { exitCode: 0, output };
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      return { exitCode: err.status ?? 1, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
    }
  }
  async startCommand(id: string, command: string) {
    const child = spawn("sh", ["-c", command], { cwd: this.box(id).home, stdio: "ignore" });
    const rec: { child: ChildProcess; exit?: number } = { child };
    child.on("exit", (code, signal) => (rec.exit = code ?? (signal ? 128 + 15 : 1)));
    const processId = String(this.procs.size + 1);
    this.procs.set(processId, rec);
    return processId;
  }
  async commandExitCode(_id: string, processId: string) {
    return this.procs.get(processId)?.exit;
  }
  async stopCommand(_id: string, processId: string) {
    this.stopped.push(processId);
    this.procs.get(processId)?.child.kill("SIGTERM");
  }
  async upload(id: string, localPath: string, remotePath: string) {
    // The manager uploads to /tmp/t3m-upload-*, which the provider allows.
    this.box(id);
    copyFileSync(localPath, remotePath);
  }
  async fileInfo(id: string, remotePath: string) {
    this.transferable(id, remotePath);
    const st = statSync(remotePath);
    return { size: st.size, isDir: st.isDirectory() };
  }
  async download(id: string, remotePath: string, localPath: string) {
    this.transferable(id, remotePath);
    this.downloads.push(remotePath);
    copyFileSync(remotePath, localPath);
  }
}
