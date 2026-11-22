import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { execFileSync } from "node:child_process";
import os from "node:os";

import { APP_ID, DEB_PACKAGE, DEFAULT_UPDATE_BRANCH, DEFAULT_UPDATE_REPO, desktopBuildEnv, desktopPrereqs, desktopTarget, findUpdateFeedFiles, missingPrereqs, nsisWrapperScript, parseDesktopArgs, readPublicCloudConfig } from "../scripts/lib/desktop.ts";
import type { Probes } from "../scripts/lib/desktop.ts";
import { UserError } from "../scripts/lib/report.ts";

const linux = { platform: "linux" as const, arch: "x64" };
const mac = { platform: "darwin" as const, arch: "arm64" };
const windows = { platform: "win32" as const, arch: "x64" };
const userError = (re: RegExp) => (e: unknown) => e instanceof UserError && re.test(`${e.message}\n${e.hint.join("\n")}`);

test("build-desktop options default to the host and take both value forms", () => {
  assert.deepEqual(parseDesktopArgs([], linux), { platform: "linux", arch: "x64", force: false, cloud: true });
  assert.deepEqual(parseDesktopArgs([], mac), { platform: "mac", arch: "arm64", force: false, cloud: true });
  assert.deepEqual(parseDesktopArgs(["--platform", "win", "--no-cloud", "--force"], linux), { platform: "win", arch: "x64", force: true, cloud: false });
  assert.deepEqual(parseDesktopArgs(["--platform=win", "--arch=x64"], linux), { platform: "win", arch: "x64", force: false, cloud: true });
  assert.deepEqual(parseDesktopArgs(["--arch", "x64"], mac), { platform: "mac", arch: "x64", force: false, cloud: true });
  assert.deepEqual(parseDesktopArgs([], windows), { platform: "win", arch: "x64", force: false, cloud: true });
});

test("build-desktop rejects bad options and combinations the host can't build, naming the fix", () => {
  assert.throws(() => parseDesktopArgs(["--sign"], linux), userError(/unknown option.*--sign/));
  assert.throws(() => parseDesktopArgs(["--platform"], linux), userError(/--platform needs a value/));
  assert.throws(() => parseDesktopArgs(["--platform", "--force"], linux), userError(/--platform needs a value/));
  assert.throws(() => parseDesktopArgs(["--platform", "android"], linux), userError(/linux, win or mac/));
  assert.throws(() => parseDesktopArgs(["--arch", "ia32"], linux), userError(/x64 or arm64/));
  assert.throws(() => parseDesktopArgs(["--platform", "mac"], linux), userError(/need a Mac[\s\S]*on a Mac/));
  assert.throws(() => parseDesktopArgs(["--platform", "win"], mac), userError(/run on Linux/));
  assert.throws(() => parseDesktopArgs(["--platform", "win", "--arch", "arm64"], linux), userError(/builds x64 only[\s\S]*arm64 Linux machine/));
  assert.throws(() => parseDesktopArgs(["--platform", "linux"], windows), userError(/Windows builds only --platform win/));
  assert.throws(() => parseDesktopArgs(["--arch", "arm64"], windows), userError(/x64 Windows host builds x64 only/));
  assert.throws(() => parseDesktopArgs([], { platform: "freebsd", arch: "x64" }), userError(/not freebsd/));
});

test("each platform maps to upstream's target, Rust triple and installers", () => {
  assert.deepEqual(desktopTarget("linux", "x64"), { target: "AppImage", rustTarget: "x86_64-unknown-linux-gnu", needsCliArchive: false, artifacts: [".AppImage", ".deb"] });
  assert.deepEqual(desktopTarget("linux", "arm64").rustTarget, "aarch64-unknown-linux-gnu");
  assert.deepEqual(desktopTarget("win", "x64"), { target: "nsis", rustTarget: "x86_64-pc-windows-msvc", needsCliArchive: true, artifacts: [".exe"] });
  // Built on Windows it leaves out the WSL runtime: the app never runs a local environment.
  assert.equal(desktopTarget("win", "x64", "win32").needsCliArchive, false);
  assert.deepEqual(desktopTarget("mac", "arm64"), { target: "dmg", rustTarget: "aarch64-apple-darwin", needsCliArchive: false, artifacts: [".dmg"] });
});

test("prerequisites report what's missing with how to get it", () => {
  const have = new Set(["git", "cargo", "make", "python3", "cc", "pkg-config", "convert", "patchelf", "ldd", "tar"]);
  const probes: Probes = {
    which: (cmd) => have.has(cmd),
    ok: (cmd, args) => cmd === "pkg-config" && args.includes("libsecret-1"),
    rustTarget: (t) => t === "x86_64-unknown-linux-gnu",
    lib: (soname) => soname !== "libgbm.so.1",
  };
  assert.deepEqual(missingPrereqs(desktopPrereqs("linux", "x64", probes)), ["libgbm.so.1 (libgbm1)"]);
  assert.deepEqual(missingPrereqs(desktopPrereqs("win", "x64", probes)), [
    "cargo-xwin (cargo install --locked cargo-xwin)",
    "Rust target x86_64-pc-windows-msvc (rustup target add x86_64-pc-windows-msvc)",
  ]);
  assert.deepEqual(missingPrereqs(desktopPrereqs("win", "x64", { ...probes, which: (cmd) => cmd === "git" || cmd === "py" }, "win32")), [
    "cargo (rustup (https://rustup.rs))",
    "Rust target x86_64-pc-windows-msvc (rustup target add x86_64-pc-windows-msvc)",
  ]);
  have.delete("convert");
  have.delete("pkg-config");
  assert.deepEqual(missingPrereqs(desktopPrereqs("linux", "x64", probes)), [
    "libsecret-1 headers (libsecret-1-dev and pkg-config)",
    "ImageMagick (magick or convert) (imagemagick)",
    "libgbm.so.1 (libgbm1)",
  ]);
});

test("the build env drops update feeds and signing, and sets cloud config only when asked", () => {
  const base = {
    PATH: "/bin",
    HOME: "/home/dev",
    GITHUB_REPOSITORY: "BloxBlast/t3-manager",
    T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code",
    T3CODE_DESKTOP_MOCK_UPDATES: "true",
    T3CODE_DESKTOP_SIGNED: "true",
    T3CODE_DESKTOP_OUTPUT_DIR: "/elsewhere",
    CSC_LINK: "cert",
    APPLE_API_KEY: "k",
    AZURE_CLIENT_SECRET: "s",
    T3CODE_RELAY_URL: "https://stale.example",
  };
  const cloud = { T3CODE_CLERK_PUBLISHABLE_KEY: "pk", T3CODE_CLERK_JWT_TEMPLATE: "t", T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "c", T3CODE_RELAY_URL: "https://relay.example" };
  const update = { T3M_UPDATE_REPO: DEFAULT_UPDATE_REPO, T3M_UPDATE_BRANCH: DEFAULT_UPDATE_BRANCH };
  const linuxEnv = desktopBuildEnv(base, cloud, "linux");
  assert.deepEqual(linuxEnv, { PATH: "/bin", HOME: "/home/dev", CSC_IDENTITY_AUTO_DISCOVERY: "false", ...cloud, ...update });
  const offline = desktopBuildEnv(base, null, "win");
  assert.deepEqual(offline, { PATH: "/bin", HOME: "/home/dev", CSC_IDENTITY_AUTO_DISCOVERY: "false", T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR: "true", ...update });
  // Built on Windows, upstream's script builds the resource monitor itself.
  assert.equal(desktopBuildEnv(base, null, "win", false).T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR, undefined);
  // The app's updater passes its own source on, so a rebuilt app keeps following it.
  const own = desktopBuildEnv({ ...base, T3M_UPDATE_REPO: " https://git.example/a/b.git ", T3M_UPDATE_BRANCH: "next" }, null, "linux");
  assert.deepEqual([own.T3M_UPDATE_REPO, own.T3M_UPDATE_BRANCH], ["https://git.example/a/b.git", "next"]);
});

test("public cloud config is read from upstream's .env.example", () => {
  const example = [
    "# T3 Connect",
    "T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_abc",
    "T3CODE_CLERK_JWT_TEMPLATE=t3-relay",
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=client",
    "# T3CODE_RELAY_URL=https://commented.example",
    "T3CODE_RELAY_URL=https://relay.t3.codes",
    "",
  ].join("\r\n");
  assert.deepEqual(readPublicCloudConfig(example), {
    T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_abc",
    T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
    T3CODE_RELAY_URL: "https://relay.t3.codes",
  });
  assert.throws(() => readPublicCloudConfig("T3CODE_CLERK_PUBLISHABLE_KEY=pk\nT3CODE_RELAY_URL=\n"), userError(/no T3CODE_CLERK_JWT_TEMPLATE[\s\S]*--no-cloud/));
});

test("update feed files are flagged, other build output isn't", () => {
  assert.deepEqual(
    findUpdateFeedFiles(["T3-Manager-0.1.10-x86_64.AppImage", "latest-linux.yml", "latest.yml", "nightly-mac.yml", "app-update.yml", "builder-debug.yml", "t3m-build.json"]),
    ["latest-linux.yml", "latest.yml", "nightly-mac.yml", "app-update.yml"],
  );
});

test("the makensis wrapper shortens every long template path and passes arguments through", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3m-nsis-test-"));
  const real = path.join(dir, "real makensis");
  fs.writeFileSync(real, `#!/bin/sh\nprintf '%s\\n' "$@"\ncat\n`, { mode: 0o755 });
  const long = "/home/dev/x/node_modules/.pnpm/app-builder-lib@26.16.1_patch_hash=0fbe_7bbc/node_modules/app-builder-lib";
  const wrapper = path.join(dir, "makensis");
  fs.writeFileSync(wrapper, nsisWrapperScript(real, long, "/tmp/t3m-ab-1234"), { mode: 0o755 });
  const script = `!include "${long}/templates/nsis/include/StdUtils.nsh"\n!addincludedir "${long}/templates/nsis/include"\n!include "/home/dev/xXnode_modules/other.nsh"\n`;
  const out = execFileSync(wrapper, ["-DPRODUCT_NAME=T3 Manager", "-"], { input: script, encoding: "utf8" });
  assert.equal(out, [
    "-DPRODUCT_NAME=T3 Manager",
    "-",
    '!include "/tmp/t3m-ab-1234/templates/nsis/include/StdUtils.nsh"',
    '!addincludedir "/tmp/t3m-ab-1234/templates/nsis/include"',
    '!include "/home/dev/xXnode_modules/other.nsh"',
    "",
  ].join("\n"));
  assert.throws(() => nsisWrapperScript("/it's/makensis", long, "/tmp/x"), userError(/can't quote/));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the build script's identity matches the identity patches", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const artifact = fs.readFileSync(path.join(root, "patches/scripts/build-desktop-artifact.ts.patch"), "utf8");
  assert.match(artifact, new RegExp(`^\\+const DESKTOP_APP_ID = "${APP_ID.replaceAll(".", "\\.")}";$`, "m"));
  assert.match(artifact, new RegExp(`^\\+    name: "${DEB_PACKAGE}",$`, "m"));
  const environment = fs.readFileSync(path.join(root, "patches/apps/desktop/src/app/DesktopEnvironment.ts.patch"), "utf8");
  assert.ok(environment.includes(`"${APP_ID}.dev" : "${APP_ID}"`), "the Windows AppUserModelId must equal the app id");
});
