// Thin, synchronous wrappers around the git CLI. Everything else builds on these.
import { spawnSync } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface GitOptions {
  env?: Record<string, string | undefined>;
  input?: string | Buffer;
}

/** Settings that make diffs and applies identical on every machine, whatever the user's git config says. */
const STABLE_CONFIG = [
  "core.autocrlf=false",
  "core.safecrlf=false",
  "core.fileMode=true",
  "core.quotePath=true",
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "diff.relative=false",
  "diff.algorithm=myers",
  "diff.indentHeuristic=true",
  "diff.renames=false",
  "apply.whitespace=nowarn",
  "advice.detachedHead=false",
  "gc.auto=0",
].flatMap((c) => ["-c", c]);

export class GitError extends Error {
  readonly args: string[];
  readonly code: number;
  readonly stderr: string;
  constructor(args: string[], code: number, stderr: string) {
    super(`git ${args.join(" ")} exited with ${code}${stderr.trim() ? `:\n${stderr.trim()}` : ""}`);
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

/** Runs git and returns the raw result; never throws for a non-zero exit. */
export function gitRaw(cwd: string, args: string[], opts: GitOptions = {}): RunResult {
  const r = spawnSync("git", [...STABLE_CONFIG, ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...opts.env } as NodeJS.ProcessEnv,
    input: opts.input,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return { code: r.status ?? 128, stdout: r.stdout, stderr: r.stderr.toString("utf8") };
}

/** Runs git and returns stdout as a Buffer; throws GitError on failure. */
export function gitBuf(cwd: string, args: string[], opts: GitOptions = {}): Buffer {
  const r = gitRaw(cwd, args, opts);
  if (r.code !== 0) throw new GitError(args, r.code, r.stderr);
  return r.stdout;
}

/** Runs git and returns trimmed stdout text; throws GitError on failure. */
export function git(cwd: string, args: string[], opts: GitOptions = {}): string {
  return gitBuf(cwd, args, opts).toString("utf8").trim();
}

/** Runs git with its output going straight to the terminal (fetch progress etc.). */
export function gitLive(cwd: string, args: string[]): void {
  const r = spawnSync("git", [...STABLE_CONFIG, ...args], {
    cwd,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new GitError(args, r.status ?? 128, "");
}

export function isCommit(cwd: string, rev: string): boolean {
  return gitRaw(cwd, ["cat-file", "-e", `${rev}^{commit}`]).code === 0;
}

export const SHA_RE = /^[0-9a-f]{40}$/;
