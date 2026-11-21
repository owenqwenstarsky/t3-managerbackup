// The commands that move between the patch tree and the upstream checkout:
// sync, save, status, check and upgrade.
import fs from "node:fs";
import path from "node:path";

import { applyAll, applyThreeWay, checkEach, filesWithMarkers, recentCommits, unmergedPaths } from "./apply.ts";
import type { ApplyTarget } from "./apply.ts";
import { git, gitBuf, gitLive, gitRaw, isCommit, SHA_RE } from "./git.ts";
import {
  diffIndex,
  diffWorkingTree,
  digestDiffs,
  ignoredByIndex,
  ignoredSourceFiles,
  leadingComments,
  preambleText,
  readPatches,
  withTempIndex,
  writePatches,
} from "./patches.ts";
import type { PatchFile } from "./patches.ts";
import { c, FIX_APPLY, formatProblems, UserError } from "./report.ts";

export interface Ctx {
  /** The t3code project directory (holds upstream.json and patches/). */
  root: string;
  patchesDir: string;
  /** Shared frontend sources supplied by the repo or the image's named build context. */
  packagesDir: string;
  /** The upstream checkout, .build/t3code. */
  checkout: string;
  upstreamFile: string;
  log: (line: string) => void;
}

export function makeCtx(root: string, log: (line: string) => void = (l) => console.log(l)): Ctx {
  return {
    root,
    patchesDir: path.join(root, "patches"),
    packagesDir: process.env.T3M_PACKAGES_DIR ?? path.resolve(root, "../../../packages"),
    checkout: path.join(root, ".build", "t3code"),
    upstreamFile: path.join(root, "upstream.json"),
    log,
  };
}

export interface Upstream {
  repo: string;
  commit: string;
  [key: string]: unknown;
}

export function readUpstream(ctx: Ctx): Upstream {
  let up: Upstream;
  try {
    up = JSON.parse(fs.readFileSync(ctx.upstreamFile, "utf8"));
  } catch (e) {
    throw new UserError(`can't read ${ctx.upstreamFile}: ${(e as Error).message}`);
  }
  if (typeof up.repo !== "string" || !up.repo) throw new UserError(`upstream.json: "repo" must be the upstream git URL`);
  if (typeof up.commit !== "string" || !SHA_RE.test(up.commit)) {
    throw new UserError(`upstream.json: "commit" must be a full 40-character commit sha (got ${JSON.stringify(up.commit)})`, [
      "use `npm run upgrade -- <branch|tag|sha>` to move the pin",
    ]);
  }
  return up;
}

function writeUpstream(ctx: Ctx, up: Upstream): void {
  fs.writeFileSync(ctx.upstreamFile, `${JSON.stringify(up, null, 2)}\n`);
}

// --- checkout state -----------------------------------------------------------

/** What the checkout held right after the last sync/save/upgrade, to detect unsaved edits. */
interface State {
  pin: string;
  /** sha256 of each path's diff against the pin. */
  diffs: Record<string, string>;
  /** Patches an upgrade couldn't apply at all; `save` won't silently drop them. */
  failed: string[];
  /** A plain sync failed and applied nothing: saving now would delete every patch. */
  unpatched?: boolean;
}

const stateFile = (ctx: Ctx) => path.join(ctx.checkout, ".git", "t3m-state.json");

function readState(ctx: Ctx): State | null {
  try {
    return JSON.parse(fs.readFileSync(stateFile(ctx), "utf8"));
  } catch {
    return null;
  }
}

function writeState(ctx: Ctx, state: State): void {
  fs.writeFileSync(stateFile(ctx), `${JSON.stringify(state, null, 2)}\n`);
}

function recordState(ctx: Ctx, pin: string, failed: string[] = [], unpatched = false): void {
  writeState(ctx, { pin, diffs: digestDiffs(diffWorkingTree(ctx.checkout, pin)), failed, ...(unpatched ? { unpatched } : {}) });
}

const hasCheckout = (ctx: Ctx) => fs.existsSync(path.join(ctx.checkout, ".git"));

// --- fetching -------------------------------------------------------------------

/** Creates the checkout as a blobless partial clone (blobs are fetched on demand). */
function ensureRepo(ctx: Ctx, up: Upstream): void {
  if (!hasCheckout(ctx)) {
    ctx.log(c.dim(`creating ${path.relative(ctx.root, ctx.checkout)} (blobless clone of ${up.repo})`));
    fs.mkdirSync(ctx.checkout, { recursive: true });
    git(ctx.checkout, ["init", "-q"]);
    git(ctx.checkout, ["remote", "add", "origin", up.repo]);
    git(ctx.checkout, ["config", "remote.origin.promisor", "true"]);
    git(ctx.checkout, ["config", "remote.origin.partialclonefilter", "blob:none"]);
    git(ctx.checkout, ["config", "remote.origin.tagOpt", "--no-tags"]);
  } else if (git(ctx.checkout, ["remote", "get-url", "origin"]) !== up.repo) {
    git(ctx.checkout, ["remote", "set-url", "origin", up.repo]);
  }
}

function fetch(ctx: Ctx, ref: string): void {
  gitLive(ctx.checkout, ["fetch", "--quiet", "--filter=blob:none", "origin", ref]);
}

/** Makes sure the commit exists locally, fetching it by sha. */
function ensureCommit(ctx: Ctx, sha: string): void {
  if (isCommit(ctx.checkout, sha)) return;
  ctx.log(c.dim(`fetching ${sha.slice(0, 12)} from origin`));
  try {
    fetch(ctx, sha);
  } catch {
    // Servers that refuse fetch-by-sha: fetch all branches and tags instead.
    gitLive(ctx.checkout, ["fetch", "--quiet", "--filter=blob:none", "origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"]);
  }
  if (!isCommit(ctx.checkout, sha)) throw new UserError(`commit ${sha} isn't in ${readUpstream(ctx).repo}`);
}

/** Fetches a branch, tag or sha and returns the commit sha. */
function resolveRef(ctx: Ctx, ref: string): string {
  if (SHA_RE.test(ref)) {
    ensureCommit(ctx, ref);
    return ref;
  }
  ctx.log(c.dim(`fetching ${ref} from origin`));
  try {
    fetch(ctx, ref);
  } catch (e) {
    throw new UserError(`can't fetch \`${ref}\` from origin: ${(e as Error).message}`);
  }
  return git(ctx.checkout, ["rev-parse", "FETCH_HEAD^{commit}"]);
}

/** Puts the checkout on the pin with no local changes (ignored files such as node_modules stay). */
function resetTo(ctx: Ctx, sha: string): void {
  gitLive(ctx.checkout, ["checkout", "--quiet", "--detach", "--force", sha]);
  git(ctx.checkout, ["reset", "--quiet", "--hard", sha]);
  git(ctx.checkout, ["clean", "-fdq"]);
}

// --- unsaved edits ----------------------------------------------------------------

function unsavedEdits(ctx: Ctx): string[] {
  const state = readState(ctx);
  if (!hasCheckout(ctx) || gitRaw(ctx.checkout, ["rev-parse", "--verify", "-q", "HEAD"]).code !== 0) return [];
  const pin = state?.pin ?? git(ctx.checkout, ["rev-parse", "HEAD"]);
  const now = digestDiffs(diffWorkingTree(ctx.checkout, pin));
  // Without a state file, compare against patches/ itself.
  const before = state?.diffs ?? digestDiffs(new Map(readPatches(ctx.patchesDir).patches.map((p) => [p.path, p.diff])));
  const paths = new Set([...Object.keys(now), ...Object.keys(before)]);
  return [...paths].filter((p) => now[p] !== before[p]).sort();
}

function refuseUnsaved(ctx: Ctx, action: string): void {
  const edits = unsavedEdits(ctx);
  if (edits.length === 0) return;
  const list = edits.slice(0, 20).map((p) => `  ${p}`);
  if (edits.length > 20) list.push(`  … and ${edits.length - 20} more`);
  throw new UserError(
    `.build/t3code has unsaved edits in ${edits.length} file${edits.length === 1 ? "" : "s"}; ${action} would discard them:\n${list.join("\n")}`,
    ["`npm run save` writes them to patches/", "or pass `--force` to throw them away"],
  );
}

function requireValidPatches(ctx: Ctx): PatchFile[] {
  const { patches, problems } = readPatches(ctx.patchesDir);
  if (problems.length) {
    throw new UserError(
      formatProblems("patches/ has invalid files", problems, [
        "fix or delete the files listed above (each must be one `git diff` for the path it is stored at)",
        "after a branch merge left a .patch conflicted: keep one side's file, `npm run sync`, redo the other side's change in the checkout, then `npm run save`",
      ]),
    );
  }
  return patches;
}

/** Shared sources are inputs, never upstream changes. Keep dependencies/build output local. */
export function sharedPackageFiles(ctx: Ctx): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string) => {
    if (!fs.existsSync(dir)) return;
    // The build digest must not depend on the desktop or image builder's locale.
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (["node_modules", "dist", "coverage", ".git"].includes(entry.name)) continue;
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) files.push(rel);
    }
  };
  for (const name of ["boards-core", "boards-ui"]) walk(path.join(ctx.packagesDir, name), name);
  return files;
}

export function syncSharedPackages(ctx: Ctx): void {
  const exclude = path.join(ctx.checkout, ".git/info/exclude");
  const before = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  const rules = ["/packages/t3m-boards-core/", "/packages/t3m-boards-ui/"];
  const missing = rules.filter((rule) => !before.split("\n").includes(rule));
  if (missing.length) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${before.endsWith("\n") || !before ? "" : "\n"}${missing.join("\n")}\n`);
  }
  for (const name of ["boards-core", "boards-ui"]) {
    const source = path.join(ctx.packagesDir, name);
    if (!fs.existsSync(source)) continue; // Patch-script fixtures don't need the UI workspace.
    const dest = path.join(ctx.checkout, "packages", `t3m-${name}`);
    const wanted = new Set(sharedPackageFiles(ctx).filter((p) => p.startsWith(`${name}/`)).map((p) => p.slice(name.length + 1)));
    const clean = (dir: string, prefix = "") => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", "dist", "coverage"].includes(entry.name)) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) clean(target, rel);
        else if (!wanted.has(rel)) fs.rmSync(target);
      }
    };
    clean(dest);
    for (const rel of wanted) {
      const target = path.join(dest, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(source, rel), target);
    }
  }
}

// --- commands -----------------------------------------------------------------------

export interface SyncOptions {
  force?: boolean;
  threeWay?: boolean;
}

/** Resets the checkout to the pin and applies every patch. Returns false on failure (already reported). */
export function sync(ctx: Ctx, opts: SyncOptions = {}): boolean {
  const up = readUpstream(ctx);
  const patches = requireValidPatches(ctx);
  ensureRepo(ctx, up);
  ensureCommit(ctx, up.commit);
  syncSharedPackages(ctx);
  if (!opts.force) refuseUnsaved(ctx, "sync");
  resetTo(ctx, up.commit);
  const t: ApplyTarget = { cwd: ctx.checkout, pin: up.commit };

  if (opts.threeWay) {
    const res = applyThreeWay(t, patches);
    recordState(ctx, up.commit, res.failed.map((p) => p.path!));
    return reportThreeWay(ctx, t, res, "sync");
  }

  const problems = checkEach(t, patches);
  if (problems.length) {
    recordState(ctx, up.commit, [], true);
    ctx.log(formatProblems(`Patches don't apply to ${up.commit.slice(0, 12)}; the checkout was left unpatched`, problems, FIX_APPLY));
    return false;
  }
  applyAll(t, patches);
  recordState(ctx, up.commit);
  ctx.log(`${c.green("✓")} .build/t3code is at ${up.commit.slice(0, 12)} with ${patches.length} patch${patches.length === 1 ? "" : "es"} applied`);
  return true;
}

function reportThreeWay(ctx: Ctx, t: ApplyTarget, res: ReturnType<typeof applyThreeWay>, action: string): boolean {
  ctx.log(`${c.green("✓")} ${res.clean.length} patch${res.clean.length === 1 ? "" : "es"} applied cleanly`);
  if (res.conflicted.length) {
    ctx.log(c.yellow(c.bold(`\n! ${res.conflicted.length} file${res.conflicted.length === 1 ? "" : "s"} merged with conflict markers:`)));
    for (const p of res.conflicted) {
      ctx.log(`  ${c.bold(`.build/t3code/${p}`)}`);
      for (const commit of recentCommits(t, p)) ctx.log(c.dim(`      ${commit}`));
    }
  }
  if (res.failed.length) ctx.log(`\n${formatProblems("Patches that couldn't be applied at all", res.failed)}`);
  if (!res.conflicted.length && !res.failed.length) return true;
  ctx.log(c.bold("\nNext:"));
  if (res.conflicted.length) ctx.log("  - resolve the <<<<<<< / >>>>>>> markers in the files above, keeping both upstream's change and ours");
  if (res.failed.length) {
    ctx.log("  - redo each failed patch's change by hand in the checkout (the patch file still has it), or drop it");
    ctx.log("    on purpose with `npm run save -- --drop-failed`");
  }
  ctx.log("  - `npm run save`, then `npm run check`");
  if (action === "upgrade") ctx.log("  - commit upstream.json and patches/ together");
  return false;
}

export interface SaveOptions {
  dropFailed?: boolean;
}

/** Regenerates patches/ from the checkout. */
export function save(ctx: Ctx, opts: SaveOptions = {}): boolean {
  const up = readUpstream(ctx);
  const state = readState(ctx);
  if (!hasCheckout(ctx) || !state) throw new UserError("there's no synced checkout to save from", ["run `npm run sync` first"]);
  if (state.pin !== up.commit) {
    throw new UserError(`.build/t3code is based on ${state.pin.slice(0, 12)}, but upstream.json pins ${up.commit.slice(0, 12)}`, [
      "`npm run sync` to move to the pinned commit (or `npm run upgrade` to change the pin)",
    ]);
  }
  if (state.unpatched) {
    throw new UserError("the last sync failed, so the checkout has none of the patches applied; saving now would delete them all", [
      "`npm run sync -- --3way` applies them with conflict markers where needed; resolve those, then save",
    ]);
  }
  const unmerged = unmergedPaths(ctx.checkout);
  if (unmerged.length) {
    throw new UserError(`the checkout's index has unmerged files:\n${unmerged.map((p) => `  ${p}`).join("\n")}`, [
      "resolve them, then `git -C .build/t3code add <file>` (or `git reset`), then save again",
    ]);
  }
  const ignored = ignoredSourceFiles(ctx.checkout);
  if (ignored.length) {
    throw new UserError(`upstream's .gitignore matches these new files, so save would leave them out of patches/:\n${ignored.map((p) => `  .build/t3code/${p}`).join("\n")}`, [
      "delete the ones that aren't part of the change",
      "to keep one, un-ignore it (`!path`) in the .gitignore that matches it; `git -C .build/t3code check-ignore -v <path>` names that file and line",
    ]);
  }
  const diffs = diffWorkingTree(ctx.checkout, up.commit);
  const markers = filesWithMarkers(ctx.checkout, [...diffs.keys()]);
  if (markers.length) {
    throw new UserError(`conflict markers are still in:\n${markers.map((p) => `  .build/t3code/${p}`).join("\n")}`, [
      "resolve every <<<<<<< / ======= / >>>>>>> block, then save again",
    ]);
  }
  const lost = state.failed.filter((p) => !diffs.has(p));
  if (lost.length && !opts.dropFailed) {
    throw new UserError(
      `these patches failed to apply and their change isn't in the checkout, so saving would delete them:\n${lost.map((p) => `  patches/${p}.patch`).join("\n")}`,
      ["redo the change in the checkout (read the old patch for what it did), then save again", "or `npm run save -- --drop-failed` to delete them on purpose"],
    );
  }

  const { patches, problems } = readPatches(ctx.patchesDir);
  const stray = problems.filter((p) => p.kind === "stray-file");
  if (stray.length) throw new UserError(formatProblems("patches/ has files that aren't patches", stray, ["move or delete them, then save again"]));
  // The checkout is the source of truth: broken .patch files are replaced or removed, keeping
  // their `#` preamble for the path they change.
  const recovered = new Map<string, string>();
  for (const p of problems) {
    const file = path.join(ctx.patchesDir, ...p.rel.split("/"));
    const preamble = fs.existsSync(file) ? leadingComments(fs.readFileSync(file)) : "";
    if (preamble && p.path && !recovered.has(p.path)) recovered.set(p.path, preamble);
    fs.rmSync(file, { force: true });
  }

  const res = writePatches(ctx.patchesDir, diffs, patches, recovered);
  writeState(ctx, { pin: up.commit, diffs: digestDiffs(diffs), failed: [] });
  const list = (label: string, paths: string[], color: (s: string) => string) => {
    if (paths.length) ctx.log(`${color(label)}\n${paths.map((p) => `  patches/${p}.patch`).join("\n")}`);
  };
  list("added", res.added, c.green);
  list("updated", res.updated, c.yellow);
  list("removed", [...res.removed, ...problems.map((p) => p.rel.replace(/\.patch$/, ""))], c.red);
  const changed = res.added.length + res.updated.length + res.removed.length + problems.length;
  ctx.log(`${c.green("✓")} ${diffs.size} patch${diffs.size === 1 ? "" : "es"} (${changed ? `${changed} changed` : "no changes"})`);
  return true;
}

/** Lists unsaved edits and differences between the checkout and patches/. */
export function status(ctx: Ctx): boolean {
  const up = readUpstream(ctx);
  ctx.log(`pinned upstream: ${up.commit} (${up.repo})`);
  const state = readState(ctx);
  if (!hasCheckout(ctx) || !state) {
    ctx.log("checkout: not synced (run `npm run sync`)");
    return true;
  }
  ctx.log(`checkout:        ${state.pin}${state.pin === up.commit ? "" : c.yellow("  (differs from the pin; run `npm run sync`)")}`);
  const { patches, problems } = readPatches(ctx.patchesDir);
  if (problems.length) ctx.log(formatProblems("patches/ has invalid files", problems));
  const tree = diffWorkingTree(ctx.checkout, state.pin);
  const saved = new Map(patches.map((p) => [p.path, p.diff]));
  const rows: { path: string; line: string }[] = [];
  for (const [p, d] of tree) {
    const s = saved.get(p);
    if (!s) rows.push({ path: p, line: `  ${c.green("new     ")} ${p}` });
    else if (!s.equals(d)) rows.push({ path: p, line: `  ${c.yellow("modified")} ${p}` });
  }
  for (const p of saved.keys()) {
    if (!tree.has(p)) rows.push({ path: p, line: `  ${c.red("missing ")} ${p}  ${c.dim("(patch not applied in the checkout)")}` });
  }
  if (rows.length) {
    ctx.log(`\nthe checkout differs from patches/ (\`npm run save\` to keep the checkout, \`npm run sync -- --force\` to reset it):`);
    rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).forEach((r) => ctx.log(r.line));
  } else ctx.log(`\n${c.green("✓")} checkout and patches/ match (${patches.length} patch${patches.length === 1 ? "" : "es"})`);
  const markers = filesWithMarkers(ctx.checkout, [...tree.keys()]);
  if (markers.length) ctx.log(c.yellow(`\nconflict markers in:\n${markers.map((p) => `  ${p}`).join("\n")}`));
  if (state.unpatched) ctx.log(c.yellow("\nthe last sync failed and applied no patches; run `npm run sync -- --3way`"));
  if (state.failed.length) ctx.log(c.yellow(`\nunresolved failed patches:\n${state.failed.map((p) => `  ${p}`).join("\n")}`));
  const ignored = ignoredSourceFiles(ctx.checkout);
  if (ignored.length) {
    ctx.log(c.yellow(`\nupstream's .gitignore matches these new files; \`npm run save\` refuses until they're deleted or un-ignored:\n${ignored.map((p) => `  ${p}`).join("\n")}`));
  }
  return true;
}

/**
 * Applies every patch to a scratch index at the pin (no working tree is
 * touched) and checks each one is exactly what `save` would write.
 */
export function check(ctx: Ctx): boolean {
  const up = readUpstream(ctx);
  ensureRepo(ctx, up);
  ensureCommit(ctx, up.commit);
  const { patches, problems } = readPatches(ctx.patchesDir);
  for (const p of patches) {
    if (preambleText(p.preamble)) continue;
    problems.push({
      kind: "no-preamble",
      rel: p.rel,
      path: p.path,
      message: "has no `#` preamble saying why we patch this file",
      details: ["add a line such as `# Why: <reason>` above `diff --git`; `npm run save` keeps it"],
    });
  }
  withTempIndex(null, (indexFile) => {
    gitBuf(ctx.checkout, ["read-tree", up.commit], { env: { GIT_INDEX_FILE: indexFile } });
    const t: ApplyTarget = { cwd: ctx.checkout, pin: up.commit, indexFile };
    const applyProblems = checkEach(t, patches);
    problems.push(...applyProblems);
    if (applyProblems.length) return;
    applyAll(t, patches);
    // Sync writes added files untracked, and `save` skips ignored ones, so it would drop these.
    const added = patches.filter((p) => p.meta.kind === "add");
    const ignored = new Set(ignoredByIndex(ctx.checkout, indexFile, added.map((p) => p.path)));
    for (const p of added) {
      if (!ignored.has(p.path)) continue;
      problems.push({
        kind: "ignored",
        rel: p.rel,
        path: p.path,
        message: "adds a file upstream's .gitignore ignores, so the next `npm run save` would delete this patch",
        details: ["move the file, or un-ignore it (`!path`) in the matching .gitignore in the checkout, then `npm run save`"],
      });
    }
    const diffs = diffIndex(ctx.checkout, indexFile, up.commit);
    for (const p of patches) {
      if (diffs.get(p.path)?.equals(p.diff)) continue;
      problems.push({
        kind: "not-normalized",
        rel: p.rel,
        path: p.path,
        message: "applies, but isn't byte-for-byte what `npm run save` produces (hand-edited, or written against another commit)",
        details: ["`npm run sync && npm run save` rewrites it"],
      });
    }
  });
  if (problems.length) {
    const fixes = problems.some((p) => p.kind === "hunk" || p.kind === "target-missing" || p.kind === "target-exists") ? FIX_APPLY : [];
    ctx.log(formatProblems(`patches/ doesn't check out against ${up.commit.slice(0, 12)}`, problems, fixes));
    return false;
  }
  ctx.log(`${c.green("✓")} all ${patches.length} patch${patches.length === 1 ? "" : "es"} apply cleanly to ${up.commit.slice(0, 12)} and are normalized`);
  return true;
}

export interface UpgradeOptions {
  force?: boolean;
}

/** Moves the pin to `ref` and re-applies the patches with 3-way merges. */
export function upgrade(ctx: Ctx, ref: string, opts: UpgradeOptions = {}): boolean {
  if (!ref) throw new UserError("usage: npm run upgrade -- <branch|tag|sha>");
  const up = readUpstream(ctx);
  const patches = requireValidPatches(ctx);
  ensureRepo(ctx, up);
  ensureCommit(ctx, up.commit);
  syncSharedPackages(ctx);
  if (!opts.force) refuseUnsaved(ctx, "upgrade");
  const sha = resolveRef(ctx, ref);
  if (sha === up.commit) {
    ctx.log(`already pinned to ${sha.slice(0, 12)} (${ref})`);
    return true;
  }
  const behind = gitRaw(ctx.checkout, ["rev-list", "--count", `${up.commit}..${sha}`]).stdout.toString().trim();
  ctx.log(`upgrading ${up.commit.slice(0, 12)} → ${sha.slice(0, 12)} (${ref}${behind ? `, ${behind} upstream commits` : ""})`);
  writeUpstream(ctx, { ...up, commit: sha });
  resetTo(ctx, sha);
  const t: ApplyTarget = { cwd: ctx.checkout, pin: sha, prevPin: up.commit };
  const res = applyThreeWay(t, patches);
  recordState(ctx, sha, res.failed.map((p) => p.path!));
  const ok = reportThreeWay(ctx, t, res, "upgrade");
  if (!ok) return false;
  ctx.log("every patch applied; regenerating patches/ against the new pin");
  save(ctx);
  ctx.log("next: `npm run check`, `npm run build`, then commit upstream.json and patches/ together");
  return true;
}
