#!/usr/bin/env node
// T3 Code patch tree: `npm run <command>` in images/t3-env/t3code. See PATCHING.md.
import fs from "node:fs";
import path from "node:path";

import { build, patchesDigest } from "./lib/build.ts";
import { buildDesktop, parseDesktopArgs } from "./lib/desktop.ts";
import { GitError } from "./lib/git.ts";
import { c, UserError } from "./lib/report.ts";
import { check, makeCtx, save, status, sync, upgrade } from "./lib/workspace.ts";

const USAGE = `usage: npm run <command> [-- options]

  sync [--force] [--3way]   reset .build/t3code to the pinned commit and apply patches/
  save [--drop-failed]      regenerate patches/ from the edits in .build/t3code
  status                    show edits in .build/t3code that aren't saved to patches/
  check                     verify every patch applies to the pin and is normalized
  upgrade -- <ref> [--force] move the pin to a branch, tag or sha and 3-way merge the patches
  build [--force]           sync, build upstream's CLI archive, and unpack it into dist/
  build-desktop [--platform linux|win|mac] [--arch x64|arm64] [--no-cloud] [--force]
                            sync and build the T3 Manager desktop installers into dist-desktop/
  digest                    print the build digest (pin + patches + shared packages) a build bakes in
  clean                     remove .build/, dist/ and dist-desktop/

See PATCHING.md for the workflow.`;

const root = path.resolve(import.meta.dirname, "..");
const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const positional = rest.filter((a) => !a.startsWith("--"));

function allow(...known: string[]): void {
  const unknown = [...flags].filter((f) => !known.includes(f));
  if (unknown.length) throw new UserError(`unknown option${unknown.length > 1 ? "s" : ""} for ${command}: ${unknown.join(" ")}\n\n${USAGE}`);
}

function main(): boolean {
  const ctx = makeCtx(root);
  switch (command) {
    case "sync":
      allow("--force", "--3way");
      return sync(ctx, { force: flags.has("--force"), threeWay: flags.has("--3way") });
    case "save":
      allow("--drop-failed");
      return save(ctx, { dropFailed: flags.has("--drop-failed") });
    case "status":
      allow();
      return status(ctx);
    case "check":
      allow();
      return check(ctx);
    case "upgrade":
      allow("--force");
      if (positional.length !== 1) throw new UserError(`usage: npm run upgrade -- <branch|tag|sha> [--force]`);
      return upgrade(ctx, positional[0], { force: flags.has("--force") });
    case "build":
      allow("--force");
      return build(ctx, { force: flags.has("--force") });
    case "build-desktop":
      // Takes option values (--platform win), which the flag set above can't hold.
      return buildDesktop(ctx, parseDesktopArgs(rest, { platform: process.platform, arch: process.arch }));
    case "digest":
      // The desktop app's updater compares this with its own baked-in digest (T3ManagerUpdates.ts).
      allow();
      console.log(patchesDigest(ctx).sha);
      return true;
    case "clean":
      allow();
      for (const d of [".build", "dist", "dist-desktop"]) fs.rmSync(path.join(root, d), { recursive: true, force: true });
      console.log(`${c.green("✓")} removed .build/, dist/ and dist-desktop/`);
      return true;
    default:
      console.log(USAGE);
      return command === undefined || command === "help" || command === "--help";
  }
}

try {
  process.exitCode = main() ? 0 : 1;
} catch (e) {
  if (e instanceof UserError) {
    console.error(`${c.red("error:")} ${e.message}`);
    if (e.hint.length) console.error(e.hint.map((h) => `  → ${h}`).join("\n"));
  } else if (e instanceof GitError) {
    console.error(`${c.red("git failed:")} ${e.message}`);
  } else {
    console.error(e);
  }
  process.exitCode = 1;
}
