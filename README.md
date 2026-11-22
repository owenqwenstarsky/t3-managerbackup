# T3 Manager

Self-hosted control panel for handing out [T3 Code](https://github.com/pingdotgg/t3code)
environments over Tailscale.

- **Environments.** Each person gets a T3 Code server in its own Docker container.
  It joins your tailnet on its own (`t3-alice.your-tailnet.ts.net`) and is
  published over Tailscale HTTPS. A **Get pair link** button gives you a QR code
  and links for the T3 mobile app, app.t3.codes and the desktop app.
- **One model proxy for everyone.** Claude Code, Codex and Gemini CLI in every
  environment are preconfigured to use a bundled fork of
  [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). You add Claude,
  ChatGPT and Google Antigravity subscription accounts once in the dashboard,
  and nobody signs in inside their environment.
- **Shared code maps.** Track a repository and every agent can fetch one map of
  its codebase (layout, components, interfaces, build and test commands, where
  to start) with one MCP call, instead of sending out research agents first.
  Each push to the default branch updates the map in place with a fast model.
  An outdated map still comes back, with the commit it describes, so agents
  only read what changed since.
- **Thread sharing.** Share a thread with someone else on the dashboard, as
  read-only or read & send, for up to 24 hours, from the T3 Manager desktop app.
  It shows up under **Shared** in their desktop app's sidebar and stops when the
  thread is settled.
- **Setting locks.** Admins can lock any T3 Code setting (appearance, chat,
  environment settings) for everyone, from the dashboard or from a lock button
  in the T3 Manager desktop app. Nobody can change a locked setting, admins
  included, until it's unlocked.
- **Usage analytics.** Every request is recorded with:
  - environment, account and model
  - tokens: input, cache read, cache write, output, reasoning
  - latency and time to first token
  - status

  The dashboard charts this over any time range, with estimated cost,
  breakdowns, comparison with the previous period, a request log and CSV export.

```
Proxmox CT (Docker)
├── dashboard     tailnet node "t3-manager" ─ HTTPS ─ you
│   └─ drives Docker (through docker-guard), the proxy's management API, and each environment
├── docker-guard  the only holder of the Docker socket; allows only T3 Manager's own containers
├── proxy         internal only (t3-control), pools Claude / ChatGPT / Antigravity accounts, records usage
├── mcp-hub       MCP tools with credentials, the git/Gitea broker, and every environment's gateway
└── t3-env-<name> × N, each on its own network shared only with mcp-hub
    ├─ tailscaled (userspace) → node "t3-<name>", Tailscale Serve :443 → T3 Code
    ├─ t3 serve (user dev, loopback)
    ├─ Claude Code + Codex + Gemini CLI → http://t3m-gateway:8317 with a per-environment key
    └─ git and gt → http://t3m-gateway:8318 with the environment's own token (no org tokens inside)
```

## 1. One-time tailnet setup

In the [Tailscale admin console](https://login.tailscale.com/admin):

1. **DNS:** enable **MagicDNS** and **HTTPS Certificates**. T3's hosted app and
   mobile pairing need HTTPS, which Tailscale Serve provides.
2. **Access controls:** add a tag for the machines and let people reach them on
   443. Adapt this to your policy:

   ```jsonc
   "tagOwners": { "tag:t3": ["autogroup:admin"] },
   "grants": [
     { "src": ["autogroup:member"], "dst": ["tag:t3"], "ip": ["tcp:443"] }
   ],
   // Optional: for T3's "Open in VS Code" (see "Open in VS Code" below)
   "ssh": [
     { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:t3"], "users": ["dev"] }
   ]
   ```

   Every environment turns on Tailscale SSH, but nobody can use it until an
   `ssh` rule allows them. An SSH login is a shell as `dev` **without T3
   pairing**, so narrow `src` to the people who should have it (specific users
   or groups), or use `"action": "check"` to make them re-authenticate. Without
   an `ssh` rule, nothing changes except that T3's Open menu shows "No SSH
   route".

3. **Keys:** generate an auth key that is **reusable**, **pre-approved** and
   **tagged** `tag:t3`, and **not ephemeral** (an ephemeral node disappears when its
   container stops). New environments then join with no manual step. Without a
   key, each new environment card shows a Tailscale login link instead.

## 2. Host (Proxmox CT)

- Docker inside an LXC container needs **nesting** turned on (and `keyctl=1` for
  an unprivileged CT).
- Nothing Tailscale-specific is needed on the host. Every container runs
  Tailscale in userspace mode, so no `/dev/net/tun` and no `NET_ADMIN`.

## 3. Run it

```bash
git clone https://github.com/owenqwenstarsky/t3-manager.git
```

```bash
cd t3-manager/deploy && cp .env.example .env
```

Edit `.env` and set:

- `POSTGRES_PASSWORD` (`openssl rand -hex 24`)
- `PROXY_MANAGEMENT_PASSWORD` (`openssl rand -hex 32`)
- `TS_AUTHKEY`

Then:

```bash
docker compose up -d --build
```

Open the dashboard. It starts a short setup wizard. Enter the one-time setup
code it printed to its log, then create your admin account:

```bash
docker compose logs dashboard | grep -A2 "needs setting up"
```

### Upgrading from the single-password version

Older versions had one shared `ADMIN_PASSWORD`. Now there are user accounts,
kept in Postgres:

1. Add `POSTGRES_PASSWORD` to `.env`, and keep `ADMIN_PASSWORD` for now.
2. `git pull && docker compose up -d --build`.
3. Open the dashboard. The setup wizard asks for the old `ADMIN_PASSWORD` (or
   the setup code from the log), then:
   - creates your admin account
   - lists every environment by its old "Who is it for?" text, and lets you
     give each group to yourself or to a new user
   - shows each new user's temporary password once
4. Remove `ADMIN_PASSWORD` from `.env` afterwards; it isn't used any more.

### Upgrading to isolated environments and encrypted settings

This version moves the dashboard's settings into Postgres with encrypted
secrets, gives every environment its own network, and stops putting git and
Gitea tokens into environments. Before `git pull && docker compose up -d --build`:

1. Add `T3M_MASTER_KEY` to `.env` (`openssl rand -base64 32`) and keep a copy
   somewhere safe, apart from your database backups. Without it the dashboard
   generates `/data/master.key` in the `dashboard-data` volume and warns. Lose
   the key and every stored secret has to be entered again.
2. Optionally set `METRICS_TOKEN` (for `/metrics`) and `ENV_SUBNET_POOL` if
   `10.231.0.0/16` clashes with your network.

On its first start the dashboard imports `settings.json` into Postgres and
renames it to `settings.json.migrated.<timestamp>`. Check that the dashboard
reports ready (`docker compose ps` shows it healthy), then delete that file:
it still holds the old secrets in plaintext. From now on, back up with
`pg_dump` plus the master key.

Running environments are moved onto their own networks within a minute,
without an Update. Click **Update** on each environment afterwards anyway, so
it picks up the new container hardening.

Then **rotate the org git and Gitea tokens** in Settings → Git and
Settings → Gitea CLI. Earlier versions wrote them into every environment,
where anyone with `sudo` could read them. Environments now only get their own
hub token, and pushes to master/main are refused for everyone.

Lost the admin password? Run
`docker compose exec dashboard node dist/server/cli.js reset-admin <username>`.
It prints a new temporary password.

This builds three images: the proxy, the dashboard, and `t3-env:latest`, which
every environment runs. The `t3-env-image` service only exists to build that
image, so it exits right away.

`t3-env` ships every common toolchain (see [Inside an environment](#inside-an-environment)),
so it is big: about 10–13 GB, and 30–60 minutes for the first build. It also
builds T3 Code from source (the pinned upstream commit plus our patches, see
[`PATCHING.md`](images/t3-env/t3code/PATCHING.md)), which adds roughly 10–20 minutes the first time. Docker
stores it once on the host, not once per environment. Set `TOOLCHAINS=minimal`
in `.env` for one version of each language instead. Once the stack is up, the dashboard is at
`https://t3-manager.<your-tailnet>.ts.net` and `http://<host>:8080`.

## 4. Use it

1. **Accounts → Add Claude account / Add ChatGPT account / Add Google Antigravity account.**
   - ChatGPT uses a device code: open the link, type the code, done.
   - Claude opens its sign-in page. Afterwards, paste the `localhost` address
     your browser lands on into the box. It submits on paste.
   - Google Antigravity (Google AI Pro / Ultra) works the same way: sign in with
     Google, then paste the `localhost:51121` address the browser can't open.
     These accounts serve Gemini CLI's Gemini models; Claude Code keeps using
     only the Claude accounts.
2. **Users → New user** for each person, then **Environments → New
   environment.** Enter a name and pick who it's for. The card moves through
   *Starting → Joining tailnet → Ready*. Users see only their own
   environments: they can start, stop, update and pair them, but not create or
   delete them.
3. **Users → Default usage limits** (optional). Give everyone a 5-hour and a
   weekly budget, in dollars of API-equivalent usage, like a Claude or ChatGPT
   subscription. Each window starts at a user's first request. Users see their
   use as a percentage on **My usage**, and in T3 Code under Usage → Limits.
   When either window runs out, their environments' requests are refused until
   it resets. Admins can reset a user's windows (**⋯ → Reset**) or give
   someone different limits (**⋯ → Edit**).
4. **Get pair link.** The person scans the QR code with the T3 Code app, or opens
   the link. Each link works once and expires (15 minutes by default). Revoke
   devices under **⋯ → Paired devices**.
   Each account shows how much of its **5-hour and weekly limits** is left and
   when each resets (plus Opus/Sonnet or other extra windows where the
   provider reports them). The proxy asks Anthropic/OpenAI at most every 5
   minutes per account and updates the numbers from every request in between.
   **⋯ → Check limits now** forces a fresh check.
5. **Settings → Git** (optional).
   - **Credentials:** add an HTTPS token for each git server (github.com,
     gitlab.com, your own host). There's one token per server. After saving
     you can only replace or remove it, not view it. For a server without
     HTTPS (say a LAN Gitea at `http://10.0.0.5:3000`), enter its `http://`
     address or turn on **Allow plain HTTP**. The token is then sent
     unencrypted to that server only.
   - **Commit author:** set an author template (default `{env} (T3) <{env}@t3.invalid>`)
     so every commit shows which environment made it.
   - **Delivery:** both are pushed into every environment, existing and new,
     as soon as you save.
   **Settings → Gitea CLI** (optional): add your Gitea servers (instance URL
   and an access token; Gitea 28 or newer). `gt` is then logged in to them in
   every environment, with one of them as the default. Each save logs in
   again inside the running environments and shows any server gt couldn't log
   in to. Logins people add themselves with `gt auth login` are kept.
   **Settings → Cloud sandboxes** (optional): paste a [boat.dev](https://boat.dev)
   API key (the `ci` preset), turn it on and save. Claude Code, Codex and Gemini CLI in
   every environment (or the ones you pick) then get a `sandbox` MCP server whose
   `sandbox_*` tools create a cloud sandbox, upload the committed branch, run
   builds and tests there (Docker included) and delete it. The key stays in the
   MCP hub (needs `MCP_HUB_MANAGEMENT_PASSWORD`). Sandboxes erase themselves
   when idle and are deleted when the agent session ends; **Live sandboxes**
   lists them all with a Stop button. **Test connection** checks the key. See
   [`docs/sandbox.md`](docs/sandbox.md).
   **Settings → Pterodactyl** (optional, needs `MCP_HUB_MANAGEMENT_PASSWORD`):
   give agents tools to diagnose and manage your Pterodactyl game servers:
   status, console, logs, files with exact-string edits, uploads, power, MySQL
   databases. Paste a Client API key (`ptlc_`) of a dedicated subuser, pick the
   servers agents may see (read-only or full), and turn it on for the
   environments that need it. The key stays in the internal MCP hub; agents
   can't create, delete, suspend or reinstall servers. See
   [`docs/mcp-hub.md`](docs/mcp-hub.md).
   **Developer API** (optional): every user can create API keys on their
   **Account** page to run agents in their environments and call models through
   the pool (`/api/v1/cpa/openai`, `/api/v1/cpa/anthropic`), counted towards
   their usage limits. Admins create **management keys** in **Settings →
   Developer API** for automation that also manages environments, users,
   limits and the model proxy. Every key has scopes. See
   [`docs/developer-api.md`](docs/developer-api.md).
6. **Usage.** Pick a range (1H … 1Y, or custom), an interval, a grouping
   (environment / account / model / provider) and a metric (cost / tokens /
   requests). Select a breakdown row to filter by it.
7. **Boards.** Plan work the way GitHub Projects does: admins create a board
   (it starts with Todo, In progress, In review and Done) and can change its
   statuses, add custom fields (text, number, single select, date) and turn
   automation rules on or off. Everyone can add cards, drag them on the
   **Board** view or edit them in the **Table** view, comment, and link Gitea
   issues and pull requests (their state is read with the token from
   **Settings → Gitea CLI**). Changes show up live for everyone.
   On a card, **Plan** starts a thread in one of your environments in plan
   mode, on a new branch named after the card (with `-2`, `-3`, … added when an
   earlier thread on the card already made that branch). The agent's plan lands on the
   card. Then **Implement** builds it in that same thread, or **Request
   changes** has the thread revise it. One card is one thread, one branch and
   one pull request. Each board's settings (**Models**) hold the default model,
   reasoning effort and fast mode for planning and for implementing; the Plan
   dialog's **Change** picks others for one card, and **Implement** switches the
   thread to the implementing model first (**Change** next to it picks another). The card moves to In progress, In review and Done on its
   own as the thread works and its PR is opened and merged (each rule can be
   switched off per board). Environments need an image with this feature
   (**Update** on the Environments page). In T3 Code, **Boards** in the
   sidebar shows the same boards, and each thread's header shows its card.
   Changing cards from T3 Code (and **Add to board**) needs the desktop app
   signed in to T3 Manager; agents in an environment can never act as its
   owner.
   **Review bot** (admins, on the Boards page) audits the pull request of every
   card that's In review. Pick the environment its threads run in (its git
   tokens must be able to push to PR branches), the model and reasoning
   effort, extra instructions and the boards it covers. When a card is In
   review with an open PR, the bot starts one thread for that PR, reviews the
   whole change, pushes each fix to the PR branch as its own commit (with a
   `T3-Review-Fix: <card>` trailer) and comments on the card for each one.
   Those comments wake the card's own thread, which is told to pull before
   it pushes. New commits wake the bot again once pushes settle; its own fixes
   don't. It stops after a set number of audits, and settles its thread when
   the PR is merged or closed. A card's **Run review** starts or repeats a
   review and **Stop** ends it. Fork PRs get suggested fixes in comments
   instead of pushes.

Cost is an **estimate at API list prices** (edit them in **Settings →
Pricing**). Subscription accounts aren't billed per token, so read it as
API-equivalent value. OpenAI prices use the short-context (≤272K input) tier,
so very long prompts are underestimated. Models with no published price (e.g.
gpt-oss) stay unpriced rather than getting an invented number; add a rule to
include them. Gemini models are priced at Google's list prices (short-context tier,
introductory rates while they last). New default rules, such as the Gemini
ones, are added once to a price table you saved earlier, unless one of your
rules already covers those models.

### Sign in from the desktop app

The T3 Manager desktop app (see [Operations](#operations) to build it) can
sign in to the dashboard instead of pairing one environment at a time. On
first launch, or from the account button at the bottom of the sidebar, enter
the dashboard's address (`t3-manager.<tailnet>.ts.net`) and choose **Continue
in browser**. Sign in there, or click **Authorize** if you already are, and
the app lists and connects every environment you can see: your own, or all of
them for admins. Hide the ones you don't need from the sidebar account menu or
**Settings → Environments**. Hiding only disconnects that app, and the choice
follows your account to your other computers. A stopped environment shows a
**Start** button. The computer must be on the tailnet. **Account → Desktop
apps** in the dashboard lists the apps signed in to your account and signs
them out. Disabling a user or changing a password signs out their apps too.

### Open in VS Code

A thread's **Open → VS Code** button opens its folder in VS Code on your own
computer, over SSH to the environment. To use it:

- Add the `ssh` rule from [tailnet setup](#1-one-time-tailnet-setup) for the people who should have it.
- On their computer: Tailscale with MagicDNS, and VS Code with the
  **Remote - SSH** extension.

The link connects as `dev@t3-<name>.<tailnet>.ts.net` through Tailscale SSH,
which every environment turns on at start. There's no sshd and no key to set
up. VS Code Server installs into `~/.vscode-server` in the home volume, so it
survives updates. Existing environments pick this up the next time they start
on an image with this change (**Update** on the Environments page). T3 checks
for the SSH route about once a minute, so the button can take that long to
appear after a start.

## Operations

| Task | How |
| --- | --- |
| Update everything | `git pull && deploy/update.sh`, then **Update** on the Environments page to move environments onto the new image (home files, paired devices and the tailnet address stay; if the new image fails to start, the environment is put back on the old one). See [Updating without downtime](#updating-without-downtime) |
| Update one service | `deploy/update.sh dashboard` (or `proxy`, `mcp-hub`, …): builds and swaps only that one. Updating just the dashboard never interrupts environments' models |
| Give every agent the same instructions | **Settings → Agent instructions**: markdown added to `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and `~/.gemini/GEMINI.md` in every environment (between `t3-manager instructions` markers), applied right away to running ones |
| Give every agent the same skills | **Skills**: a file manager for skill folders (`SKILL.md` plus reference files and scripts). Create, upload (zip or folder), edit, rename and delete them; they're installed in `~/.claude/skills`, `~/.codex/skills` and `~/.gemini/skills` in every environment, applied right away to running ones |
| Keep skills in a Git repository | **Skills → Sync from Git**: a repository, branch and folder; an environment (or the worker pool) fetches it every 10 minutes or on a push webhook. Limit a skill to some environments with `t3m-scope:` in its frontmatter (`env:`, `owner:`, `role:worker`, `feature:ptero`, …) |
| Change the preinstalled tools | Edit the lists in `images/t3-env/toolchains/` and rebuild. See [`docs/toolchains.md`](docs/toolchains.md) |
| Pin versions | `CLAUDE_CODE_VERSION`, `CODEX_VERSION`, `GEMINI_CLI_VERSION` in `.env`. T3 Code is built from the commit in `images/t3-env/t3code/upstream.json` |
| Change or update T3 Code | patches and the upstream pin in `images/t3-env/t3code/`; see [`PATCHING.md`](images/t3-env/t3code/PATCHING.md) |
| Build the desktop app with our patches | `cd images/t3-env/t3code && npm run build:desktop` (Linux AppImage + .deb), `-- --platform win` (Windows installer, cross-built on Linux, or built natively on Windows), or on a Mac for a dmg. Installers land in `dist-desktop/`. The app is "T3 Manager", installs next to official T3 Code and updates itself by rebuilding from this repo's `master` (Gitea token in Settings → Connections); see [Desktop builds](images/t3-env/t3code/PATCHING.md#desktop-builds) and [Desktop updates](images/t3-env/t3code/PATCHING.md#desktop-updates) |
| Update the proxy from upstream | see [`services/proxy/T3_PATCHES.md`](services/proxy/T3_PATCHES.md) |
| Limit what environments use | **Settings → Environment resources**: default memory, CPU and process limits per container (applied in place), per-environment overrides (**Resources…** in an environment's menu), and optionally stopping environments idle for N hours (work from boards, code maps or the API wakes them; **Keep awake** opts one out). Live CPU, memory and disk are on the Environments page |
| Keep the bots out of people's environments | Create an environment with **Worker** ticked (no owner), then pick it, or **Worker pool**, as the review bot's environment (Boards → Review bot) and the code maps' mapper environment. Their threads, clones and model use stay there; reviews spread over the running workers, and an hourly cleanup removes finished reviews' worktrees and stale clones |
| Work with cards | **Boards**: "blocked by" between cards (Plan and Run wait for blockers), archive cards by hand or after N days, read any card thread's transcript (other people's and the review bot's included), compare plan versions, clone a card's repository from the start dialog. **Inbox** lists plans to approve, reviews that need a person, your open cards and mentions |
| Tune the review bot | Boards → Review bot: per-board instructions, wait for CI, post verdicts as Gitea PR reviews, stop after N changes-requested audits in a row, and a Gitea webhook (`/api/hooks/gitea`) so reviews start at once |
| Environment files | Docker volumes `t3env-<name>-home` (`/home/dev`) and `t3env-<name>-ts` (tailnet identity). **Delete → Also delete its files** removes them. |
| Usage retention | `USAGE_EVENT_RETENTION_DAYS` (request log, default 45), `USAGE_HOURLY_RETENTION_DAYS` (charts, default 800) |
| Back up | volumes `t3-manager_proxy-data` (accounts, usage, keys) and `t3-manager_dashboard-data` (settings) |

### Updating without downtime

Don't `docker compose down` to update. It stops the model proxy, the
environments' gateway (in `mcp-hub`) and the dashboard for the whole image
build, which can take many minutes with `t3-env`, and every environment loses
its models meanwhile. `deploy/update.sh` builds every image while the old stack
keeps serving, then recreates only the services that changed, one at a time,
waiting for each to be healthy.

What people notice during an update:

- **Proxy restart:** environments' new requests (through the gateway) and
  `/api/v1/cpa` requests wait for the proxy to come back instead of failing
  with 502, for up to 60 s (`GATEWAY_WAIT_SECONDS` on `mcp-hub`). Model
  streams open at that moment are cut: CLIProxyAPI closes them without
  draining, and agents retry.
- **mcp-hub restart:** the gateway and the agents' hub tools are down while it
  restarts. The dashboard reattaches the new container to environment
  networks within about 5 s of it appearing.
- **Dashboard restart:** the UI and `/api/v1/cpa` are unavailable until it's
  healthy again. Environments' models aren't affected.

Never run a second proxy against the same `proxy-data` volume to avoid the
restart: the usage store (`usage.db`) allows only one process, so a second
proxy drops usage events and doesn't load usage-limit blocks, and two proxies
can race on refreshing the same accounts' sign-ins.

### Inside an environment

Every environment has these preinstalled. **Settings → Environment tools** lists the exact versions in your image:

| | Preinstalled (default first) | With |
| --- | --- | --- |
| Node.js | 24, 22, 26 | npm, pnpm, yarn 1, bun, deno, tsx, typescript, prettier, eslint |
| Python | 3.14, 3.11, 3.12, 3.13, 3.15 (each also as `python3.X`) | pip, uv, pipx, poetry, pdm, hatch, ruff, black, pre-commit |
| Java (Temurin) | 21, 8, 11, 17, 25 | Maven, Gradle 9 and 8, Kotlin |
| Go | 1.27, 1.26 | gopls, golangci-lint, staticcheck, dlv, air |
| Rust | stable, beta, nightly (wasm and musl targets) | clippy, rustfmt, rust-analyzer, cargo-nextest, cargo-watch, cargo-edit, sccache, wasm-pack, trunk |
| Ruby | 3.4, 3.3, 4.0 | gem, bundler |
| PHP | 8.4, 8.3, 8.5 | composer, common extensions |
| C / C++ | gcc 14, clang 23 and 22 | cmake, ninja, meson, ccache, mold, gdb, lldb, valgrind |

Also git, gh, glab, gt (Gitea CLI), lazygit, ripgrep, fd, fzf, jq, yq, tmux, protoc, buf,
shellcheck, the psql/mariadb/redis/mongosh/sqlite3 clients and headless
Chromium. There is **no Docker** inside environments.

- Versions follow the repo: `.nvmrc`, `.python-version`, `.ruby-version`,
  `.java-version`, `.tool-versions`, `mise.toml`, `rust-toolchain.toml`.
  `mise use node@22` pins one for a repo.
- Any other version installs on first use, e.g. `mise use node@18`. So do
  other tools, e.g. `mise use -g kubectl`. These installs are kept in the home
  volume, so they survive updates.
- Claude Code, Codex and Gemini CLI get the same list (in `~/.claude/CLAUDE.md`,
  `~/.codex/AGENTS.md` and `~/.gemini/GEMINI.md`, between `t3-manager tools`
  markers), so they use what's there instead of installing toolchains. T3,
  Claude Code, Codex and Gemini CLI run on their own Node, so changing the
  project's Node version can't break them.
- People work as `dev` and have passwordless `sudo`, for `apt install` and the like.
- Projects go in `/home/dev/workspace` (persistent).
- T3's in-app browser needs `sudo t3 browser setup` once in the T3 terminal.
- Git uses the dashboard's settings through `/etc/gitconfig` (system scope).
  People can still override them in `~/.gitconfig` or per repository. Tokens
  are only given out for the exact server they were saved for, and only over
  HTTPS unless plain HTTP is allowed for that server.
- Claude Code reads `~/.claude/settings.json`, Codex reads `~/.codex/config.toml`
  and Gemini CLI reads `~/.gemini/settings.json` plus `GEMINI_API_KEY` and
  `GOOGLE_GEMINI_BASE_URL` (set in T3 terminals and for T3 Code). The entrypoint
  rewrites only the proxy keys in those files at each start. Gemini CLI starts on
  `gemini-3.8-flash-high`, a model the Antigravity accounts serve; `/model`
  switches, and a model someone picks is kept. Its model list (also T3 Code's
  model picker for Gemini) is the pool's Gemini models, read from the proxy at
  each start, so restart an environment to see models added since.
- T3 Code lists Gemini CLI as the **Gemini** provider (a local ACP agent). It's
  added once, so people can change or turn it off in Settings → Providers. T3
  Code's built-in **Antigravity** provider is separate and signs in with the
  person's own Google account.

## Security notes

- Each environment has its own proxy key. Deleting the environment revokes it.
  The proxy treats an empty key list as "no auth", so it always keeps a reserved
  key and the dashboard never removes the last one.
- The proxy publishes no ports. Its management API is reachable only on the
  internal `t3-control` network and requires `PROXY_MANAGEMENT_PASSWORD`.
- Each environment is on its own Docker network, shared only with the MCP hub.
  The hub forwards nothing from environments but model requests,
  `/api/env/*` and its own tools, so environments can't reach each other, the
  dashboard's login and admin API, or any management port.
- Only `docker-guard` holds the Docker socket. It lets the dashboard manage
  T3 Manager's own containers, volumes and networks and nothing else, and
  refuses privileged containers, host mounts and extra capabilities.
  Environments run with all Linux capabilities dropped except a short list
  (see `docs/architecture.md`). Only admins can reach anything beyond their
  own environments; keep admin accounts few, and the dashboard on your
  tailnet, or set `DASHBOARD_BIND=127.0.0.1`.
- Settings and every stored secret are in Postgres; secrets are encrypted
  with AES-256-GCM under `T3M_MASTER_KEY`. Back the key up separately from
  the database.
- Admin and security events (sign-ins, settings, environments, credentials,
  keys) and agent actions are in the Audit log page, kept for 365 days by
  default.
- Postgres is on its own internal Docker network with only the dashboard, so
  environments (where people have `sudo`) can't reach it. Passwords are scrypt
  hashes, and sessions are stored as hashes of their cookie tokens.
- Auth keys are handed to containers as files, deleted after joining, and never
  set as environment variables.
- Git and Gitea tokens never enter environments. Git and `gt` go through the
  MCP hub's broker with each environment's own token. The broker limits
  people to the repositories in Settings → Git → Repository access, refuses
  pushes to master, main and each repository's default branch, blocks merges
  and admin calls through the Gitea API, and records every push. The
  tokens are still the org's, so keep them scoped to what agents may touch.
- Environments share the model accounts. Anyone with an environment can spend
  from them; the Usage page shows who did, and usage limits (Users page) cap
  each person's share.
- The sandbox API key (Settings → Cloud sandboxes) never enters an
  environment either: the MCP hub holds it and enforces each environment's
  sandbox limits, labels and ownership. Still use a `ci`-preset key in a
  separate boat.dev account or organization with a spending limit.
- Each environment can have its own Pterodactyl access (Settings →
  Pterodactyl → Environments): read-only everywhere, or more or less on single
  servers. What agents change on game servers and in sandboxes is recorded
  under Settings → Agent activity.
- The Pterodactyl key (Settings → Pterodactyl) never enters an environment: the
  dashboard pushes it to the internal MCP hub, which enforces the server
  allowlist, read-only servers and confirmations. Environments only get a
  per-environment hub token, revoked when the environment is opted out or
  deleted. The hub's admin API requires `MCP_HUB_MANAGEMENT_PASSWORD`. Still
  use a dedicated subuser with only the permissions agents need.

- Developer API keys (users' keys on the Account page, admins' management keys
  in Settings) can start agents with full access in the environments they
  cover if their scopes allow it, and management keys can administer T3
  Manager. Only their sha256 is stored, and they open nothing but `/api/v1`. Use the tailnet HTTPS address: the published port
  is plain HTTP. To reach T3 Code, the dashboard signs in to each environment
  as an MCP client ("T3 Manager API" in its paired devices).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Card says **HTTPS not available** | Enable HTTPS Certificates for the tailnet (step 1), then **Restart** the environment |
| Card says **Needs tailnet login** | Click **Log in to Tailscale**, or save an auth key in Settings for next time |
| Claude Code / Codex / Gemini CLI say they can't reach the model | **Accounts** needs at least one active account for that provider (Google Antigravity for Gemini CLI). Gemini CLI also needs a model those accounts serve: check `/model`. Check **Usage → Recent requests → Failed** |
| Clone fails with `could not read Username … terminal prompts disabled` | Look for a `t3-manager:` line just above it in the error. It names the cause: no token saved for that server, token is HTTPS-only (turn on **Allow plain HTTP** for an `http://` server), or the token file isn't readable. **Settings → Git → Apply and check** rewrites the files in every environment and checks, as the `dev` user, that git gets each token. |
| Agents don't have the `sandbox_*` tools | Cloud sandboxes must be on with a key (**Settings → Cloud sandboxes**), the MCP hub must be set up, and the environment must be picked if access is limited. Agent sessions started before the save need a restart. If the save reports an outdated image, rebuild it and **Update** the environment. Check with `claude mcp list` / `codex mcp list` / `gemini mcp list` in the environment. |
| Agents don't have the `ptero_*` tools | Settings → Pterodactyl must be on, and the environment turned on (its card shows a **Pterodactyl** badge). **Test connection** shows whether the hub reaches the panel and each Wings node. Agent sessions started before the change need a restart; an outdated image needs a rebuild and **Update**. |
| **Image t3-env:latest is not built** | `docker compose up -d --build` in `deploy/` |

## Repository layout

| Path | What |
| --- | --- |
| `apps/dashboard` | Dashboard: Hono + dockerode server, React + Recharts UI |
| `services/proxy` | CLIProxyAPI subtree + `t3ext` (usage analytics, subscription limits, key labels, Codex device login) |
| `services/mcp-hub` | Internal MCP hub: holds credentials for environments' tools (Pterodactyl, code maps, the cloud sandbox key) and their audit log ([`docs/mcp-hub.md`](docs/mcp-hub.md)) |
| `images/t3-env` | The per-environment image; `toolchains/` lists what it installs |
| `images/t3-env/sandbox-mcp` | Cloud sandbox MCP server baked into the image (its own npm package); reaches the provider through the MCP hub |
| `images/t3-env/t3code` | T3 Code as a pinned upstream commit plus one patch per changed file, built into the image and the T3 Manager desktop app ([`PATCHING.md`](images/t3-env/t3code/PATCHING.md)) |
| `deploy` | Compose file and `.env.example` |
| `docs/architecture.md` | How the pieces fit and why |
| `docs/developer-api.md` | The `/api/v1` developer API: keys and scopes, threads over HTTP and SSE, environments, models through the pool, administration |

## Development

```bash
pnpm install
```

```bash
pnpm --filter @t3m/dashboard test
```

```bash
cd services/proxy && go test ./t3ext/ && go build ./cmd/server
```

```bash
cd images/t3-env/sandbox-mcp && npm ci && npm test && npm run build
```

```bash
cd services/mcp-hub && npm ci && npm test && npm run build && bash scripts/handshake.sh
```

```bash
cd images/t3-env/t3code && npm test && npm run check   # npm run build needs patchelf, libsecret-1-dev and cargo
npm run build:desktop                                  # desktop installers; also needs imagemagick (and cargo-xwin + the msvc Rust target for --platform win)
```

To run the dashboard against a local proxy, set `PROXY_URL=http://127.0.0.1:8317`,
`PROXY_MANAGEMENT_PASSWORD`, `DATA_DIR` and `DATABASE_URL`, then start
`pnpm --filter @t3m/dashboard dev`. The UI is on :5173 and the API on :8080.
`DATABASE_URL=pglite:./data/pg` runs an embedded Postgres (PGlite, a dev
dependency) instead of a server.
