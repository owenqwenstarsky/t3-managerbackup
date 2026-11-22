// Builds the patched checkout into the same self-contained folder upstream
// releases (t3, client/, node_modules/, resource-monitor/, lib/) and puts it
// in dist/. Every step calls upstream's own scripts, in the order their
// release workflow does (.github/workflows/release.yml, release-desktop.yml).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readPatches, sha256 } from "./patches.ts";
import { c, UserError } from "./report.ts";
import { readUpstream, sharedPackageFiles, sync } from "./workspace.ts";
import type { Ctx } from "./workspace.ts";

export interface BuildOptions {
  /** Discard unsaved edits in the checkout instead of refusing. */
  force?: boolean;
}

export interface Toolchain {
  env: NodeJS.ProcessEnv;
  node: string;
  pnpm: string;
}

export const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

/** Windows looks up `pnpm` as pnpm.cmd and so on; elsewhere the name is the file. */
function executableNames(cmd: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32" || path.extname(cmd)) return [cmd];
  const exts = (pathValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return exts.map((ext) => `${cmd}${ext.toLowerCase()}`);
}

/** Windows env keys are case-insensitive, but a copied env object isn't: read PATH as Path too. */
function pathValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const found = Object.keys(env).find((k) => k.toUpperCase() === key);
  return found === undefined ? undefined : env[found];
}

/** Sets PATH, dropping any other spelling (Path) so a child on Windows sees exactly one. */
export function setPath(env: NodeJS.ProcessEnv, value: string): void {
  for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
  env.PATH = value;
}

export function which(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (pathValue(env, "PATH") ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of executableNames(cmd, env)) {
      const p = path.join(dir, name);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        if (fs.statSync(p).isFile()) return p;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

/** Quotes one argument for cmd.exe (our arguments are flags and paths). */
export function cmdQuote(arg: string): string {
  return /^[\w@+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

/**
 * The file and arguments to spawn. On Windows, npm-style shims (pnpm.cmd, vp.cmd) can only run
 * through cmd.exe, so those go through `cmd /d /s /c` with quoted arguments.
 */
export function spawnTarget(cmd: string, args: string[], env: NodeJS.ProcessEnv): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform !== "win32") return { file: cmd, args, verbatim: false };
  const resolved = path.isAbsolute(cmd) ? cmd : (which(cmd, env) ?? cmd);
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args, verbatim: false };
  const line = [resolved, ...args].map(cmdQuote).join(" ");
  return { file: pathValue(env, "COMSPEC") ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

export function capture(cmd: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  const e = env ?? process.env;
  const t = spawnTarget(cmd, args, e);
  const r = spawnSync(t.file, t.args, { env: e, encoding: "utf8", windowsVerbatimArguments: t.verbatim });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/** Runs one build command with live output; a failure names the step and the command. */
export function run(step: string, cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): void {
  console.log(c.dim(`$ ${[cmd, ...args].join(" ")}`));
  const t = spawnTarget(cmd, args, opts.env);
  const r = spawnSync(t.file, t.args, { cwd: opts.cwd, env: opts.env, stdio: "inherit", windowsVerbatimArguments: t.verbatim });
  if (r.error) throw new UserError(`${step}: couldn't run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) {
    throw new UserError(`${step} failed: \`${[cmd, ...args].join(" ")}\` exited with ${r.status ?? r.signal}`, [
      "the output above is upstream's; if a patch caused it, fix the code in .build/t3code, `npm run save`, and build again",
      "if upstream's build changed, update scripts/lib/build.ts to match its release workflow",
    ]);
  }
}

/** The exact Node upstream pins, from this process, mise, or a clear error. */
function nodeBinDir(version: string): string {
  if (process.versions.node === version) return path.dirname(process.execPath);
  const onPath = which("node");
  if (onPath && capture(onPath, ["--version"]).out === `v${version}`) return path.dirname(onPath);
  if (which("mise")) {
    let where = capture("mise", ["where", `node@${version}`]);
    if (!where.ok) {
      console.log(c.dim(`installing Node ${version} with mise (upstream pins it in engines.node)`));
      const install = spawnSync("mise", ["install", `node@${version}`], { stdio: "inherit" });
      if (install.status !== 0) throw new UserError(`\`mise install node@${version}\` failed`);
      where = capture("mise", ["where", `node@${version}`]);
    }
    // mise's Windows Node has node.exe at the top of the install; elsewhere it's in bin/.
    if (where.ok) {
      const dir = where.out.split("\n").pop()!.trim();
      return process.platform === "win32" ? dir : path.join(dir, "bin");
    }
  }
  throw new UserError(`upstream builds its executable with exactly Node ${version}, but this is Node ${process.versions.node}`, [
    `run \`mise exec node@${version} -- npm run build\`, or put Node ${version} on PATH`,
  ]);
}

/** Tools the Linux CLI archive build needs: [command, what provides it]. */
export const CLI_TOOLS: [string, string][] = [
  ["git", "git"],
  ["cargo", "rustup (https://rustup.rs) or the cargo package"],
  ["patchelf", "patchelf"],
  ["pkg-config", "pkg-config"],
  ["ldd", "libc-bin"],
  ["tar", "tar"],
  ["cc", "build-essential"],
];

/** Missing entries of `need`, plus libsecret when pkg-config is among them. */
export function missingTools(need: [string, string][]): string[] {
  const missing: string[] = [];
  for (const [cmd, pkgName] of need) if (!which(cmd)) missing.push(`${cmd} (${pkgName})`);
  if (need.some(([cmd]) => cmd === "pkg-config") && which("pkg-config") && !capture("pkg-config", ["--exists", "libsecret-1"]).ok) {
    missing.push("libsecret-1 headers (libsecret-1-dev)");
  }
  return missing;
}

export interface ToolchainOptions {
  /** Host platforms this build runs on. */
  hosts: NodeJS.Platform[];
  /** Everything that's missing on this host, checked before any download or build. */
  missing: () => string[];
  hint: string[];
}

export function toolchain(ctx: Ctx, opts: ToolchainOptions): Toolchain {
  const pkg = readJson(path.join(ctx.checkout, "package.json"));
  const node: string | undefined = pkg.engines?.node;
  const pnpm: string | undefined = /^pnpm@([^+]+)/.exec(pkg.packageManager ?? "")?.[1];
  if (!node || !/^\d+\.\d+\.\d+$/.test(node)) throw new UserError(`upstream package.json engines.node isn't an exact version (${node}); update build.ts`);
  if (!pnpm) throw new UserError(`upstream package.json packageManager isn't pnpm (${pkg.packageManager}); update build.ts`);
  if (!opts.hosts.includes(process.platform)) throw new UserError(`this build runs on ${opts.hosts.join(" or ")} only (this is ${process.platform})`);
  if (process.arch !== "x64" && process.arch !== "arm64") throw new UserError(`unsupported architecture ${process.arch}`);

  const missing = opts.missing();
  if (missing.length) {
    throw new UserError(`the build needs tools that aren't installed:\n${missing.map((m) => `  ${m}`).join("\n")}`, opts.hint);
  }
  const nodeBin = nodeBinDir(node);
  const tools = path.join(ctx.root, ".build", "tools");
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "true", T3CODE_TELEMETRY_CHANNEL: "dev" };
  setPath(env, [path.join(tools, "node_modules", ".bin"), path.join(ctx.checkout, "node_modules", ".bin"), nodeBin, pathValue(process.env, "PATH")].join(path.delimiter));
  delete env.npm_config_prefix;

  // pnpm at upstream's exact version, installed under .build/tools (Corepack left Node in v25).
  const pnpmPkg = path.join(tools, "node_modules", "pnpm", "package.json");
  if (!fs.existsSync(pnpmPkg) || readJson(pnpmPkg).version !== pnpm) {
    fs.mkdirSync(tools, { recursive: true });
    run("installing pnpm", path.join(nodeBin, process.platform === "win32" ? "npm.cmd" : "npm"), ["install", "--prefix", tools, "--no-save", "--no-audit", "--no-fund", "--loglevel=error", `pnpm@${pnpm}`], { cwd: tools, env });
  }

  return { env, node, pnpm };
}

/** Digest of the pin, patches and shared package inputs: every shipped source affects the build stamp. */
export function patchesDigest(ctx: Ctx): { sha: string; count: number } {
  const { patches } = readPatches(ctx.patchesDir);
  const shared = sharedPackageFiles(ctx).map((rel) => `${rel}\0${sha256(fs.readFileSync(path.join(ctx.packagesDir, rel)))}\n`).join("");
  const h = `${shared}${readUpstream(ctx).commit}\n${patches.map((p) => `${p.rel}\0${sha256(fs.readFileSync(p.file))}\n`).join("")}`;
  return { sha: sha256(h), count: patches.length };
}

const RESTORE_HINT = ["run `npm run sync -- --force` before `npm run save`, or save would keep the build's version stamp"];

/** Removes the scratch folder and puts the checkout back to pin + patches (the version stamp edits tracked files). */
function restoreCheckout(ctx: Ctx, scratch: string): void {
  try {
    fs.rmSync(scratch, { recursive: true, force: true });
  } catch (e) {
    console.warn(c.yellow(`warning: couldn't remove ${scratch}: ${(e as Error).message}`));
  }
  let restored: boolean;
  try {
    restored = sync({ ...ctx, log: () => {} }, { force: true });
  } catch (e) {
    throw new UserError(`couldn't put .build/t3code back to the pin plus patches after the build: ${(e as Error).message}`, RESTORE_HINT);
  }
  if (!restored) throw new UserError("couldn't put .build/t3code back to the pin plus patches after the build: the patches no longer apply", RESTORE_HINT);
}

/**
 * Runs a build, then restores the checkout. A failed restore after a failed build is only a
 * warning, so the build's own error is the one reported.
 */
export function withCheckoutRestored<T>(ctx: Ctx, scratch: string, body: () => T): T {
  let result: T;
  try {
    result = body();
  } catch (error) {
    try {
      restoreCheckout(ctx, scratch);
    } catch (cleanup) {
      const hint = cleanup instanceof UserError ? cleanup.hint.map((h) => `\n  ${h}`).join("") : "";
      console.warn(c.yellow(`\nwarning: ${(cleanup as Error).message}${hint}`));
    }
    throw error;
  }
  restoreCheckout(ctx, scratch);
  return result;
}

export interface BuildStamp {
  sha: string;
  count: number;
  builtAt: string;
}

/**
 * Steps 1-3 of every build: dependencies, the release version stamp, and the JS bundles.
 * The server and web bundles get the patch digest and build time (T3M_PATCHES_SHA256,
 * T3M_BUILT_AT), so a client can tell it is older than the server it talks to even when
 * both report the same upstream version. Returns them for t3m-build.json.
 */
export function buildJs(ctx: Ctx, tc: Toolchain, version: string, step: (title: string) => void): BuildStamp {
  const cwd = ctx.checkout;
  const stamp = { ...patchesDigest(ctx), builtAt: new Date().toISOString() };
  tc.env.T3M_PATCHES_SHA256 = stamp.sha;
  tc.env.T3M_BUILT_AT = stamp.builtAt;
  // Same order as upstream's release: install first, since the stamp script imports workspace packages.
  step("installing dependencies");
  run("pnpm install", "pnpm", ["install", "--frozen-lockfile"], { cwd, env: tc.env });

  if (fs.existsSync(path.join(cwd, "packages/t3m-boards-core/package.json"))) {
    run("shared board domain", "pnpm", ["--filter", "@t3m/boards-core", "--filter", "@t3m/boards-ui", "build"], { cwd, env: tc.env });
  }

  step("stamping the release version");
  run("version stamp", "node", ["scripts/update-release-package-versions.ts", version], { cwd, env: tc.env });

  step("building the server, web client and bundles");
  const scripts = readJson(path.join(cwd, "package.json")).scripts ?? {};
  const bundleScript = scripts["build:desktop:bundle"] ? "build:desktop:bundle" : "build:desktop";
  run("JS build", "vp", ["run", bundleScript], { cwd, env: tc.env });
  return stamp;
}

/** Steps 4-7: the Linux self-contained CLI archive, after buildJs. Returns the .tar.gz path. */
export function buildCliArchive(ctx: Ctx, tc: Toolchain, version: string, scratch: string, step: (title: string) => void): string {
  const cwd = ctx.checkout;
  const key = `linux-${process.arch}`;
  const releaseDir = path.join(ctx.root, ".build", "release");

  step("building the resource monitor");
  run("resource monitor", "cargo", ["build", "--locked", "--release", "--manifest-path", "native/resource-monitor/Cargo.toml"], { cwd, env: tc.env });
  const monitorDir = path.join(scratch, "resource-monitor", key);
  fs.mkdirSync(monitorDir, { recursive: true });
  fs.copyFileSync(path.join(cwd, "native/resource-monitor/target/release/t3-resource-monitor"), path.join(monitorDir, "t3-resource-monitor"));
  fs.chmodSync(path.join(monitorDir, "t3-resource-monitor"), 0o755);

  step("branding the web client");
  if (fs.existsSync(path.join(cwd, "scripts/apply-web-brand-assets.ts"))) {
    run("web branding", "node", ["scripts/apply-web-brand-assets.ts", "production", "apps/server/dist/client"], { cwd, env: tc.env });
  }

  step("building the single executable");
  run("build-exe", "node", ["apps/server/scripts/cli.ts", "build-exe", "--verbose"], { cwd, env: tc.env });

  step("packaging the CLI archive");
  fs.rmSync(releaseDir, { recursive: true, force: true });
  run("CLI archive", "node", [
    "scripts/build-cli-archive.ts",
    "--platform", "linux",
    "--arch", process.arch,
    "--version", version,
    "--resource-monitor-dir", path.join(scratch, "resource-monitor"),
    "--output-dir", releaseDir,
  ], { cwd, env: tc.env });

  const archive = fs.readdirSync(releaseDir).find((f) => f.endsWith(".tar.gz"));
  if (!archive) throw new UserError(`build-cli-archive.ts finished but ${releaseDir} has no .tar.gz`);
  return path.join(releaseDir, archive);
}

/** Numbered step headers: `[n/total] title`. */
export function stepper(total: number): (title: string) => void {
  let n = 0;
  return (title) => console.log(c.cyan(c.bold(`\n[${++n}/${total}] ${title}`)));
}

/** sync, then upstream's build, then dist/. Returns false when sync reported a failure. */
export function build(ctx: Ctx, opts: BuildOptions = {}): boolean {
  const started = Date.now();
  if (!sync(ctx, { force: opts.force })) return false;
  const up = readUpstream(ctx);
  const tc = toolchain(ctx, {
    hosts: ["linux"],
    missing: () => missingTools(CLI_TOOLS),
    hint: ["the t3-env Dockerfile's t3code stage installs all of them; build there, or in a cloud sandbox"],
  });
  const version = typeof up.version === "string" && up.version ? up.version : readJson(path.join(ctx.checkout, "apps/server/package.json")).version;
  const key = `linux-${process.arch}`;
  console.log(c.bold(`\nbuilding T3 Code ${version} (${up.commit.slice(0, 12)}) for ${key} with Node ${tc.node}, pnpm ${tc.pnpm}`));
  const step = stepper(7);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-build-"));
  return withCheckoutRestored(ctx, scratch, () => {
    const digest = buildJs(ctx, tc, version, step);
    const archive = buildCliArchive(ctx, tc, version, scratch, step);
    const dist = path.join(ctx.root, "dist");
    fs.rmSync(dist, { recursive: true, force: true });
    fs.mkdirSync(dist);
    run("extract", "tar", ["-xzf", archive, "-C", dist, "--strip-components=1"], { cwd: ctx.root, env: tc.env });
    const smoke = capture(path.join(dist, "t3"), ["--version"]);
    if (!smoke.ok) throw new UserError(`dist/t3 --version failed:\n${smoke.out}`);
    const info = {
      version,
      upstreamRepo: up.repo,
      upstreamCommit: up.commit,
      patchCount: digest.count,
      patchesSha256: digest.sha,
      platform: key,
      node: tc.node,
      builtAt: digest.builtAt,
    };
    fs.writeFileSync(path.join(dist, "t3m-build.json"), `${JSON.stringify(info, null, 2)}\n`);
    const mins = ((Date.now() - started) / 60000).toFixed(1);
    console.log(`\n${c.green("✓")} dist/ holds T3 Code ${smoke.out} (${up.commit.slice(0, 12)} + ${digest.count} patch${digest.count === 1 ? "" : "es"}), built in ${mins} min`);
    return true;
  });
}
