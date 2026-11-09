/**
 * Local side of sandbox_upload_repo: packs a committed ref as a git bundle
 * (full history) or a tar archive (just the tree). Only committed work is
 * included; the result says when the working tree has other changes.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ToolError } from "./provider.js";

const execFileP = promisify(execFile);

async function git(cwd: string, args: string[], trim = true): Promise<string> {
  try {
    const { stdout } = await execFileP("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
    return trim ? stdout.trim() : stdout;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new ToolError(`git ${args[0]} failed in ${cwd}: ${(err.stderr || err.message).trim()}`);
  }
}

export interface PackedRepo {
  /** Local file to upload. */
  file: string;
  kind: "bundle" | "archive";
  root: string;
  /** Full ref name inside the bundle (e.g. refs/heads/main or HEAD). */
  bundleRef: string;
  /** Branch to check out in the sandbox. */
  branch: string;
  sha: string;
  subject: string;
  bytes: number;
  /** Set when tracked files have uncommitted changes. */
  dirty?: string;
  cleanup(): Promise<void>;
}

export async function repoRoot(dir: string): Promise<string> {
  return git(dir, ["rev-parse", "--show-toplevel"]);
}

/** Tracked files with uncommitted changes (untracked files are ignored). */
export async function dirtyFiles(root: string): Promise<string[]> {
  // -z: NUL-separated, paths unquoted. Each entry is "XY path"; renames add the old path as an extra entry.
  const out = await git(root, ["status", "--porcelain", "-z", "--untracked-files=no"], false);
  const files: string[] = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    files.push(e.slice(3));
    if (e[0] === "R" || e[0] === "C") i++;
  }
  return files;
}

export async function packRepo(dir: string, ref = "HEAD", history = true): Promise<PackedRepo> {
  const root = await repoRoot(dir);
  const sha = await git(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  const subject = await git(root, ["log", "-1", "--format=%s", sha]);
  // A symbolic name for the bundle: bundles only carry refs, not bare SHAs.
  let full = "";
  try {
    full = await git(root, ["rev-parse", "--symbolic-full-name", ref]);
  } catch {
    full = "";
  }
  const bundleRef = full.startsWith("refs/") || full === "HEAD" ? full : "";
  let branch = "t3m-upload";
  const head = full === "HEAD" ? await git(root, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "") : "";
  if (full.startsWith("refs/heads/")) branch = full.slice("refs/heads/".length);
  else if (head) branch = head;

  const dirty = ref === "HEAD" || branch === head ? await dirtyFiles(root) : [];
  const tmp = await mkdtemp(path.join(tmpdir(), "t3m-upload-"));
  const cleanup = () => rm(tmp, { recursive: true, force: true });
  try {
    let file: string;
    let kind: PackedRepo["kind"];
    if (history) {
      if (!bundleRef) {
        throw new ToolError(`"${ref}" isn't a branch, tag or HEAD, so it can't be bundled. Pass a branch name, or history: false.`);
      }
      file = path.join(tmp, "repo.bundle");
      kind = "bundle";
      await git(root, ["bundle", "create", "--quiet", file, bundleRef]);
    } else {
      file = path.join(tmp, "repo.tar");
      kind = "archive";
      await git(root, ["archive", "--format=tar", "-o", file, sha]);
    }
    const bytes = (await stat(file)).size;
    return {
      file,
      kind,
      root,
      bundleRef,
      branch,
      sha,
      subject,
      bytes,
      dirty: dirty.length
        ? `${dirty.length} tracked file(s) have uncommitted changes that were NOT uploaded (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}). Commit them and upload again to include them.`
        : undefined,
      cleanup,
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
