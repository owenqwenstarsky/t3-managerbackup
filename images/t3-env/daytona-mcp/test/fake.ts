/**
 * A SandboxClient whose "sandboxes" are local temp directories: commands run
 * in a real local shell, so the scripts the manager sends are exercised for real.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DaytonaConfig } from "../src/config.js";
import type { CreateParams, SandboxClient, SandboxInfo } from "../src/daytona.js";

export function config(over: Partial<DaytonaConfig> = {}): DaytonaConfig {
  return {
    enabled: true,
    apiKey: "k",
    envName: "alice",
    maxSandboxes: 2,
    autoStopMinutes: 15,
    maxCommandTimeoutSec: 600,
    ...over,
  };
}

interface Box extends SandboxInfo {
  home: string;
}

export class LocalClient implements SandboxClient {
  readonly boxes = new Map<string, Box>();
  readonly creates: CreateParams[] = [];
  readonly removed: string[] = [];
  private readonly procs = new Map<string, { child: ChildProcess; exit?: number }>();
  private n = 0;

  add(labels: Record<string, string>, state = "started"): Box {
    const id = `sb-${++this.n}`;
    const box: Box = { id, name: id, state, labels, cpu: 1, memory: 1, disk: 3, createdAt: new Date().toISOString(), home: mkdtempSync(path.join(tmpdir(), "t3m-box-")) };
    this.boxes.set(id, box);
    return box;
  }

  private box(id: string): Box {
    const b = this.boxes.get(id);
    if (!b) throw new Error(`no sandbox ${id}`);
    return b;
  }

  async create(p: CreateParams) {
    this.creates.push(p);
    return this.add(p.labels);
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
    this.boxes.delete(id);
    this.removed.push(id);
  }
  async homeDir(id: string) {
    return this.box(id).home;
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
  async startCommand(id: string, sessionId: string, command: string) {
    const child = spawn("sh", ["-c", command], { cwd: this.box(id).home, stdio: "ignore" });
    const rec: { child: ChildProcess; exit?: number } = { child };
    child.on("exit", (code, signal) => (rec.exit = code ?? (signal ? 128 + 15 : 1)));
    const cmdId = `${sessionId}-cmd`;
    this.procs.set(cmdId, rec);
    return cmdId;
  }
  async commandExitCode(_id: string, _s: string, cmdId: string) {
    return this.procs.get(cmdId)?.exit;
  }
  async endSession() {}
  async upload(id: string, localPath: string, remotePath: string) {
    this.box(id);
    copyFileSync(localPath, remotePath);
  }
  async fileSize(_id: string, remotePath: string) {
    return statSync(remotePath).size;
  }
  async download(_id: string, remotePath: string, localPath: string) {
    copyFileSync(remotePath, localPath);
  }
}
