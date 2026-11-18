// Applying the patch tree to a checkout (or an index) and explaining failures.
import fs from "node:fs";
import path from "node:path";

import { git, gitRaw } from "./git.ts";
import type { PatchFile, Problem } from "./patches.ts";

export interface ApplyTarget {
  /** Repository the patches are applied in. */
  cwd: string;
  /** Upstream commit the patches are written against. */
  pin: string;
  /** Apply to this index file instead of the working tree (`git apply --cached`). */
  indexFile?: string;
  /** The previous pin during an upgrade: commit lists then show what changed in between. */
  prevPin?: string;
}

const ZERO_BLOB = /^0+$/;

function applyArgs(t: ApplyTarget, extra: string[]): { args: string[]; env?: Record<string, string> } {
  const args = ["apply", "--whitespace=nowarn", ...(t.indexFile ? ["--cached"] : []), ...extra];
  return { args, env: t.indexFile ? { GIT_INDEX_FILE: t.indexFile } : undefined };
}

/** Checks every patch on its own, so all failures are reported at once. */
export function checkEach(t: ApplyTarget, patches: PatchFile[]): Problem[] {
  const problems: Problem[] = [];
  for (const p of patches) {
    const { args, env } = applyArgs(t, ["--check", "-v", p.file]);
    const r = gitRaw(t.cwd, args, { env });
    if (r.code !== 0) problems.push(explainFailure(t, p, r.stderr));
  }
  return problems;
}

/** Applies all patches in one `git apply` (callers check them first). */
export function applyAll(t: ApplyTarget, patches: PatchFile[]): void {
  if (patches.length === 0) return;
  const { args, env } = applyArgs(t, patches.map((p) => p.file));
  const r = gitRaw(t.cwd, args, { env });
  if (r.code !== 0) throw new Error(`git apply failed after every patch passed --check:\n${r.stderr}`);
}

export interface ThreeWayResult {
  clean: string[];
  conflicted: string[];
  failed: Problem[];
}

/**
 * Applies each patch with --3way in a working tree: what can't apply cleanly
 * is merged with conflict markers left in the file. The index is reset
 * afterwards so only the working tree carries the result.
 */
export function applyThreeWay(t: ApplyTarget, patches: PatchFile[]): ThreeWayResult {
  if (t.indexFile) throw new Error("--3way needs a working tree");
  const res: ThreeWayResult = { clean: [], conflicted: [], failed: [] };
  for (const p of patches) {
    const r = gitRaw(t.cwd, ["apply", "--whitespace=nowarn", "--3way", p.file]);
    if (r.code === 0) res.clean.push(p.path);
    else if (/with conflicts/.test(r.stderr) && fs.existsSync(path.join(t.cwd, p.path))) {
      relabelMarkers(path.join(t.cwd, p.path), t.pin);
      res.conflicted.push(p.path);
    } else res.failed.push(explainFailure(t, p, r.stderr));
  }
  gitRaw(t.cwd, ["reset", "-q"]);
  return res;
}

/** git apply labels upstream's side "ours" and the patch "theirs"; say what they are instead. */
function relabelMarkers(file: string, pin: string): void {
  const text = fs.readFileSync(file, "utf8");
  const out = text
    .replace(/^<<<<<<< ours$/gm, `<<<<<<< upstream ${pin.slice(0, 12)}`)
    .replace(/^>>>>>>> theirs$/gm, ">>>>>>> t3m patch");
  if (out !== text) fs.writeFileSync(file, out);
}

/** Lines of the file as upstream has it at the pin (null when it doesn't exist there). */
function upstreamLines(t: ApplyTarget, file: string): string[] | null {
  const r = gitRaw(t.cwd, ["show", `${t.pin}:${file}`]);
  if (r.code !== 0) return null;
  return r.stdout.toString("utf8").split("\n");
}

function blobAt(t: ApplyTarget, file: string): string | null {
  const r = gitRaw(t.cwd, ["rev-parse", "--verify", "-q", `${t.pin}:${file}`]);
  return r.code === 0 ? r.stdout.toString("utf8").trim() : null;
}

export function recentCommits(t: ApplyTarget, file: string): string[] {
  const range = t.prevPin ? `${t.prevPin}..${t.pin}` : t.pin;
  const r = gitRaw(t.cwd, ["log", "--oneline", "--no-decorate", "-8", range, "--", file]);
  return r.code === 0 ? r.stdout.toString("utf8").trim().split("\n").filter(Boolean) : [];
}

/** The text of hunk `n` (1-based) from the patch, capped for display. */
function hunkText(p: PatchFile, n: number, max = 24): string[] {
  const lines = p.diff.toString("utf8").split("\n");
  const starts = lines.flatMap((l, i) => (l.startsWith("@@ ") ? [i] : []));
  const from = starts[n - 1];
  if (from === undefined) return [];
  const to = starts[n] ?? lines.length;
  const hunk = lines.slice(from, to).filter((l, i, a) => !(i === a.length - 1 && l === ""));
  return hunk.length > max ? [...hunk.slice(0, max), `… (${hunk.length - max} more lines)`] : hunk;
}

function upstreamDrift(t: ApplyTarget, p: PatchFile): string[] {
  const now = blobAt(t, p.path);
  const was = p.meta.oldBlob;
  if (!was || ZERO_BLOB.test(was) || !now || now.startsWith(was) || was.startsWith(now)) return [];
  const out = [`upstream changed this file after the patch was written (patch expects blob ${was.slice(0, 10)}, the pin has ${now.slice(0, 10)})`];
  const commits = recentCommits(t, p.path);
  const label = t.prevPin ? "upstream commits touching it since the previous pin:" : "latest upstream commits touching it:";
  if (commits.length) out.push(label, ...commits.map((c) => `  ${c}`));
  return out;
}

/** Turns `git apply` stderr into a categorized, actionable problem. */
export function explainFailure(t: ApplyTarget, p: PatchFile, stderr: string): Problem {
  const base = { rel: p.rel, path: p.path };
  const err = stderr.trim();

  if (/does not exist in index|No such file or directory|does not exist in working tree/.test(err)) {
    const commits = recentCommits(t, p.path);
    return {
      ...base,
      kind: "target-missing",
      message: `\`${p.path}\` doesn't exist upstream at the pinned commit (deleted or moved)`,
      details: [
        "find where the code went and re-make the change there in the checkout, then `npm run save -- --drop-failed` to retire this patch",
        ...(commits.length ? ["last upstream commits touching the old path:", ...commits.map((c) => `  ${c}`)] : []),
      ],
    };
  }

  if (/already exists in (index|working directory)/.test(err)) {
    return {
      ...base,
      kind: "target-exists",
      message: `the patch adds \`${p.path}\`, but upstream now has a file there`,
      details: ["merge our version into upstream's file in the checkout, then `npm run save`", ...recentCommits(t, p.path).map((c) => `  ${c}`)],
    };
  }

  if (/corrupt patch|No valid patches in input|patch fragment without header|unrecognized input|garbage/.test(err)) {
    return { ...base, kind: "corrupt", message: "git can't parse this patch (was it edited by hand?)", details: err.split("\n") };
  }

  if (/does not match the current contents|cannot apply binary patch/.test(err)) {
    return {
      ...base,
      kind: "hunk",
      message: `binary file \`${p.path}\` changed upstream; the patch can't be applied to the new version`,
      details: [...upstreamDrift(t, p), "replace the file in the checkout with the version we want, then `npm run save`"],
    };
  }

  const failed = /patch failed: .*:(\d+)\s*$/m.exec(err);
  if (failed) {
    const line = Number(failed[1]);
    const idx = p.meta.hunkStarts.indexOf(line);
    const hunk = idx === -1 ? undefined : idx + 1;
    const searching = /while searching for:\n([\s\S]*?)\n\s*\nerror:/.exec(err)?.[1]?.split("\n") ?? [];
    const details: string[] = [];
    if (hunk) details.push(`hunk ${hunk} of ${p.meta.hunkStarts.length}:`, ...hunkText(p, hunk).map((l) => `  ${l}`));
    else if (searching.length) details.push("expected these lines:", ...searching.map((l) => `  ${l}`));
    const lines = upstreamLines(t, p.path);
    if (lines) {
      if (lines.at(-1) === "") lines.pop();
      const from = Math.max(1, line - 3);
      const to = Math.min(lines.length, line + Math.max(searching.length, 4) + 3);
      details.push(`upstream ${p.path} at the pin, lines ${from}-${to}:`);
      for (let i = from; i <= to; i++) details.push(`  ${String(i).padStart(5)} | ${lines[i - 1] ?? ""}`);
    }
    details.push(...upstreamDrift(t, p));
    return {
      ...base,
      kind: "hunk",
      hunk,
      message: `${hunk ? `hunk ${hunk}` : "a hunk"} (at line ${line}) no longer matches upstream`,
      details,
    };
  }

  return { ...base, kind: "other", message: "git apply failed", details: err.split("\n") };
}

/** Files in the working tree that still contain conflict markers. */
export function filesWithMarkers(cwd: string, files: string[]): string[] {
  const marker = /^(<{7}|>{7})( |$)/m;
  return files.filter((f) => {
    const abs = path.join(cwd, f);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.size > 20 * 1024 * 1024) return false;
      return marker.test(fs.readFileSync(abs, "utf8"));
    } catch {
      return false;
    }
  });
}

/** Paths with unmerged index entries (a merge or apply left unresolved). */
export function unmergedPaths(cwd: string): string[] {
  const out = git(cwd, ["ls-files", "-u", "-z"]);
  return [...new Set(out.split("\0").filter(Boolean).map((l) => l.split("\t")[1]))];
}
