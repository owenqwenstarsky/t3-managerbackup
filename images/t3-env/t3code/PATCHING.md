# Changing T3 Code

T3 Manager runs a patched [T3 Code](https://github.com/pingdotgg/t3code). This
directory holds no T3 Code source, only:

| Path | What |
| --- | --- |
| `upstream.json` | The upstream repo, the pinned commit and the release version stamped into the build |
| `patches/<upstream path>.patch` | One `git diff` per changed upstream file, against the pin, stored at that file's path |
| `.build/t3code/` | (gitignored) the upstream checkout with every patch applied. **This is where you edit.** |
| `dist/` | (gitignored) the build: the same self-contained folder upstream releases |
| `dist-desktop/` | (gitignored) desktop installers from `npm run build:desktop`, one folder per platform and arch |

Run every command from this directory (`images/t3-env/t3code`). Node 24 or newer.

## Rules

1. **Never edit `.patch` files by hand.** Edit the code in `.build/t3code/`, then run
   `npm run save`. It regenerates every patch from the checkout.
2. **One patch per file, always cumulative.** A file's patch holds *all* our changes
   to that file. A second change to the same file updates the same patch. There are
   no per-feature patches.
3. **Commit only `patches/` and `upstream.json`.** Never commit `.build/`, `dist/` or `dist-desktop/`.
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
| `npm run build:desktop [-- --platform linux\|win\|mac] [--arch x64\|arm64] [--no-cloud] [--force]` | `sync`, then the T3 Manager desktop installers into `dist-desktop/<platform>-<arch>/` (see [Desktop builds](#desktop-builds)) |
| `npm run digest` | Print the build digest (pin, patches, shared packages) a build bakes in; the desktop updater compares it |
| `npm run clean` | Remove `.build/`, `dist/` and `dist-desktop/` |
| `npm test` | Tests for these scripts |

Pass options after `--` (`npm run sync -- --force`). Otherwise npm keeps them for itself.

## How the build works

`npm run build` follows upstream's release workflow, in `.build/t3code`, with the
exact Node from upstream's `engines.node` (it uses `mise` to get that version
when needed) and the exact pnpm from `packageManager`:

1. Install dependencies (`pnpm install --frozen-lockfile`).
2. Stamp the version from `upstream.json` (`scripts/update-release-package-versions.ts`).
3. Build (`vp run build:desktop:bundle` when upstream has it, else `vp run build:desktop`).
4. Build the Rust resource monitor (`cargo build`).
5. Brand the web client.
6. Build the executable (`cli.ts build-exe`).
7. Package it (`build-cli-archive.ts`).

It then unpacks the Linux archive into `dist/` and writes `dist/t3m-build.json`,
which records the commit and a digest of the patches. Afterwards the checkout is
put back to the pin plus patches. The image's `t3code` build stage runs the same
command.

Both builds also bake that digest and the build time into the server and web
bundles (`T3M_PATCHES_SHA256`, `T3M_BUILT_AT`). The server reports them as
`t3mBuild` in its environment descriptor. When a client talks to a server with a
different, newer build, it shows a notice in the composer, because both report
the same upstream version and upstream's version check can't tell them apart.
This catches a desktop app built before the server's newest patches. Dev builds
have no stamp and never show the notice. The digest also covers the upstream
commit, so a pin bump that touches no patched file still changes it. The stamp
lives in the patches whose preamble starts with "Build stamp"
(`apps/server/vite.config.ts`, `apps/web/vite.config.ts`, `vite-env.d.ts`,
`ServerEnvironment.ts`, `packages/contracts/src/environment.ts`, `t3mBuildSkew.ts`,
`useSystemComposerBanners.tsx`).

If upstream changes its release steps, update `scripts/lib/build.ts` to match
`.github/workflows/release-desktop.yml` (and `scripts/lib/desktop.ts` to match
its "Build desktop artifact" step).

## Desktop builds

`npm run build:desktop` builds the patched checkout into a desktop app named
**T3 Manager**. It behaves like official T3 Code with our patches, installs
next to it, and updates itself by rebuilding from this repo (see
[Desktop updates](#desktop-updates)).

| Platform | Command | Host | Output in `dist-desktop/<platform>-<arch>/` |
| --- | --- | --- | --- |
| Linux | `npm run build:desktop` | Linux, same arch | `T3-Manager-<version>-<arch>.AppImage` and `.deb` (package `t3manager`) |
| Windows | `npm run build:desktop -- --platform win` | Linux x64 (cross-build) | `T3-Manager-<version>-x64.exe` (NSIS installer) |
| Windows | `npm run build:desktop` | Windows, same arch (native) | `T3-Manager-<version>-<arch>.exe`, without the WSL runtime |
| macOS | `npm run build:desktop` | a Mac | `T3-Manager-<version>-<arch>.dmg` and `.zip` |

Each output folder also has `t3m-build.json`: commit, patch digest, target,
app id, whether T3 Connect is on, and a sha256 per file.

Builds are unsigned: Windows SmartScreen warns on first run, and macOS needs
right-click → Open (or `xattr -dr com.apple.quarantine "/Applications/T3 Manager.app"`).

**Tools.** Besides Node 24+ (the build fetches upstream's exact Node with `mise`):

- **Linux:** git, cargo, cc, make, python3, pkg-config with `libsecret-1-dev`, ImageMagick, the host's Rust target, and Electron's runtime libraries (`libgtk-3-0t64 libnss3 libasound2t64 libgbm1`), because packaging runs the built app once to warm its compile cache.
- **Windows:** also everything `npm run build` needs (patchelf, ldd, tar), since it embeds the Linux CLI archive as its WSL runtime, plus `cargo install --locked cargo-xwin` and `rustup target add x86_64-pc-windows-msvc`. cargo-xwin downloads the MSVC CRT and Windows SDK on first use.
- **macOS:** Xcode command line tools (clang, sips, iconutil) and the Rust target for the arch.
- **Windows (native):** Git for Windows, Rust with the MSVC target (`rustup target add x86_64-pc-windows-msvc`), Python 3, and Visual Studio Build Tools with the C++ workload (node-gyp). Upstream's exact Node comes from `mise`, or put that version on PATH. A native build leaves out the WSL runtime (the Linux CLI archive), which upstream treats as optional: the T3 Manager app never runs a local environment, in WSL or not.

The build checks them all before the long JS build, and names what's missing.
It also downloads Electron and electron-builder's packaging tools.

**What it does.** It runs the same install, version stamp and JS bundle steps as
`npm run build`, with upstream's public T3 Connect config (Clerk key, relay URL)
read from its `.env.example`, as upstream's release does. Pass `--no-cloud` to
leave T3 Connect out. Windows then builds the Linux CLI archive and the
Windows resource monitor (`cargo xwin`). Every platform finishes with upstream's
`scripts/build-desktop-artifact.ts --skip-build`.

For Windows, electron-builder's bundled NSIS 3.0.4 `makensis` crashes ("stack
smashing detected") on `!include` paths over about 275 characters. A checkout
under a deep folder plus pnpm's `app-builder-lib@…_patch_hash=…` folder name
gets there. The build therefore points `ELECTRON_BUILDER_NSIS_DIR` at
`.build/tools/nsis`, a copy of that same bundle whose `makensis` first swaps
the long `app-builder-lib` path for a short symlink in `/tmp`
(`prepareNsis` in `scripts/lib/desktop.ts`).

**No release feed.** Upstream writes an electron-updater feed (`app-update.yml`)
only when the build sees `GITHUB_REPOSITORY` or `T3CODE_DESKTOP_UPDATE_REPOSITORY`.
`desktopBuildEnv` in `scripts/lib/desktop.ts` clears those, plus every signing
variable. After packaging, the build fails if any `latest*.yml` or
`app-update.yml` was written, or if the deb contains one. The app updates
through [Desktop updates](#desktop-updates) instead.

### Identity patches

These patches make T3 Manager a separate app. Keep them when merging upstream,
and if upstream adds a new place that names the app or its folders, patch it too:

| Patch | Keeps separate |
| --- | --- |
| `scripts/build-desktop-artifact.ts` | App id `com.bloxblast.t3manager` (mac bundle id, Windows NSIS GUID and AppUserModelId), artifact names, Linux executable `t3manager` and `StartupWMClass` `com.bloxblast.T3Manager` (the window class Electron derives from the desktop entry name), deb package `t3manager` and its metainfo |
| `apps/desktop/package.json` | Product name "T3 Manager" (exe, .app, DMG title, `/opt/T3 Manager`) |
| `apps/desktop/src/app/DesktopEnvironment.ts` | Display name, and the Windows AppUserModelId (must equal the app id) |
| `apps/desktop/src/app/DesktopStatePaths.ts` | T3 home `~/.t3manager`: the local backend's database, lock, logs, tokens and saved environments |
| `apps/desktop/src/app/DesktopUserData.ts` | Electron profile `t3manager` / `t3manager-dev`; on Windows it never copies the official app's safeStorage key |
| `apps/desktop/src/app/DesktopEarlyElectronStartup.ts` | Linux desktop entry / Wayland app id `com.bloxblast.T3Manager.desktop` |
| `apps/desktop/src/app/DesktopLegacyLocalStorage.ts` | No import of the official app's v1 localStorage |
| `apps/desktop/resources/linux/com.bloxblast.t3manager.metainfo.xml` (new) | AppStream metadata for the deb |

`test/desktop.test.ts` checks that the app id and deb name in
`scripts/lib/desktop.ts` match the patches.

**Shared on purpose:** the `t3code://` link scheme. It is the renderer's own
origin, which T3 servers trust for cookie sessions (upstream
`apps/server/src/httpCors.ts`; bearer clients aren't origin-checked). Pairing links and the
Codex sign-in hand-off use it too. The cost: the OS sends `t3code://` links to
whichever of the two apps registered last. Also shared: the icons, the
snapshot helpers under `~/.local/share/t3code`, and the managed-policy file
location.

### T3 Manager sign-in

The desktop app can sign in to a T3 Manager dashboard and pair every environment
the account can see (the dashboard side is `apps/dashboard/server/desktopauth.ts`).
Keep these when merging upstream:

| Patch | Does |
| --- | --- |
| `apps/desktop/src/t3manager/T3ManagerAccount.ts` (new) | Browser sign-in (authorization code + PKCE, loopback callback), the safeStorage-encrypted account file `<stateDir>/t3manager-account.json`, and the dashboard's desktop API |
| `apps/desktop/src/ipc/methods/t3Manager.ts` (new), `ipc/channels.ts`, `ipc/DesktopIpcHandlers.ts`, `preload.ts`, `packages/contracts/src/ipc.ts` | One IPC channel, `desktop:t3-manager`, exposed as the optional `desktopBridge.t3Manager` |
| `apps/web/src/t3manager/` (new) | The store and sync (`reconcile.ts` decides what to pair, enable, disable or forget), the welcome screen, the sidebar account chip and the Settings → Environments section |
| `apps/web/src/routes/__root.tsx`, `components/sidebar/SidebarChrome.tsx`, `components/settings/ConnectionsSettings.tsx`, `settingsSearch.ts` | Mount points |

The callback is loopback rather than `t3code://` because that scheme is shared
with official T3 Code. Environments are added through upstream's own
`connectPairing`, so they're ordinary saved environments; hiding one is
upstream's enable switch.

### Desktop updates

The app updates itself from this repo instead of a release feed. The build bakes in
its digest (`T3M_PATCHES_SHA256`, the same value `npm run digest` prints) and the repo
and branch to follow: `T3M_UPDATE_REPO` (default
`https://git.taile67276.ts.net/BloxBlast/t3-manager.git`) and `T3M_UPDATE_BRANCH`
(default `master`). Set either variable when you build to point the app elsewhere.
A rebuilt app keeps following the same source.

- **Check** (15 seconds after launch, then every 6 hours, or from Settings or the menu):
  keeps a shallow clone in `<T3 home>/updater/t3-manager` (`~/.t3manager/updater`), fetches the
  branch, runs `npm run digest` there and offers an update when it differs from the app's.
- **Download** (only when clicked) runs `node scripts/t3code.ts build-desktop` in that clone.
  Upstream's progress bar follows the build's `[n/total]` steps. The output is in
  `<T3 home>/logs/desktop-update-build.log`. The clone keeps `.build/` (the upstream
  clone, `node_modules`) between updates, so it takes several GB.
- **Restart to update** installs what the build made. On Windows it runs the NSIS installer
  silently, which starts the app again. On macOS a script swaps the `.app` once the app has
  quit, then reopens it. On Linux it replaces the running AppImage, or runs
  `pkexec dpkg -i` for a deb install. Anything else is left for you to install by hand.

Each machine needs the [desktop build tools](#desktop-builds) for its platform, plus Node 24
or newer on PATH. The Gitea token goes in Settings → Connections → T3 Manager → Desktop app
updates. It is stored encrypted with safeStorage in `<T3 home>/t3manager-updater.json`
(it isn't saved without a keyring). It is sent only to the clone and fetch, as an
`Authorization: token` header scoped to the repo's origin through `GIT_CONFIG_*`
variables. It never goes in argv, the remote URL, `.git/config` or the build.

| Patch | Does |
| --- | --- |
| `apps/desktop/src/t3manager/T3ManagerUpdates.ts` (new) | The updater: a replacement for upstream's `DesktopUpdates` service, so upstream's update button, sidebar pill and menu item drive it |
| `apps/desktop/src/main.ts` | Uses `T3ManagerUpdates.layer` instead of upstream's `DesktopUpdates.layer` |
| `apps/desktop/vite.config.ts` | Bakes the digest, repo and branch into the main process |
| `ipc/methods/t3Manager.ts`, `preload.ts`, `packages/contracts/src/ipc.ts`, `apps/web/src/t3manager/T3ManagerAccountSection.tsx` | The token ops (`getUpdaterToken` returns only whether one is saved) and the Settings row |

When merging upstream, keep `T3ManagerUpdates` matching upstream's `DesktopUpdates`
service interface.

### Local environment

The T3 Manager desktop app only talks to remote environments: it never starts a
local T3 Code server, and the user can't turn one on. This reuses upstream's
"Local environment off" mode (`DesktopApp.ts` skips the backend pool, and the
web client reads `desktopBridge.getLocalEnvironmentEnabled()`), with the setting
pinned off. Keep these when merging upstream:

| Patch | Does |
| --- | --- |
| `apps/desktop/src/settings/DesktopAppSettings.ts` | `localEnvironmentEnabled` defaults to `false`, ignores a saved `true`, and `setLocalEnvironmentEnabled` can't turn it on |
| `apps/desktop/src/ipc/methods/localEnvironment.ts` | Turning it on over IPC fails with `LocalEnvironmentLockedError`; nothing relaunches |
| `apps/web/src/components/settings/LocalEnvironmentSetting.tsx` | Settings → This app shows the row locked off ("Turned off in T3 Manager") with no confirm dialog |
| `apps/web/src/components/HostedEmptyState.tsx`, `settingsSearch.ts` | The empty home screen and the settings search don't offer to turn it back on |
| `apps/desktop/src/app/DesktopApp.ts`, `ipc/methods/cliCommand.ts`, `apps/web/src/components/settings/CliCommandSettingsRow.tsx` | The `t3` command runs a local server in `~/.t3manager`, so with the local environment off it isn't installed on first launch, startup doesn't refresh an existing launcher (upstream's `DesktopCliShim.install` in the local-environment-off branch), install and add-to-PATH fail with `CliCommandUnavailableError`, and Settings shows it only so an older build's install can be removed |

If upstream adds another way to start a local backend (a new setting, flag,
IPC method or command), make sure it stays off too.

## Translations

Upstream translates the app with General Translation (`msg()`, `useGT()`, `<T>`; catalogs in
`apps/{web,mobile,desktop}/src/i18n/translations`, checked by `vp run i18n:check`). Our own
copy stays plain English strings: a new `msg()` key would need an entry in every locale
catalog, or `i18n:check` fails. Upstream's `t3code/no-untranslated-copy` lint flags those
strings; neither our build nor CI runs it. When merging, keep upstream's `msg()`/`gt()` calls
for upstream's text and add ours beside them as plain strings.

## Thread sharing

T3 Manager shares replace upstream's guest links (the dashboard side is
`apps/dashboard/server/shares.ts`; the design is in `docs/architecture.md` →
Thread sharing). Keep these when merging upstream:

| Patch | Does |
| --- | --- |
| `packages/contracts/src/t3mShare.ts` (new), `rpc.ts`, `clientRpcPermissions.ts`, `composerContext.ts` | Share types, the `t3m.share.*` RPCs (`prepare`, `confirm`, `stop`, `listForThread`, `incoming`; `create` only tells older desktop apps to update) and `context.sharedBy` |
| `apps/server/src/t3m/` (new) | Grants and pending-share tables (`t3m_share_grants`, `t3m_share_pending`), recipient sessions, the dashboard client and the reactor that ends shares on settle, archive, delete and expiry. `ShareRedaction.ts`: what a share session sees of the owner's providers |
| `packages/contracts/src/ipc.ts`, `apps/desktop/src/t3manager/T3ManagerAccount.ts`, `ipc/methods/t3Manager.ts`, `preload.ts` | The desktop app shares as the signed-in person (`T3ManagerSharesOp`: `users`, `create`, `incoming` to `/api/desktop/v1/shares`). The environment's proxy key never creates shares or sees credentials: agents can read it |
| `apps/server/src/auth/RpcAuthorization.ts` | `SHARE_RPC_POLICY`: every RPC method must be classified for share sessions, so **a method upstream adds won't compile until you pick its policy** (default to `deny`; pull request and issue RPCs are all denied, since they act with the owner's sign-ins) |
| `apps/server/src/auth/EnvironmentAuth.ts`, `ws.ts`, `orchestration-v2/http.ts`, `assets/` | The HTTP allowlist, filtered shell and thread routes, redacted server config, `sharedBy` stamping and the mode ceiling |
| `apps/web/src/t3manager/share*.ts`, `ThreadShareCoordinator.tsx` (new) | Incoming shares (desktop sign-in only; a browser gets a toast to use the desktop app) and the connections to owners' environments |
| `apps/web/src/components/chat/ThreadShareDialog.tsx` (new), `Sidebar*.tsx`, `ChatView.tsx`, `ChatHeader.tsx` | The Share dialog, the Shared section and the per-thread gating |
| `ws.ts`, web `CommandPalette.tsx`, `threadActionMenu.logic.ts`, `LabsSettingsPanel.tsx`, mobile `useCanShareWithGuest.ts` | Upstream's guest links are off: `guestShareCreate` always fails, and neither web nor mobile offers "Share with guest" |

When upstream adds an RPC a thread view calls on connect, check a shared
thread still loads: a denial there shows up as a disabled composer or an
empty panel, not as an error.

## Boards

T3 Manager's boards link a card to one thread (the dashboard side is
`apps/dashboard/server/boards*.ts` and `boardplan.ts`; the design is in
`docs/architecture.md` → Boards). Keep these when merging upstream:

| Patch | Does |
| --- | --- |
| `packages/contracts/src/orchestratorMcp.ts`, `apps/server/src/mcp/OrchestratorMcpService.ts` | Optional `interactionMode` on `t3_thread_send`: Implement leaves plan mode in the same thread, Request changes stays in it. Capped at the caller's mode like everything else. Optional `notification` (outside clients only, refused from threads): the dashboard's card watch wakes are sent as server-created notification messages, queued behind a running turn like a PR watch's |
| `apps/server/src/orchestration-v2/ThreadManagementService.ts` | `sendToThread` passes an optional `notification` into `message.dispatch` |
| `apps/server/src/t3m/Board*.ts` (new) | The dashboard client (`/api/env/boards`, proxy key) and the reactor that sends snapshots (state, mode, finished plan, PRs) of linked threads |
| `apps/server/src/server.ts` | Starts the reactor |
| `apps/server/src/mcp/toolkits/board/` (new), `McpHttpServer.ts` | The `board_*` tools for thread agents: read, search, update (title and description too), comment, link, `board_item_create` (a card for the calling thread, linked and watched), `board_item_watch` / `board_item_unwatch`. Never delete. Hidden from outside MCP clients. Parameterless tools leave out `parameters`: an explicit empty `Schema.Struct({})` advertises an invalid input schema and clients reject the whole server. Numbers use `Schema.Int`/`Schema.Finite`, never `Schema.Number` (it advertises `"Infinity"`/`"NaN"` strings, and clients then send strings) |

| `packages/contracts/src/t3mBoards.ts` (new), `rpc.ts`, `clientRpcPermissions.ts`, `apps/server/src/t3m/BoardUi.ts` (new), `ws.ts`, `RpcAuthorization.ts`, `RpcInstrumentation.ts`, `client-runtime/src/state/server.ts` | One RPC, `t3m.boards.call`, that only **reads** (`/api/env/boards/view`). The proxy key is readable by agents, so the environment never changes boards. Share sessions are denied it |
| `packages/contracts/src/ipc.ts`, `apps/desktop/src/t3manager/T3ManagerAccount.ts`, `apps/desktop/src/ipc/methods/t3Manager.ts`, `apps/desktop/src/preload.ts` | Board changes (`T3ManagerBoardsOp`: card edits, comments, links, threads, Plan/Run with models, Implement, an environment's model list, delete, admin board settings, the review bot's Run/Stop, dependencies, archive, and thread transcripts) sent by the desktop main process with the person's T3 Manager sign-in to `/api/desktop/v1/boards`. The renderer names an operation; `boardsRequest` maps it to a fixed route |
| `apps/web/src/t3manager/boards/` (new), `routes/_chat.boards.tsx` (new), `routeTree.gen.ts` | The `/boards` view, one file per piece like the dashboard's `components/boards/` (boards list, board view with filters, Kanban, Table, card panel, plan section with the Done summary, links, review verdict, dependencies, activity, board settings, new card, the model picker; pure helpers in `boards.logic.ts`), the thread header chip (like a PR's: watch / stop watching, remove from card) with **Add to board**, and the sidebar badge. Changes go through `changeBoards` (the desktop sign-in); without one the view is read-only. A card thread in another environment (or one that's gone) opens as a masked, read-only transcript, also through the desktop sign-in. Regenerate `routeTree.gen.ts` instead of merging it by hand |
| `ChatHeader.tsx`, `SidebarChrome.tsx`, `SidebarThreadRow.tsx`, `sidebar/mainAppLocation.ts` | Where the chip, the Boards entry and the badge show. The Boards entry appears once any environment answers board requests (in the desktop app the primary environment is the local server, which never does), and the page opens on one that does (`boards/environments.logic.ts`) |

The reactor reads `plan.updated` (proposed plans that aren't `draft`),
`run.*`, `thread.interaction-mode-updated`, the settle/archive/delete events
and `thread.pull-request-link-updated`. Events of threads it doesn't follow yet
(a card an agent just created) trigger an early reconcile. A thread the projection
store no longer has is reported `deleted`. When upstream renames one of these or
changes `OrchestrationV2PlanArtifact`, update `BoardSnapshot.ts` and its test.

## Plan mode and the context window meter

Upstream removed the Build/Plan toggle and the composer's context window meter
(pingdotgg/t3code#33131). We restore both behind Settings → Labs → Legacy
(`planModeEnabled`, `contextWindowMeterEnabled`, both off by default): boards
plan in plan mode. Every patch for this starts its preamble with "Restores plan
mode" or "Restores the composer context window indicator". Keep these when
merging upstream:

| Patch | Does |
| --- | --- |
| `packages/contracts/src/settings.ts` | The two Legacy settings |
| `apps/web/src/components/chat/*` (composer, controls, `useComposerSend.ts`, `useProposedPlanSend.ts`, `ContextWindowMeter*`), `ChatView*.ts(x)`, `composer-logic.ts`, `proposedPlan.ts`, `session-logic.ts`, `modelSelection.ts`, `providerModels.ts` | The toggle (Shift+Tab, `/plan`, `/default`), plan follow-up (Implement / Refine in the same thread), the meter. With the setting off, every send is Build mode and the picker hides plan choices (OpenCode's `agent`, an ACP agent's `_t3/session-mode`); with it on, those choices follow the toggle in the picker and in sends (`planLinkedSelect`, `withPlanLinkedSelections` in `providerModels.ts`; a send keeps an ACP build mode for the server to restore, but drops OpenCode's agent in plan mode since an explicit agent wins) |
| `apps/web/src/components/settings/*` (`LabsSettingsPanel.tsx`, `SettingsPanels.tsx`, `settingsSearch.ts`, …) | The Legacy rows; Restore defaults resets both |
| `apps/mobile/src/**` (`legacy-plan-mode.ts`, `use-legacy-plan-mode-enabled.ts`, `use-thread-composer-state.ts`, `ThreadRouteScreen.tsx`, new task flow) | `/plan` and `/default` on mobile, only with the setting on; otherwise sends are Build mode, as on web |
| `apps/desktop/src/settings/*`, `docs/user/*.md` | Desktop settings sync and the user docs |

## Setting locks

T3 Manager locks settings for every environment (the dashboard side is
`apps/dashboard/server/locks.ts`; the design is in `docs/architecture.md` →
Setting locks). Keep these when merging upstream:

| Patch | Does |
| --- | --- |
| `packages/contracts/src/t3mLocks.ts` (new), `server.ts` | Lock types, `t3mLocks` on the server config and on `settingsUpdated`. No lock RPCs: changes go through the desktop app's sign-in (`T3ManagerLocksOp` in `ipc.ts`, `/api/desktop/v1/locks`), never the environment's key |
| `apps/server/src/t3m/SettingLocks.ts` (new), `server.ts` | Long-polls the dashboard, caches the list and reports the catalog |
| `apps/server/src/serverSettings.ts` | Lays live server locks over settings (`t3mOverlay`) and vets writes against them, next to the policy file's `managed`. **Keep both overlays** when upstream changes how managed settings apply |
| `apps/server/src/ws.ts` | `t3mLocks` in config and `settingsUpdated` (stripped for share sessions) |
| `packages/client-runtime/src/state/serverConfigProjection.ts`, `state/server.ts` | Applies live locks to the cached config; the lock commands |
| `apps/web/src/state/t3mLocks*.ts` (new), `hooks/useSettings.ts`, `hooks/useTheme.ts`, `themePalette.ts`, `appInit.tsx` | Applies device-setting and theme locks over saved values (connected environments' lists first, never a share-only connection's); writes to locked keys are dropped and theme editor previews pause. Lock changes: `changeT3mLocks` through the desktop bridge, admins only |
| `apps/web/src/components/settings/T3mLockButton.tsx` (new), `settingsLayout.tsx` | `SettingsRow`'s `clientSettingKeys`, the admin lock button and "Locked by" |
| `apps/web/src/components/settings/*` (Appearance, Chat/General/Diffs in `SettingsPanels.tsx`, Typography, Integrations, Labs, Voice, Notifications) | `clientSettingKeys` on rows that show device settings |
| `apps/web/src/t3manager/SettingLocksPanel.tsx`, `routes/_chat.settings.locks.tsx`, `routeTree.gen.ts`, `SettingsSidebarNav.tsx`, `settingsSearch.ts` | The Server-wide locks page |

When upstream adds a settings row for a device setting, give it
`clientSettingKeys` so admins can lock it, unless desktop's native side reads
it from disk (add those to `T3M_UNLOCKABLE_CLIENT_KEYS` instead). A row that only passes
`settingKeys` (server settings) gets the lock button already.


### Shared Boards packages

Boards components and domain helpers live in the T3 Manager workspace at
`packages/boards-ui` and `packages/boards-core`. `sync` copies their sources to
`.build/t3code/packages/t3m-boards-ui` and `t3m-boards-core`. These paths are in
that checkout's `.git/info/exclude`: `save`, `check` and `status` continue to
operate on cumulative upstream patches only. Edit the workspace sources, then
run `sync` again to refresh the copies (save other checkout edits first).
`build` and `build:desktop` use the same sync, build the packages before the
upstream bundles, and include the shared sources in the build stamp digest.

When checking the patched checkout directly, run `pnpm install --frozen-lockfile`
then `pnpm --filter @t3m/boards-ui build` before upstream's web typecheck/tests.
The env image receives these sources via the BuildKit named context
`t3m-packages=packages`; `T3M_PACKAGES_DIR` names its mounted source directory.
