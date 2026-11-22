import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { execFileSync } from "node:child_process";

import { cmdQuote, patchesDigest, withCheckoutRestored } from "../scripts/lib/build.ts";
import { makeCtx, save, sync } from "../scripts/lib/workspace.ts";
import { fixture } from "./helpers.ts";

test("the patch digest changes with the pin even when no patched file changed", () => {
  const f = fixture({ "a.ts": "a\n", "b.ts": "b\n" });
  sync(f.ctx);
  fs.writeFileSync(f.co("a.ts"), "a patched\n");
  save(f.ctx);
  const before = patchesDigest(f.ctx);
  f.pin(f.commit({ "b.ts": "b changed upstream\n" }));
  const after = patchesDigest(f.ctx);
  assert.equal(after.count, before.count);
  assert.notEqual(after.sha, before.sha);
});

test("a failed checkout restore never hides the build's own error", (t) => {
  const f = fixture({ "a.ts": "a\n" });
  sync(f.ctx);
  // An unreadable pin makes the restoring sync fail.
  fs.writeFileSync(path.join(f.root, "upstream.json"), "not json");
  const warn = t.mock.method(console, "warn", () => {});
  const scratch = fs.mkdtempSync(path.join(f.root, "scratch-"));
  assert.throws(
    () =>
      withCheckoutRestored(f.ctx, scratch, () => {
        throw new Error("vp run build failed");
      }),
    /vp run build failed/,
  );
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /couldn't put \.build\/t3code back[\s\S]*npm run sync -- --force/);
  assert.equal(fs.existsSync(scratch), false);

  // After a successful build, a failed restore is the error: save would otherwise keep the stamp.
  assert.throws(() => withCheckoutRestored(f.ctx, fs.mkdtempSync(path.join(f.root, "scratch-")), () => true), /couldn't put \.build\/t3code back/);
});


test("the build digest covers shared sources, but excludes generated package output", () => {
  const f = fixture({ "a.ts": "a\n" });
  const dir = path.join(f.ctx.packagesDir, "boards-ui");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const source = path.join(dir, "src/index.tsx");
  fs.writeFileSync(source, "first\n");
  const before = patchesDigest(f.ctx);
  fs.writeFileSync(source, "second\n");
  const after = patchesDigest(f.ctx);
  assert.notEqual(after.sha, before.sha);
  fs.mkdirSync(path.join(dir, "dist"));
  fs.writeFileSync(path.join(dir, "dist/index.js"), "output\n");
  assert.deepEqual(patchesDigest(f.ctx), after);
});

test("`digest` prints the digest a build bakes in, which the desktop updater compares", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const out = execFileSync(process.execPath, ["scripts/t3code.ts", "digest"], { cwd: root, encoding: "utf8" });
  assert.equal(out.trim(), patchesDigest(makeCtx(root, () => {})).sha);
});

test("Windows shim arguments are quoted only when cmd.exe needs it", () => {
  assert.equal(cmdQuote("--filter"), "--filter");
  assert.equal(cmdQuote("C:\\Users\\a\\t3\\x.ts"), "C:\\Users\\a\\t3\\x.ts");
  assert.equal(cmdQuote("C:\\Program Files\\x"), '"C:\\Program Files\\x"');
  assert.equal(cmdQuote('say "hi" & exit'), '"say ""hi"" & exit"');
});
