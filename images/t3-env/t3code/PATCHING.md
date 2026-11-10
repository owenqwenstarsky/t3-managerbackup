# Changing T3 Code

T3 Manager runs a patched [T3 Code](https://github.com/pingdotgg/t3code). This
directory holds no T3 Code source, only:

| Path | What |
| --- | --- |
| `upstream.json` | The upstream repo, the pinned commit and the release version stamped into the build |
| `patches/<upstream path>.patch` | One `git diff` per changed upstream file, against the pin, stored at that file's path |
| `.build/t3code/` | (gitignored) the upstream checkout with every patch applied. **This is where you edit.** |
| `dist/` | (gitignored) the build: the same self-contained folder upstream releases |

Run every command from this directory (`images/t3-env/t3code`). Node 24 or newer.

## Rules

1. **Never edit `.patch` files by hand.** Edit the code in `.build/t3code/`, then run
   `npm run save`. It regenerates every patch from the checkout.
2. **One patch per file, always cumulative.** A file's patch holds *all* our changes
   to that file. A second change to the same file updates the same patch. There are
   no per-feature patches.
3. **Commit only `patches/` and `upstream.json`.** Never commit `.build/` or `dist/`.
4. **Say why.** Lines starting with `#` at the top of a patch are a free-text preamble,
   and `save` keeps them. Write one line on why we patch that file, so whoever
   merges the next upstream knows what to preserve.
5. Before you commit, `npm run check` must pass.

## Make a change

```bash
npm run sync                 # .build/t3code = pinned commit + every patch
# edit files in .build/t3code (a normal git checkout: run upstream's own tests and
# dev server there, e.g. `pnpm install && pnpm test` with Node from its engines.node)
npm run save                 # writes patches/ (added / updated / removed are listed)
npm run check                # every patch applies to the pin and is normalized
npm run build                # optional: full build into dist/ (needs patchelf, libsecret-1-dev, cargo)
git add patches upstream.json && git commit
```

New files, deleted files, mode changes and binary files all work. A rename is
saved as a delete plus an add. `npm run status` shows what's in the checkout but
not yet saved.

## Merge a newer upstream

```bash
npm run upgrade -- main      # or a tag (v0.1.8) or a commit sha
```

`upgrade` writes the new commit to `upstream.json`, checks it out, and 3-way merges
every patch onto it. Then one of two things happens:

- **Everything applied:** it re-saves `patches/` against the new pin and you're done.
  Run `npm run check`, `npm run build`, and commit.
- **Something didn't:** it lists two kinds of file:
  - **Conflicted files.** These hold markers:
    ```
    <<<<<<< upstream 871b00907d0b
    upstream's new code
    =======
    our patched code
    >>>>>>> t3m patch
    ```
    Edit each file so it has upstream's new behaviour *and* our change. Then remove
    every marker.
  - **Failed patches.** These usually mean the target file was deleted or moved upstream.
    The old patch file still shows what we changed. Re-make that change wherever the
    code went. If the change is no longer needed, drop it.

  Then:
  ```bash
  npm run save               # refuses while markers remain
  npm run save -- --drop-failed   # only if you're deliberately dropping a failed patch
  npm run check
  npm run build
  git add patches upstream.json && git commit
  ```

If upstream's `engines.node` changed, also update `T3CODE_NODE` in
`images/t3-env/Dockerfile`. The image build stops and names the version it needs.

## When something fails

Every failure names the patch and what went wrong:

| Report | Meaning | What to do |
| --- | --- | --- |
| `hunk doesn't match` | Upstream changed the lines the patch edits. The report shows the hunk, the current upstream lines there, and the upstream commits that touched the file | `npm run sync -- --3way`, resolve the markers, `npm run save` |
| `target missing upstream` | The file was deleted or moved upstream | Re-make the change where the code went, then `npm run save -- --drop-failed` |
| `target already exists upstream` | We add a file that upstream now also has | Merge ours into upstream's file, then `npm run save` |
| `wrong location` | A patch is stored under a different path than the file it changes | Move it, or `npm run sync && npm run save` |
| `corrupt patch` / `not normalized` | A patch was edited by hand | `npm run sync && npm run save` (re-make the edit in the checkout if sync fails) |
| `unsaved edits … would discard them` | `sync` or `upgrade` would lose work in `.build/t3code` | `npm run save` first, or pass `--force` to throw the edits away |

A plain `sync` checks every patch first and applies nothing if any fail, so the
checkout is never left half-patched. While it's in that state, `save` refuses to
run, because saving would delete every patch.

**A `.patch` conflicts when you merge T3 Manager branches.** Don't merge the
diff hunks as text. Keep one side's version of the patch file, run `npm run sync`,
redo the other side's change in `.build/t3code`, then run `npm run save`.

## Commands

| Command | Does |
| --- | --- |
| `npm run sync [-- --force] [-- --3way]` | Reset the checkout to the pin and apply every patch |
| `npm run save [-- --drop-failed]` | Regenerate `patches/` from the checkout |
| `npm run status` | Show unsaved and unapplied changes |
| `npm run check` | Apply every patch to a scratch index at the pin; confirm each is normalized (CI runs this) |
| `npm run upgrade -- <ref> [--force]` | Move the pin and 3-way merge the patches |
| `npm run build [-- --force]` | `sync`, then upstream's release build, then unpack into `dist/` |
| `npm run clean` | Remove `.build/` and `dist/` |
| `npm test` | Tests for these scripts |

Pass options after `--` (`npm run sync -- --force`). Otherwise npm keeps them for itself.

## How the build works

`npm run build` follows upstream's release workflow, in `.build/t3code`, with the
exact Node from upstream's `engines.node` (it uses `mise` to get that version
when needed) and the exact pnpm from `packageManager`:

1. Install dependencies (`pnpm install --frozen-lockfile`).
2. Stamp the version from `upstream.json` (`scripts/update-release-package-versions.ts`).
3. Build (`vp run build:desktop`).
4. Build the Rust resource monitor (`cargo build`).
5. Brand the web client.
6. Build the executable (`cli.ts build-exe`).
7. Package it (`build-cli-archive.ts`).

It then unpacks the Linux archive into `dist/` and writes `dist/t3m-build.json`,
which records the commit and a digest of the patches. Afterwards the checkout is
put back to the pin plus patches. The image's `t3code` build stage runs the same
command.

If upstream changes its release steps, update `scripts/lib/build.ts` to match
`.github/workflows/release-desktop.yml`.
