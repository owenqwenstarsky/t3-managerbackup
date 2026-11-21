import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readPatches } from "../scripts/lib/patches.ts";
import { UserError } from "../scripts/lib/report.ts";
import { check, save, status, sync, upgrade } from "../scripts/lib/workspace.ts";
import { explainPatches, fixture, lines, sh } from "./helpers.ts";

const read = (p: string) => fs.readFileSync(p, "utf8");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 255, 254, 0]);

function base() {
  return fixture({
    "apps/server/src/main.ts": lines(30, "server"),
    "apps/web/src/remove-me.ts": "export const gone = true;\n",
    "scripts/run.sh": "#!/bin/sh\necho hi\n",
    "assets/logo.png": PNG,
    ".gitignore": "node_modules/\ndist/\n",
  });
}

test("save writes one cumulative patch per file and sync reproduces the tree", () => {
  const f = base();
  assert.equal(sync(f.ctx), true);

  // modify, add, delete, mode change, binary change, plus ignored files that must not be saved
  fs.writeFileSync(f.co("apps/server/src/main.ts"), read(f.co("apps/server/src/main.ts")).replace("server 5\n", "server 5 patched\n"));
  fs.mkdirSync(f.co("apps/web/src/feature"), { recursive: true });
  fs.writeFileSync(f.co("apps/web/src/feature/New File.tsx"), "export const x = 1;\n");
  fs.rmSync(f.co("apps/web/src/remove-me.ts"));
  fs.chmodSync(f.co("scripts/run.sh"), 0o755);
  fs.writeFileSync(f.co("assets/logo.png"), Buffer.concat([PNG, Buffer.from([7, 7, 7])]));
  fs.mkdirSync(f.co("node_modules/pkg"), { recursive: true });
  fs.writeFileSync(f.co("node_modules/pkg/index.js"), "ignored\n");

  assert.equal(save(f.ctx), true);
  const { patches, problems } = readPatches(f.ctx.patchesDir);
  assert.deepEqual(problems, []);
  assert.deepEqual(patches.map((p) => p.rel).sort(), [
    "apps/server/src/main.ts.patch",
    "apps/web/src/feature/New File.tsx.patch",
    "apps/web/src/remove-me.ts.patch",
    "assets/logo.png.patch",
    "scripts/run.sh.patch",
  ]);
  assert.match(read(f.patch("apps/web/src/feature/New File.tsx")), /new file mode 100644\n.*\n--- \/dev\/null/);
  assert.match(read(f.patch("apps/web/src/remove-me.ts")), /deleted file mode/);
  assert.match(read(f.patch("scripts/run.sh")), /old mode 100644\nnew mode 100755/);
  assert.match(read(f.patch("assets/logo.png")), /GIT binary patch/);

  // A preamble survives a later save.
  const mainPatch = f.patch("apps/server/src/main.ts");
  fs.writeFileSync(mainPatch, `# Why: we log differently.\n${read(mainPatch)}`);

  // Fresh clone + sync reproduces exactly the edited tree.
  fs.rmSync(path.join(f.root, ".build"), { recursive: true });
  assert.equal(sync(f.ctx), true);
  assert.match(read(f.co("apps/server/src/main.ts")), /server 5 patched/);
  assert.equal(read(f.co("apps/web/src/feature/New File.tsx")), "export const x = 1;\n");
  assert.equal(fs.existsSync(f.co("apps/web/src/remove-me.ts")), false);
  assert.equal(fs.statSync(f.co("scripts/run.sh")).mode & 0o111, 0o111);
  assert.deepEqual(fs.readFileSync(f.co("assets/logo.png")), Buffer.concat([PNG, Buffer.from([7, 7, 7])]));

  explainPatches(f);
  assert.equal(check(f.ctx), true, f.output());
  assert.equal(save(f.ctx), true);
  assert.match(read(mainPatch), /^# Why: we log differently\.\ndiff --git/);
  assert.match(f.output(), /no changes/);
});

test("a second edit to a patched file updates the same patch (no per-change patches)", () => {
  const f = base();
  sync(f.ctx);
  const file = f.co("apps/server/src/main.ts");
  fs.writeFileSync(file, read(file).replace("server 2\n", "server 2 a\n"));
  save(f.ctx);
  fs.writeFileSync(file, read(file).replace("server 20\n", "server 20 b\n"));
  save(f.ctx);
  const { patches } = readPatches(f.ctx.patchesDir);
  assert.equal(patches.length, 1);
  assert.match(patches[0].diff.toString(), /server 2 a[\s\S]*server 20 b/);
});

test("save removes patches for reverted files and prunes empty directories", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "export const gone = false;\n");
  save(f.ctx);
  assert.ok(fs.existsSync(f.patch("apps/web/src/remove-me.ts")));
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "export const gone = true;\n");
  save(f.ctx);
  assert.equal(fs.existsSync(f.patch("apps/web/src/remove-me.ts")), false);
  assert.equal(fs.existsSync(path.join(f.ctx.patchesDir, "apps")), false);
  assert.match(f.output(), /removed\n {2}patches\/apps\/web\/src\/remove-me\.ts\.patch/);
});

test("a patch stored at the wrong path is rejected before anything is applied", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/server/src/main.ts"), "changed\n");
  save(f.ctx);
  fs.mkdirSync(path.join(f.ctx.patchesDir, "elsewhere"));
  fs.renameSync(f.patch("apps/server/src/main.ts"), path.join(f.ctx.patchesDir, "elsewhere/main.ts.patch"));
  const { problems } = readPatches(f.ctx.patchesDir);
  assert.equal(problems[0].kind, "location");
  assert.match(problems[0].message, /changes `apps\/server\/src\/main\.ts` but is stored as patches\/elsewhere\/main\.ts\.patch/);
  assert.throws(() => sync(f.ctx, { force: true }), (e: unknown) => e instanceof UserError && /wrong location/.test(e.message));
  assert.equal(check(f.ctx), false);
});

test("sync refuses to discard unsaved edits unless forced", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/server/src/main.ts"), "unsaved\n");
  assert.throws(() => sync(f.ctx), (e: unknown) => e instanceof UserError && /unsaved edits in 1 file/.test(e.message) && /apps\/server\/src\/main\.ts/.test(e.message));
  assert.equal(sync(f.ctx, { force: true }), true);
  assert.equal(read(f.co("apps/server/src/main.ts")), lines(30, "server"));
});

test("status lists unsaved and unapplied changes", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "x\n");
  save(f.ctx);
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "export const gone = true;\n");
  fs.writeFileSync(f.co("new.ts"), "n\n");
  status(f.ctx);
  assert.match(f.output(), /new\s+new\.ts/);
  assert.match(f.output(), /missing\s+apps\/web\/src\/remove-me\.ts/);
});

test("an upstream change under a patch's hunk is reported with the file, hunk and upstream lines", () => {
  const f = base();
  sync(f.ctx);
  const file = f.co("apps/server/src/main.ts");
  fs.writeFileSync(file, read(file).replace("server 3\n", "server 3 ours\n").replace("server 25\n", "server 25 ours\n"));
  save(f.ctx);
  const newer = f.commit({ "apps/server/src/main.ts": lines(30, "server").replace("server 25\n", "server 25 theirs\n") }, "upstream edit");
  f.pin(newer);

  assert.equal(sync(f.ctx), false);
  const out = f.output();
  assert.match(out, /patches\/apps\/server\/src\/main\.ts\.patch \[hunk doesn't match\]/);
  assert.match(out, /hunk 2 \(at line 22\) no longer matches upstream/);
  assert.match(out, /server 25 theirs/);
  assert.match(out, /upstream changed this file after the patch was written/);
  assert.match(out, /upstream edit/);
  assert.match(out, /npm run sync -- --3way/);
  // Nothing was applied: the checkout is the pristine pin.
  assert.equal(read(file), lines(30, "server").replace("server 25\n", "server 25 theirs\n"));
  assert.equal(check(f.ctx), false);
  // The checkout has no patches now, so saving would wipe patches/.
  assert.throws(() => save(f.ctx), (e: unknown) => e instanceof UserError && /saving now would delete them all/.test(e.message));
  assert.ok(fs.existsSync(f.patch("apps/server/src/main.ts")));
});

test("all failing patches are reported, not just the first", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/server/src/main.ts"), read(f.co("apps/server/src/main.ts")).replace("server 1\n", "server 1 ours\n"));
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "export const gone = 1;\n");
  fs.writeFileSync(f.co("apps/web/src/added.ts"), "ours\n");
  save(f.ctx);
  f.pin(
    f.commit({
      "apps/server/src/main.ts": lines(30, "server").replace("server 1\n", "server 1 theirs\n"),
      "apps/web/src/remove-me.ts": null,
      "apps/web/src/added.ts": "theirs\n",
    }),
  );
  assert.equal(sync(f.ctx), false);
  const out = f.output();
  assert.match(out, /3 problems/);
  assert.match(out, /main\.ts\.patch \[hunk doesn't match\]/);
  assert.match(out, /remove-me\.ts\.patch \[target missing upstream\]/);
  assert.match(out, /added\.ts\.patch \[target already exists upstream\]/);
});

test("--3way leaves conflict markers, save refuses them, and resolving them saves a clean patch", () => {
  const f = base();
  sync(f.ctx);
  const file = f.co("apps/server/src/main.ts");
  fs.writeFileSync(file, read(file).replace("server 10\n", "server 10 ours\n"));
  save(f.ctx);
  f.pin(f.commit({ "apps/server/src/main.ts": lines(30, "server").replace("server 10\n", "server 10 theirs\n") }));

  assert.equal(sync(f.ctx, { threeWay: true }), false);
  assert.match(read(file), /<<<<<<< upstream [0-9a-f]{12}\n[\s\S]*server 10 theirs[\s\S]*=======[\s\S]*server 10 ours[\s\S]*>>>>>>> t3m patch/);
  assert.match(f.output(), /merged with conflict markers/);
  assert.throws(() => save(f.ctx), (e: unknown) => e instanceof UserError && /conflict markers are still in/.test(e.message));

  fs.writeFileSync(file, lines(30, "server").replace("server 10\n", "server 10 theirs + ours\n"));
  assert.equal(save(f.ctx), true);
  explainPatches(f);
  assert.equal(check(f.ctx), true, f.output());
});

test("check flags a hand-edited patch that applies but isn't normalized", () => {
  const f = base();
  sync(f.ctx);
  const file = f.co("apps/server/src/main.ts");
  fs.writeFileSync(file, read(file).replace("server 10\n", "server 10 ours\n"));
  save(f.ctx);
  const p = f.patch("apps/server/src/main.ts");
  // Drop the index line: still a valid patch, but not what save writes.
  fs.writeFileSync(p, read(p).replace(/^index .*\n/m, ""));
  assert.equal(check(f.ctx), false);
  assert.match(f.output(), /\[not normalized\]/);
});

test("upgrade with no conflicts moves the pin and re-saves the patches", () => {
  const f = base();
  sync(f.ctx);
  const file = f.co("apps/server/src/main.ts");
  fs.writeFileSync(file, read(file).replace("server 3\n", "server 3 ours\n"));
  save(f.ctx);
  const before = read(f.patch("apps/server/src/main.ts"));
  const newer = f.commit({ "apps/server/src/main.ts": lines(30, "server").replace("server 28\n", "server 28 theirs\n"), "other.ts": "x\n" });

  assert.equal(upgrade(f.ctx, "main"), true, f.output());
  assert.equal(JSON.parse(read(path.join(f.root, "upstream.json"))).commit, newer);
  assert.notEqual(read(f.patch("apps/server/src/main.ts")), before, "index line is refreshed for the new pin");
  assert.match(read(file), /server 3 ours[\s\S]*server 28 theirs/);
  explainPatches(f);
  assert.equal(check(f.ctx), true, f.output());
});

test("upgrade reports conflicts and failures, and save won't silently drop a failed patch", () => {
  const f = base();
  sync(f.ctx);
  const file = f.co("apps/server/src/main.ts");
  fs.writeFileSync(file, read(file).replace("server 10\n", "server 10 ours\n"));
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "export const gone = 1;\n");
  save(f.ctx);
  const old = JSON.parse(read(path.join(f.root, "upstream.json"))).commit;
  const newer = f.commit(
    { "apps/server/src/main.ts": lines(30, "server").replace("server 10\n", "server 10 theirs\n"), "apps/web/src/remove-me.ts": null },
    "rework server",
  );

  assert.equal(upgrade(f.ctx, newer), false);
  const out = f.output();
  assert.match(out, /upgrading .* → /);
  assert.match(out, /1 file merged with conflict markers/);
  assert.match(out, /rework server/);
  assert.match(out, /remove-me\.ts\.patch \[target missing upstream\]/);
  assert.notEqual(JSON.parse(read(path.join(f.root, "upstream.json"))).commit, old);

  fs.writeFileSync(file, lines(30, "server").replace("server 10\n", "server 10 merged\n"));
  assert.throws(() => save(f.ctx), (e: unknown) => e instanceof UserError && /failed to apply/.test(e.message));
  assert.equal(save(f.ctx, { dropFailed: true }), true);
  assert.equal(fs.existsSync(f.patch("apps/web/src/remove-me.ts")), false);
  explainPatches(f);
  assert.equal(check(f.ctx), true, f.output());
});

test("upgrade refuses with unsaved edits", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("x.ts"), "x\n");
  f.commit({ "y.ts": "y\n" });
  assert.throws(() => upgrade(f.ctx, "main"), /unsaved edits/);
});

test("save refuses new files upstream's .gitignore would drop; status warns; generated files don't count", () => {
  const f = fixture({
    "apps/server/src/main.ts": "main\n",
    ".gitignore": "node_modules/\ndist/\nrelease/\n.t3\n*.log\n.env*\n",
  });
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/server/src/main.ts"), "main patched\n");
  // Generated output and dependencies are ignored on purpose and never block a save.
  fs.mkdirSync(f.co("apps/server/dist"), { recursive: true });
  fs.writeFileSync(f.co("apps/server/dist/main.js"), "built\n");
  fs.mkdirSync(f.co("node_modules/pkg"), { recursive: true });
  fs.writeFileSync(f.co("node_modules/pkg/index.js"), "dep\n");
  fs.writeFileSync(f.co("apps/server/debug.log"), "log\n");
  fs.mkdirSync(f.co(".t3/userdata"), { recursive: true });
  fs.writeFileSync(f.co(".t3/userdata/state.sqlite"), "db\n");
  fs.writeFileSync(f.co(".env"), "T3CODE_DEV_AUTH_TOKEN=x\n");
  fs.mkdirSync(f.co("release"), { recursive: true });
  fs.writeFileSync(f.co("release/t3.tar.gz"), "archive\n");
  assert.equal(save(f.ctx), true);

  // A new source file whose path upstream ignores would silently go missing.
  fs.mkdirSync(f.co("apps/server/src/release"), { recursive: true });
  fs.writeFileSync(f.co("apps/server/src/release/notes.ts"), "export {};\n");
  fs.writeFileSync(f.co(".env.example"), "KEY=\n");
  assert.throws(
    () => save(f.ctx),
    (e: unknown) => e instanceof UserError && /\.build\/t3code\/\.env\.example\n {2}\.build\/t3code\/apps\/server\/src\/release\/$/.test(e.message),
  );
  status(f.ctx);
  assert.match(f.output(), /save` refuses[\s\S]*\.env\.example\n {2}apps\/server\/src\/release\//);

  // Un-ignoring it in the .gitignore makes it part of the change.
  fs.rmSync(f.co(".env.example"));
  fs.appendFileSync(f.co(".gitignore"), "!apps/server/src/release/\n");
  assert.equal(save(f.ctx), true, f.output());
  assert.ok(fs.existsSync(f.patch("apps/server/src/release/notes.ts")));
});

test("check fails on a patch that adds an ignored file, and on a patch without a preamble", () => {
  const f = fixture({ "apps/server/src/main.ts": "main\n", ".gitignore": "release/\n" });
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/server/src/main.ts"), "main patched\n");
  save(f.ctx);
  // A hand-made patch adding apps/release/x.ts (save itself would never write it).
  fs.mkdirSync(path.join(f.ctx.patchesDir, "apps/release"), { recursive: true });
  fs.writeFileSync(
    f.patch("apps/release/x.ts"),
    "# Why: test.\ndiff --git a/apps/release/x.ts b/apps/release/x.ts\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..0f0b4c2a8c1b5d0d1b0c3b4c1d7c7d3c0b9b8b7a\n--- /dev/null\n+++ b/apps/release/x.ts\n@@ -0,0 +1 @@\n+x\n",
  );
  fs.writeFileSync(f.patch("apps/server/src/main.ts"), `#\n#   \n${read(f.patch("apps/server/src/main.ts"))}`);
  assert.equal(check(f.ctx), false);
  const out = f.output();
  assert.match(out, /patches\/apps\/release\/x\.ts\.patch \[ignored by upstream\]/);
  assert.match(out, /patches\/apps\/server\/src\/main\.ts\.patch \[no preamble\]/);
});

test("save keeps the preamble of a patch file that no longer parses", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/server/src/main.ts"), read(f.co("apps/server/src/main.ts")).replace("server 5\n", "server 5 patched\n"));
  save(f.ctx);
  const p = f.patch("apps/server/src/main.ts");
  // A bad merge left text before the diff: the file is corrupt, but its preamble is still ours.
  fs.writeFileSync(p, `# Why: we log differently.\n# Keep on upgrade.\n<<<<<<< ours\n${read(p)}`);
  assert.equal(readPatches(f.ctx.patchesDir).problems[0]?.kind, "corrupt");
  assert.equal(save(f.ctx), true);
  assert.match(read(p), /^# Why: we log differently\.\n# Keep on upgrade\.\ndiff --git /);
});

test("status lists rows by path, whatever their kind", () => {
  const f = base();
  sync(f.ctx);
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "x\n");
  fs.writeFileSync(f.co("zz.ts"), "z\n");
  save(f.ctx);
  fs.writeFileSync(f.co("apps/web/src/remove-me.ts"), "export const gone = true;\n");
  fs.writeFileSync(f.co("zz.ts"), "z2\n");
  fs.writeFileSync(f.co("aa.ts"), "a\n");
  process.env.FORCE_COLOR = "1";
  delete process.env.NO_COLOR;
  try {
    status(f.ctx);
  } finally {
    delete process.env.FORCE_COLOR;
    process.env.NO_COLOR = "1";
  }
  const rows = f.logs.filter((l) => /^ {2}\S/.test(l.replace(/\x1b\[[0-9;]*m/g, ""))).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim().split(/\s+/)[1]);
  assert.deepEqual(rows, ["aa.ts", "apps/web/src/remove-me.ts", "zz.ts"]);
});


test("shared board packages sync as excluded inputs, including source removals", () => {
  const f = fixture({ "packages/upstream/index.ts": "export {};\n" });
  for (const name of ["boards-core", "boards-ui"]) {
    const dir = path.join(f.ctx.packagesDir, name, "src");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.ts"), "export const shared = true;\n");
  }
  assert.equal(sync(f.ctx), true);
  const copied = f.co("packages/t3m-boards-core/src/index.ts");
  assert.equal(fs.readFileSync(copied, "utf8"), "export const shared = true;\n");
  assert.equal(sh(f.ctx.checkout, "status", "--porcelain"), "");
  assert.equal(save(f.ctx), true);
  assert.equal(check(f.ctx), true);
  assert.equal(fs.existsSync(f.patch("packages/t3m-boards-core/src/index.ts")), false);
  fs.rmSync(path.join(f.ctx.packagesDir, "boards-core/src/index.ts"));
  assert.equal(sync(f.ctx), true);
  assert.equal(fs.existsSync(copied), false);
  const exclude = fs.readFileSync(f.co(".git/info/exclude"), "utf8");
  assert.equal(exclude.split("/packages/t3m-boards-core/").length, 2);
});
