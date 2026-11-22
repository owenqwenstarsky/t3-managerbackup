// The patch tree: one cumulative `git diff` per upstream file, stored at
// patches/<upstream path>.patch. This module reads, validates, generates and
// writes those files. It knows nothing about applying them (see apply.ts).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { git, GitError, gitBuf, gitRaw } from "./git.ts";

export const PATCH_EXT = ".patch";
const DIFF_HEADER = Buffer.from("diff --git ");

export interface PatchFile {
  /** Upstream path the patch changes (POSIX, relative to the repo root). */
  path: string;
  /** Path of the .patch file relative to patches/ (POSIX). */
  rel: string;
  /** Absolute path of the .patch file. */
  file: string;
  /** Free-text comment lines ("# ...") before the diff; kept by `save`. */
  preamble: string;
  /** The diff itself, from `diff --git` to the end of the file. */
  diff: Buffer;
  /** First lines of the diff's metadata, parsed. */
  meta: DiffMeta;
}

export interface DiffMeta {
  kind: "modify" | "add" | "delete";
  binary: boolean;
  /** Preimage blob from the `index <old>..<new>` line, when present. */
  oldBlob?: string;
  newBlob?: string;
  /** Old start line of each `@@` hunk, in order. */
  hunkStarts: number[];
}

export type ProblemKind =
  | "location"
  | "corrupt"
  | "target-missing"
  | "target-exists"
  | "hunk"
  | "not-normalized"
  | "stray-file"
  | "ignored"
  | "no-preamble"
  | "other";

export interface Problem {
  kind: ProblemKind;
  /** The .patch file, relative to patches/. */
  rel: string;
  /** Upstream path, when known. */
  path?: string;
  message: string;
  /** Extra lines shown under the message (indented by the reporter). */
  details?: string[];
  /** Hunk number (1-based) for hunk failures. */
  hunk?: number;
}

export const toPosix = (p: string) => p.split(path.sep).join("/");
export const relForPath = (p: string) => p + PATCH_EXT;

/** Undoes git's C-style path quoting ("a/caf\303\251" -> a/café). */
export function unquoteCPath(s: string): string {
  if (!s.startsWith('"')) return s;
  if (!s.endsWith('"') || s.length < 2) throw new Error(`badly quoted path: ${s}`);
  const body = s.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const next = body[++i];
    if (next !== undefined && next in simple) bytes.push(simple[next]);
    else if (/[0-7]/.test(next ?? "")) {
      const oct = body.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) throw new Error(`bad escape in ${s}`);
      bytes.push(parseInt(oct, 8));
      i += 2;
    } else throw new Error(`bad escape in ${s}`);
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Reads the path from `diff --git a/X b/X` (renames are never stored, so both sides match). */
export function parseHeaderPath(line: string): string {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|b\/.*)$/.exec(rest);
    if (!m) throw new Error(`can't parse header: ${line}`);
    const a = unquoteCPath(m[1]);
    const b = unquoteCPath(m[2]);
    if (!a.startsWith("a/") || !b.startsWith("b/") || a.slice(2) !== b.slice(2)) {
      throw new Error(`header names two different files (renames aren't allowed): ${line}`);
    }
    return a.slice(2);
  }
  // Unquoted: "a/P b/P", so P is (len - 5) / 2 characters long.
  const n = (rest.length - 5) / 2;
  const a = rest.slice(0, n + 2);
  const b = rest.slice(n + 3);
  if (!Number.isInteger(n) || !a.startsWith("a/") || rest[n + 2] !== " " || b !== `b/${a.slice(2)}`) {
    throw new Error(`header names two different files (renames aren't allowed): ${line}`);
  }
  return a.slice(2);
}

function lineStarts(buf: Buffer, needle: Buffer): number[] {
  const out: number[] = [];
  let i = buf.indexOf(needle);
  while (i !== -1) {
    if (i === 0 || buf[i - 1] === 0x0a) out.push(i);
    i = buf.indexOf(needle, i + 1);
  }
  return out;
}

export function parseDiffMeta(diff: Buffer): DiffMeta {
  const text = diff.toString("latin1");
  const meta: DiffMeta = { kind: "modify", binary: false, hunkStarts: [] };
  for (const line of text.split("\n")) {
    if (line.startsWith("new file mode ")) meta.kind = "add";
    else if (line.startsWith("deleted file mode ")) meta.kind = "delete";
    else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) meta.binary = true;
    else if (line.startsWith("index ")) {
      const m = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
      if (m) {
        meta.oldBlob = m[1];
        meta.newBlob = m[2];
      }
    } else if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)/.exec(line);
      if (m) meta.hunkStarts.push(Number(m[1]));
    }
  }
  return meta;
}

/** Parses one .patch file's bytes; returns a problem instead of throwing. */
export function parsePatch(rel: string, file: string, content: Buffer): PatchFile | Problem {
  const expected = rel.slice(0, -PATCH_EXT.length);
  const starts = lineStarts(content, DIFF_HEADER);
  if (starts.length === 0) {
    return { kind: "corrupt", rel, path: expected, message: "no `diff --git` header found; this isn't a git diff" };
  }
  if (starts.length > 1) {
    return {
      kind: "corrupt",
      rel,
      path: expected,
      message: `contains ${starts.length} diffs; each .patch must change exactly one file (its own path)`,
    };
  }
  const preamble = content.subarray(0, starts[0]).toString("utf8");
  const badLine = preamble.split("\n").find((l) => l.trim() !== "" && !l.startsWith("#"));
  if (badLine !== undefined) {
    return {
      kind: "corrupt",
      rel,
      path: expected,
      message: "text before the diff must be comment lines starting with '#'",
      details: [`offending line: ${badLine}`],
    };
  }
  const diff = content.subarray(starts[0]);
  const nl = diff.indexOf(0x0a);
  const header = diff.subarray(0, nl === -1 ? diff.length : nl).toString("utf8");
  let headerPath: string;
  try {
    headerPath = parseHeaderPath(header);
  } catch (e) {
    return { kind: "corrupt", rel, path: expected, message: (e as Error).message };
  }
  if (headerPath !== expected) {
    return {
      kind: "location",
      rel,
      path: headerPath,
      message: `patch changes \`${headerPath}\` but is stored as patches/${rel}`,
      details: [`move it to patches/${relForPath(headerPath)}, or regenerate with \`npm run save\``],
    };
  }
  return { path: expected, rel, file, preamble, diff, meta: parseDiffMeta(diff) };
}

export const isProblem = (x: PatchFile | Problem): x is Problem => "kind" in x && "message" in x;

/** The words of a preamble, without its `#` markers; empty when it says nothing. */
export function preambleText(preamble: string): string {
  return preamble
    .split("\n")
    .map((l) => l.replace(/^#+/, "").trim())
    .filter(Boolean)
    .join(" ");
}

/** The leading `#` lines of a patch file, even one that doesn't parse, so `save` can keep them. */
export function leadingComments(content: Buffer): string {
  const lines = content.toString("utf8").split("\n");
  let end = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("#")) end = i + 1;
    else if (lines[i].trim() !== "") break;
  }
  return end === 0 ? "" : `${lines.slice(0, end).join("\n")}\n`;
}

/** Reads and validates every file under patches/. */
export function readPatches(dir: string): { patches: PatchFile[]; problems: Problem[] } {
  const patches: PatchFile[] = [];
  const problems: Problem[] = [];
  if (!fs.existsSync(dir)) return { patches, problems };
  const walk = (abs: string) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(abs, ent.name);
      const rel = toPosix(path.relative(dir, full));
      if (ent.isDirectory()) walk(full);
      else if (rel === ".gitkeep") continue;
      else if (!ent.name.endsWith(PATCH_EXT)) {
        problems.push({
          kind: "stray-file",
          rel,
          message: "not a .patch file; patches/ may only hold <upstream path>.patch files",
        });
      } else {
        const parsed = parsePatch(rel, full, fs.readFileSync(full));
        if (isProblem(parsed)) problems.push(parsed);
        else patches.push(parsed);
      }
    }
  };
  walk(dir);
  return { patches, problems };
}

const DIFF_ARGS = [
  "diff",
  "--cached",
  "--binary",
  "--full-index",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=all",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/** Diffs an index file against `pin` and splits the result per path. */
export function diffIndex(cwd: string, indexFile: string, pin: string): Map<string, Buffer> {
  const env = { GIT_INDEX_FILE: indexFile };
  const names = gitBuf(cwd, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--ignore-submodules=all", pin], { env })
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  const out = new Map<string, Buffer>();
  if (names.length === 0) return out;
  const diff = gitBuf(cwd, [...DIFF_ARGS, pin], { env });
  const starts = lineStarts(diff, DIFF_HEADER);
  if (starts.length !== names.length) {
    throw new Error(`git diff listed ${names.length} files but produced ${starts.length} diffs`);
  }
  starts.forEach((s, i) => out.set(names[i], diff.subarray(s, starts[i + 1] ?? diff.length)));
  return out;
}

/** Runs fn with a throwaway index file, removed afterwards. */
export function withTempIndex<T>(seed: string | null, fn: (indexFile: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-index-"));
  const indexFile = path.join(dir, "index");
  try {
    if (seed && fs.existsSync(seed)) fs.copyFileSync(seed, indexFile);
    return fn(indexFile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What the patches *should* be for the checkout's working tree: every
 * tracked or untracked (but not ignored) change against `pin`, one diff per
 * path. Uses a copy of the real index, so the user's staging is untouched.
 */
export function diffWorkingTree(checkout: string, pin: string): Map<string, Buffer> {
  const realIndex = path.join(git(checkout, ["rev-parse", "--absolute-git-dir"]), "index");
  return withTempIndex(realIndex, (indexFile) => {
    const env = { GIT_INDEX_FILE: indexFile };
    if (!fs.existsSync(indexFile)) gitBuf(checkout, ["read-tree", pin], { env });
    // No --ignore-errors: an unreadable file must fail the save, not become a deleted patch.
    gitBuf(checkout, ["add", "-A", "."], { env });
    return diffIndex(checkout, indexFile, pin);
  });
}

// Ignored on purpose and never part of a change: dependencies, tool state (any ignored folder
// whose name starts with "."), build output outside source folders, and local env files.
const DEPENDENCY_DIRS = new Set(["node_modules", "__pycache__", "__screenshots__", "squashfs-root", "playwright-report", "test-results"]);
const OUTPUT_DIRS = new Set(["dist", "dist-exe", "dist-electron", "build", "out", "release", "release-mock", "coverage", "target"]);
const GENERATED_FILE = /(?:\.log|\.tsbuildinfo)$|^(?:\.DS_Store|\.eslintcache|\.env|\.env\.local)$|^\.vitest-/;

function isGenerated(entry: string): boolean {
  const isDir = entry.endsWith("/");
  const parts = entry.replace(/\/$/, "").split("/");
  const dirs = isDir ? parts : parts.slice(0, -1);
  if (!isDir && GENERATED_FILE.test(parts[parts.length - 1])) return true;
  return dirs.some(
    (dir, i) => DEPENDENCY_DIRS.has(dir) || dir.startsWith(".") || (OUTPUT_DIRS.has(dir) && !dirs.slice(0, i).includes("src")),
  );
}

/**
 * New files `save` would leave out because upstream's .gitignore matches them (its `add -A`
 * skips ignored files). Wholly ignored folders are listed once, as `dir/`. Generated folders
 * and files are left out, and so is anything in a folder upstream tracks nothing in.
 */
export function ignoredSourceFiles(checkout: string): string[] {
  const split = (buf: Buffer) => buf.toString("utf8").split("\0").filter(Boolean);
  const entries = split(gitBuf(checkout, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]));
  if (entries.length === 0) return [];
  const trackedDirs = new Set([""]);
  for (const file of split(gitBuf(checkout, ["ls-files", "-z", "--cached"]))) {
    for (let dir = path.posix.dirname(file); dir !== "." && !trackedDirs.has(dir); dir = path.posix.dirname(dir)) trackedDirs.add(dir);
  }
  return entries
    .filter((entry) => !/^packages\/t3m-boards-(core|ui)(?:\/|$)/.test(entry))
    .filter((entry) => !isGenerated(entry) && trackedDirs.has(entry.replace(/\/$/, "").split("/").slice(0, -1).join("/")))
    .sort();
}

/**
 * Which of `paths` the .gitignore files in `indexFile` ignore. Only those files count (not the
 * working tree, the user's global excludes or .git/info/exclude), so the answer is the same on
 * every machine and in CI's bare checkout.
 */
export function ignoredByIndex(cwd: string, indexFile: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const env = { GIT_INDEX_FILE: indexFile };
  const ignoreFiles = gitBuf(cwd, ["ls-files", "-z", "--cached", "--", ":(glob)**/.gitignore"], { env })
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  if (ignoreFiles.length === 0) return [];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-ignore-"));
  try {
    gitBuf(scratch, ["init", "-q"]);
    for (const file of ignoreFiles) {
      const target = path.join(scratch, ...file.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, gitBuf(cwd, ["cat-file", "blob", `:${file}`], { env }));
    }
    const args = ["-c", `core.excludesFile=${os.devNull}`, "check-ignore", "--no-index", "--stdin", "-z"];
    const r = gitRaw(scratch, args, { input: `${paths.join("\0")}\0` });
    // check-ignore exits 1 when nothing is ignored.
    if (r.code > 1) throw new GitError(args, r.code, r.stderr);
    return r.stdout.toString("utf8").split("\0").filter(Boolean);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export interface WriteResult {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: number;
}

/**
 * Makes patches/ hold exactly `diffs`, keeping each existing file's preamble. `recovered` holds
 * preambles of patch files that didn't parse (already removed), by the path they change.
 */
export function writePatches(
  dir: string,
  diffs: Map<string, Buffer>,
  existing: PatchFile[],
  recovered: ReadonlyMap<string, string> = new Map(),
): WriteResult {
  const res: WriteResult = { added: [], updated: [], removed: [], unchanged: 0 };
  const byPath = new Map(existing.map((p) => [p.path, p]));
  for (const [p, diff] of [...diffs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const file = path.join(dir, ...relForPath(p).split("/"));
    const old = byPath.get(p);
    const content = Buffer.concat([Buffer.from(old?.preamble ?? recovered.get(p) ?? "", "utf8"), diff]);
    if (old && fs.readFileSync(old.file).equals(content)) {
      res.unchanged++;
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    (old ? res.updated : res.added).push(p);
  }
  for (const old of existing) {
    if (diffs.has(old.path)) continue;
    fs.rmSync(old.file, { force: true });
    res.removed.push(old.path);
  }
  pruneEmptyDirs(dir);
  return res;
}

function pruneEmptyDirs(dir: string): void {
  const prune = (abs: string): boolean => {
    let empty = true;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (ent.isDirectory() && prune(path.join(abs, ent.name))) fs.rmdirSync(path.join(abs, ent.name));
      else empty = false;
    }
    return empty;
  };
  if (fs.existsSync(dir)) prune(dir);
}

/** A stable digest of the patch set (paths and diff bytes; preambles excluded). */
export function digestDiffs(diffs: Map<string, Buffer>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [p, d] of [...diffs].sort(([a], [b]) => (a < b ? -1 : 1))) out[p] = sha256(d);
  return out;
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

