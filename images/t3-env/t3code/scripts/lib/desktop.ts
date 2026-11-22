// Builds the patched checkout into T3 Manager desktop installers (dist-desktop/<platform>-<arch>/).
// Runs upstream's own steps in their release order (.github/workflows/release.yml build_bundle,
// then release-desktop.yml "Build desktop artifact"), unsigned and with no electron-updater feed.
// The app updates itself instead by rebuilding from the repo (T3ManagerUpdates.ts in the patches).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCliArchive, buildJs, capture, CLI_TOOLS, missingTools, readJson, run, stepper, toolchain, which, withCheckoutRestored } from "./build.ts";
import { sha256 } from "./patches.ts";
import { c, UserError } from "./report.ts";
import { readUpstream, sync } from "./workspace.ts";
import type { Ctx } from "./workspace.ts";

export type DesktopPlatform = "linux" | "win" | "mac";
export type DesktopArch = "x64" | "arm64";

export interface DesktopOptions {
  platform: DesktopPlatform;
  arch: DesktopArch;
  /** Discard unsaved edits in the checkout instead of refusing. */
  force: boolean;
  /** Bake in upstream's public T3 Connect config (Clerk + relay), like official builds. */
  cloud: boolean;
}

export interface Host {
  platform: NodeJS.Platform;
  arch: string;
}

/** Must match DESKTOP_APP_ID in patches/scripts/build-desktop-artifact.ts.patch. */
export const APP_ID = "com.bloxblast.t3manager";
export const PRODUCT_NAME = "T3 Manager";
export const DEB_PACKAGE = "t3manager";

/** Where the app's updater clones from and which branch it follows (override with the env vars). */
export const DEFAULT_UPDATE_REPO = "https://git.taile67276.ts.net/BloxBlast/t3-manager.git";
export const DEFAULT_UPDATE_BRANCH = "master";

const PLATFORMS: readonly DesktopPlatform[] = ["linux", "win", "mac"];
const ARCHES: readonly DesktopArch[] = ["x64", "arm64"];

export const DESKTOP_USAGE = "usage: npm run build:desktop [-- --platform linux|win|mac] [--arch x64|arm64] [--no-cloud] [--force]";

/** Parses `build-desktop` options; defaults come from the host, and impossible combinations fail here. */
export function parseDesktopArgs(argv: string[], host: Host): DesktopOptions {
  let platform: string | undefined;
  let arch: string | undefined;
  let force = false;
  let cloud = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = (): string => {
      if (eq !== -1) return arg.slice(eq + 1);
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new UserError(`${name} needs a value\n\n${DESKTOP_USAGE}`);
      return next;
    };
    if (name === "--platform") platform = value();
    else if (name === "--arch") arch = value();
    else if (arg === "--force") force = true;
    else if (arg === "--no-cloud") cloud = false;
    else throw new UserError(`unknown option for build-desktop: ${arg}\n\n${DESKTOP_USAGE}`);
  }

  if (host.platform !== "linux" && host.platform !== "darwin" && host.platform !== "win32") {
    throw new UserError(`desktop builds run on Linux (linux, win), Windows (win) or macOS (mac), not ${host.platform}`);
  }
  const hostArch = host.arch as DesktopArch;
  if (!ARCHES.includes(hostArch)) throw new UserError(`unsupported host architecture ${host.arch}`);
  platform ??= host.platform === "darwin" ? "mac" : host.platform === "win32" ? "win" : "linux";
  arch ??= hostArch;
  if (!PLATFORMS.includes(platform as DesktopPlatform)) throw new UserError(`--platform must be linux, win or mac (got ${platform})`);
  if (!ARCHES.includes(arch as DesktopArch)) throw new UserError(`--arch must be x64 or arm64 (got ${arch})`);

  if (platform === "mac" && host.platform !== "darwin") {
    throw new UserError("macOS builds need a Mac", ["run `npm run build:desktop` on a Mac (Node 24+, Rust, Xcode command line tools)"]);
  }
  if (platform !== "mac" && host.platform === "darwin") {
    throw new UserError(`${platform} builds run on Linux; a Mac builds only --platform mac`);
  }
  if (host.platform === "win32" && platform !== "win") {
    throw new UserError(`Windows builds only --platform win (asked for ${platform})`);
  }
  if (host.platform === "win32" && arch !== hostArch) {
    throw new UserError(`a ${hostArch} Windows host builds ${hostArch} only (asked for ${arch})`, ["native modules are compiled for the host"]);
  }
  if (host.platform === "linux" && arch !== hostArch) {
    throw new UserError(`a ${hostArch} Linux host builds ${hostArch} only (asked for ${arch})`, [
      "native modules are compiled for the host, and Windows embeds the Linux CLI archive of the same architecture",
      `build ${arch} on a ${arch} Linux machine`,
    ]);
  }
  return { platform: platform as DesktopPlatform, arch: arch as DesktopArch, force, cloud };
}

export interface DesktopTarget {
  /** electron-builder target passed to build-desktop-artifact.ts (AppImage also makes a .deb, dmg a .zip). */
  target: "AppImage" | "nsis" | "dmg";
  rustTarget: string;
  /** Windows embeds the Linux CLI archive as its WSL runtime. */
  needsCliArchive: boolean;
  /** Installer extensions that must be in the output. */
  artifacts: string[];
}

/**
 * `hostPlatform` matters only for win: cross-built from Linux it embeds the Linux CLI archive as
 * its WSL runtime; built on Windows it leaves that out (upstream treats it as optional, and the
 * T3 Manager app never runs a local environment, WSL or not).
 */
export function desktopTarget(platform: DesktopPlatform, arch: DesktopArch, hostPlatform: NodeJS.Platform = "linux"): DesktopTarget {
  const cpu = arch === "x64" ? "x86_64" : "aarch64";
  switch (platform) {
    case "linux":
      return { target: "AppImage", rustTarget: `${cpu}-unknown-linux-gnu`, needsCliArchive: false, artifacts: [".AppImage", ".deb"] };
    case "win":
      return { target: "nsis", rustTarget: `${cpu}-pc-windows-msvc`, needsCliArchive: hostPlatform !== "win32", artifacts: [".exe"] };
    case "mac":
      return { target: "dmg", rustTarget: `${cpu}-apple-darwin`, needsCliArchive: false, artifacts: [".dmg"] };
  }
}

export interface Prereq {
  /** What's missing, as shown to the user. */
  label: string;
  /** How to get it. */
  fix: string;
  probe: () => boolean;
}

export interface Probes {
  which: (cmd: string) => boolean;
  ok: (cmd: string, args: string[]) => boolean;
  rustTarget: (triple: string) => boolean;
  /** A shared library the dynamic loader can find, e.g. libgtk-3.so.0. */
  lib: (soname: string) => boolean;
}

/** Packaging runs the built Electron (upstream's compile-cache afterPack), so it needs Electron's runtime libraries. */
export const ELECTRON_LIBS: [string, string][] = [
  ["libgtk-3.so.0", "libgtk-3-0t64"],
  ["libnss3.so", "libnss3"],
  ["libasound.so.2", "libasound2t64"],
  ["libgbm.so.1", "libgbm1"],
];

let ldCache: string | null = null;
function libInstalled(soname: string): boolean {
  ldCache ??= capture("ldconfig", ["-p"]).out || capture("/sbin/ldconfig", ["-p"]).out;
  return ldCache.split("\n").some((l) => l.trim().startsWith(`${soname} `));
}

function rustTargetInstalled(triple: string): boolean {
  const r = capture("rustc", ["--print", "target-libdir", "--target", triple]);
  if (!r.ok) return false;
  try {
    return fs.readdirSync(r.out.split("\n").pop()!.trim()).some((f) => f.startsWith("libstd-"));
  } catch {
    return false;
  }
}

export const hostProbes: Probes = {
  which: (cmd) => which(cmd) !== null,
  ok: (cmd, args) => capture(cmd, args).ok,
  rustTarget: rustTargetInstalled,
  lib: libInstalled,
};

/** Everything a desktop build of `platform` needs besides Node and pnpm (which build.ts provides). */
export function desktopPrereqs(platform: DesktopPlatform, arch: DesktopArch, probes: Probes, hostPlatform: NodeJS.Platform = "linux"): Prereq[] {
  const tool = (cmd: string, fix: string): Prereq => ({ label: cmd, fix, probe: () => probes.which(cmd) });
  const { rustTarget } = desktopTarget(platform, arch);
  const target: Prereq = { label: `Rust target ${rustTarget}`, fix: `rustup target add ${rustTarget}`, probe: () => probes.rustTarget(rustTarget) };
  const common = [tool("git", "git"), tool("cargo", "rustup (https://rustup.rs)"), tool("make", "make"), tool("python3", "python3 (node-gyp)")];
  const libsecret: Prereq = {
    label: "libsecret-1 headers",
    fix: "libsecret-1-dev and pkg-config",
    probe: () => probes.which("pkg-config") && probes.ok("pkg-config", ["--exists", "libsecret-1"]),
  };
  switch (platform) {
    case "linux":
      return [
        ...common,
        tool("cc", "build-essential"),
        libsecret,
        { label: "ImageMagick (magick or convert)", fix: "imagemagick", probe: () => probes.which("magick") || probes.which("convert") },
        ...ELECTRON_LIBS.map(([soname, pkg]): Prereq => ({ label: soname, fix: pkg, probe: () => probes.lib(soname) })),
        target,
      ];
    case "win":
      if (hostPlatform === "win32") {
        return [
          tool("git", "Git for Windows (https://git-scm.com)"),
          tool("cargo", "rustup (https://rustup.rs)"),
          { label: "python", fix: "Python 3 (https://python.org), for node-gyp", probe: () => probes.which("python") || probes.which("py") || probes.which("python3") },
          target,
        ];
      }
      return [
        ...common,
        ...CLI_TOOLS.filter(([cmd]) => !["git", "cargo"].includes(cmd)).map(([cmd, fix]) => tool(cmd, fix)),
        libsecret,
        { label: "cargo-xwin", fix: "cargo install --locked cargo-xwin", probe: () => probes.ok("cargo", ["xwin", "--version"]) },
        target,
      ];
    case "mac":
      return [
        ...common,
        tool("clang", "Xcode command line tools (xcode-select --install)"),
        tool("sips", "macOS"),
        { label: "iconutil", fix: "Xcode command line tools (xcode-select --install)", probe: () => probes.ok("xcrun", ["--find", "iconutil"]) },
        target,
      ];
  }
}

export function missingPrereqs(prereqs: Prereq[]): string[] {
  return prereqs.filter((p) => !p.probe()).map((p) => `${p.label} (${p.fix})`);
}

export const CLOUD_KEYS = ["T3CODE_CLERK_PUBLISHABLE_KEY", "T3CODE_CLERK_JWT_TEMPLATE", "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID", "T3CODE_RELAY_URL"] as const;

/** Upstream's public T3 Connect config, read from its .env.example the way release.yml does. */
export function readPublicCloudConfig(envExample: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CLOUD_KEYS) {
    const line = envExample.split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
    const value = line?.slice(key.length + 1).trim();
    if (!value) throw new UserError(`upstream .env.example has no ${key}`, ["upstream changed how it ships T3 Connect config; check release.yml's relay_public_config job, or build with --no-cloud"]);
    out[key] = value;
  }
  return out;
}

const DROP_EXACT = [
  // Either one makes upstream write a GitHub update feed (resolveGitHubPublishConfig).
  "GITHUB_REPOSITORY",
  "T3CODE_DESKTOP_UPDATE_REPOSITORY",
  "T3CODE_DESKTOP_MOCK_UPDATES",
  "T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT",
  "T3CODE_DESKTOP_SIGNED",
  "T3CODE_DESKTOP_PLATFORM",
  "T3CODE_DESKTOP_TARGET",
  "T3CODE_DESKTOP_ARCH",
  "T3CODE_DESKTOP_VERSION",
  "T3CODE_DESKTOP_OUTPUT_DIR",
  "T3CODE_DESKTOP_SKIP_BUILD",
  "T3CODE_DESKTOP_KEEP_STAGE",
  "T3CODE_DESKTOP_WSL_RUNTIME",
  "T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR",
  "T3CODE_DESKTOP_REUSE_LINUX_CAPTURE_HELPERS",
  "T3CODE_CLERK_PASSKEY_RP_DOMAINS",
  "GH_TOKEN",
  "GITHUB_TOKEN",
];
const DROP_PREFIXES = ["CSC_", "WIN_CSC_", "APPLE_", "AZURE_", "T3CODE_APPLE_", "T3CODE_MACOS_"];

/**
 * The environment for the desktop build: no electron-updater feed, no signing, cloud config on or
 * off, and the repo and branch the app's own updater follows (T3M_UPDATE_REPO, T3M_UPDATE_BRANCH).
 * `crossWin` is a Windows build on Linux, which cross-builds the resource monitor first.
 */
export function desktopBuildEnv(base: NodeJS.ProcessEnv, cloud: Record<string, string> | null, platform: DesktopPlatform, crossWin = platform === "win"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (DROP_EXACT.includes(k) || DROP_PREFIXES.some((p) => k.startsWith(p))) continue;
    if ((CLOUD_KEYS as readonly string[]).includes(k)) continue;
    env[k] = v;
  }
  env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  if (cloud) Object.assign(env, cloud);
  // Cross-built with cargo-xwin first; upstream's script would run plain `cargo build`.
  if (crossWin) env.T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR = "true";
  env.T3M_UPDATE_REPO = base.T3M_UPDATE_REPO?.trim() || DEFAULT_UPDATE_REPO;
  env.T3M_UPDATE_BRANCH = base.T3M_UPDATE_BRANCH?.trim() || DEFAULT_UPDATE_BRANCH;
  return env;
}

/** Output files that would let the app follow an update feed. */
export function findUpdateFeedFiles(names: string[]): string[] {
  return names.filter((n) => n === "app-update.yml" || /^(latest|nightly|beta|alpha)(-[\w-]+)?\.yml$/.test(n));
}

const sedEscape = (s: string, chars: RegExp) => s.replace(chars, "\\$&");

/**
 * A makensis that swaps `long` for `short` in the script on stdin before running `real`.
 * electron-builder's NSIS 3.0.4 makensis overflows a stack buffer ("stack smashing detected")
 * on !include paths over ~275 characters, which a deep checkout plus pnpm's patch_hash folder
 * name reaches; upstream's CI paths happen to be short enough.
 */
export function nsisWrapperScript(real: string, long: string, short: string): string {
  for (const p of [real, long, short]) if (p.includes("'") || p.includes("\n")) throw new UserError(`can't quote path for the makensis wrapper: ${p}`);
  const pattern = sedEscape(long, /[\\.*^$[\]#]/g);
  const replacement = sedEscape(short, /[\\&#]/g);
  return `#!/bin/sh\n# Written by scripts/lib/desktop.ts: shortens long !include paths for NSIS 3.0.4.\nsed 's#${pattern}#${replacement}#g' | exec '${real}' "$@"\n`;
}

/**
 * Points electron-builder at a copy of its own NSIS bundle whose makensis shortens the
 * app-builder-lib template paths (see nsisWrapperScript). Returns ELECTRON_BUILDER_NSIS_DIR.
 */
function prepareNsis(ctx: Ctx, env: NodeJS.ProcessEnv): string {
  const probe = `
    const { createRequire } = require("node:module");
    const fs = require("node:fs");
    const path = require("node:path");
    const fromDesktop = createRequire(${JSON.stringify(path.join(ctx.checkout, "apps/desktop/package.json"))});
    const fromBuilder = createRequire(fromDesktop.resolve("electron-builder/package.json"));
    const lib = fs.realpathSync(path.dirname(fromBuilder.resolve("app-builder-lib/package.json")));
    fromBuilder("app-builder-lib/out/toolsets/windows.js").getMakeNsisPath(undefined, undefined)
      .then((m) => console.log(JSON.stringify({ lib, makensis: m.path, nsisDir: m.env && m.env.NSISDIR })));
  `;
  const probeEnv = { ...env };
  delete probeEnv.ELECTRON_BUILDER_NSIS_DIR;
  const r = spawnSync("node", ["-e", probe], { cwd: ctx.checkout, env: probeEnv, encoding: "utf8" });
  if (r.status !== 0) throw new UserError(`couldn't locate electron-builder's NSIS bundle:\n${r.stderr}`);
  const found: { lib: string; makensis: string; nsisDir?: string } = JSON.parse(r.stdout.trim().split("\n").pop()!);
  if (!found.nsisDir || path.join(found.nsisDir, "linux", "makensis") !== found.makensis) {
    throw new UserError(`electron-builder's NSIS bundle layout changed (makensis at ${found.makensis}); update prepareNsis in scripts/lib/desktop.ts`);
  }
  const short = path.join(os.tmpdir(), `t3m-ab-${sha256(found.lib).slice(0, 8)}`);
  fs.rmSync(short, { force: true });
  fs.symlinkSync(found.lib, short);
  const dir = path.join(ctx.root, ".build", "tools", "nsis");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "linux"), { recursive: true });
  for (const entry of fs.readdirSync(found.nsisDir)) {
    if (entry !== "linux") fs.symlinkSync(path.join(found.nsisDir, entry), path.join(dir, entry));
  }
  fs.writeFileSync(path.join(dir, "linux", "makensis"), nsisWrapperScript(found.makensis, found.lib, short), { mode: 0o755 });
  return dir;
}

function artifactInfo(file: string): { name: string; bytes: number; sha256: string } {
  return { name: path.basename(file), bytes: fs.statSync(file).size, sha256: sha256(fs.readFileSync(file)) };
}

function checkDeb(deb: string): void {
  if (!which("dpkg-deb")) {
    console.log(c.dim(`dpkg-deb not found; skipping the .deb checks`));
    return;
  }
  const pkg = capture("dpkg-deb", ["-f", deb, "Package"]);
  if (!pkg.ok || pkg.out !== DEB_PACKAGE) throw new UserError(`${path.basename(deb)} has Package: ${pkg.out}, expected ${DEB_PACKAGE} (the identity patch to build-desktop-artifact.ts didn't take effect)`);
  const list = spawnSync("dpkg-deb", ["-c", deb], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (list.status !== 0) throw new UserError(`dpkg-deb -c ${path.basename(deb)} failed: ${list.stderr}`);
  if (/\/app-update\.yml$/m.test(list.stdout)) throw new UserError(`${path.basename(deb)} contains app-update.yml, so the app would auto-update to another build`);
}

/** sync, upstream's JS build, then build-desktop-artifact.ts into dist-desktop/<platform>-<arch>/. */
export function buildDesktop(ctx: Ctx, opts: DesktopOptions): boolean {
  const started = Date.now();
  if (!sync(ctx, { force: opts.force })) return false;
  const up = readUpstream(ctx);
  const cwd = ctx.checkout;
  const t = desktopTarget(opts.platform, opts.arch, process.platform);
  const crossWin = opts.platform === "win" && process.platform !== "win32";
  const prereqs = desktopPrereqs(opts.platform, opts.arch, hostProbes, process.platform);
  const tc = toolchain(ctx, {
    hosts: opts.platform === "mac" ? ["darwin"] : opts.platform === "win" ? ["linux", "win32"] : ["linux"],
    missing: () => missingPrereqs(prereqs),
    hint: ["install them, then run `npm run build:desktop` again (PATCHING.md → Desktop builds lists them per platform)"],
  });
  const cloud = opts.cloud ? readPublicCloudConfig(fs.readFileSync(path.join(cwd, ".env.example"), "utf8")) : null;
  tc.env = desktopBuildEnv(tc.env, cloud, opts.platform, crossWin);

  const version = typeof up.version === "string" && up.version ? up.version : readJson(path.join(cwd, "apps/server/package.json")).version;
  const key = `${opts.platform}-${opts.arch}`;
  const outDir = path.join(ctx.root, "dist-desktop", key);
  console.log(c.bold(`\nbuilding ${PRODUCT_NAME} ${version} desktop (${up.commit.slice(0, 12)}) for ${key}: ${t.target}, unsigned, updates from ${tc.env.T3M_UPDATE_REPO} (${tc.env.T3M_UPDATE_BRANCH}), T3 Connect ${cloud ? "on" : "off"}`));
  const step = stepper(t.needsCliArchive ? 9 : 4);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-desktop-"));
  return withCheckoutRestored(ctx, scratch, () => {
    const digest = buildJs(ctx, tc, version, step);

    const extra: string[] = [];
    if (t.needsCliArchive) {
      const archive = buildCliArchive(ctx, tc, version, scratch, step);
      extra.push("--wsl-runtime", archive);
      step("cross-building the Windows resource monitor");
      run("resource monitor (Windows)", "cargo", ["xwin", "build", "--locked", "--release", "--manifest-path", "native/resource-monitor/Cargo.toml", "--target", t.rustTarget], { cwd, env: tc.env });
      tc.env.ELECTRON_BUILDER_NSIS_DIR = prepareNsis(ctx, tc.env);
    }

    step(`packaging the ${t.target} installer`);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    run("desktop artifact", "node", [
      "scripts/build-desktop-artifact.ts",
      "--platform", opts.platform,
      "--target", t.target,
      "--arch", opts.arch,
      "--build-version", version,
      "--output-dir", outDir,
      "--skip-build",
      "--verbose",
      ...extra,
    ], { cwd, env: tc.env });

    const names = fs.readdirSync(outDir);
    const feeds = findUpdateFeedFiles(names);
    if (feeds.length) throw new UserError(`the build wrote update feed files (${feeds.join(", ")}); the app must not follow an electron-updater feed`, ["check that desktopBuildEnv in scripts/lib/desktop.ts still clears every variable resolveGitHubPublishConfig reads"]);
    const installers: string[] = [];
    for (const ext of t.artifacts) {
      const found = names.filter((n) => n.endsWith(ext) && n.startsWith("T3-Manager-"));
      if (!found.length) throw new UserError(`no T3-Manager-*${ext} in ${outDir} (found: ${names.join(", ") || "nothing"})`);
      installers.push(...found.map((n) => path.join(outDir, n)));
    }
    for (const deb of installers.filter((f) => f.endsWith(".deb"))) checkDeb(deb);

    const info = {
      productName: PRODUCT_NAME,
      appId: APP_ID,
      version,
      upstreamRepo: up.repo,
      upstreamCommit: up.commit,
      patchCount: digest.count,
      patchesSha256: digest.sha,
      platform: opts.platform,
      arch: opts.arch,
      target: t.target,
      signed: false,
      autoUpdate: false,
      updateRepo: tc.env.T3M_UPDATE_REPO,
      updateBranch: tc.env.T3M_UPDATE_BRANCH,
      t3Connect: cloud !== null,
      node: tc.node,
      builtAt: digest.builtAt,
      artifacts: fs.readdirSync(outDir).filter((n) => fs.statSync(path.join(outDir, n)).isFile()).map((n) => artifactInfo(path.join(outDir, n))),
    };
    fs.writeFileSync(path.join(outDir, "t3m-build.json"), `${JSON.stringify(info, null, 2)}\n`);
    const mins = ((Date.now() - started) / 60000).toFixed(1);
    const rel = path.relative(ctx.root, outDir);
    console.log(`\n${c.green("✓")} ${rel}/ holds ${PRODUCT_NAME} ${version} (${up.commit.slice(0, 12)} + ${digest.count} patch${digest.count === 1 ? "" : "es"}), built in ${mins} min:`);
    for (const f of installers) console.log(`    ${path.relative(ctx.root, f)}`);
    return true;
  });
}
