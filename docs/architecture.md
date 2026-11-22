# Architecture

## Why these pieces

**One container per environment.** Each person gets an isolated home
directory, a tailnet identity and a T3 Code server. T3's own auth (pairing
tokens, revocable sessions) controls who can use it. The dashboard drives T3
through its CLI, inside the container with `docker exec`:

| Action | Command |
| --- | --- |
| Pair link | `t3 auth pairing create --base-url https://<node> --json` |
| List devices | `t3 auth session list --json` |
| Revoke a device | `t3 auth session revoke` |

**Tailscale in userspace mode.** It needs no TUN device and no
capabilities, which avoids most Docker-in-LXC problems. Inbound traffic to the
node (including Tailscale Serve) works. Outbound traffic from an environment to
other tailnet hosts does not go through the tailnet; containers reach the
internet through normal Docker networking.

**Tailscale Serve for HTTPS.** T3's hosted web app (app.t3.codes) only
connects to HTTPS backends, and the mobile app expects HTTPS too. Serve gives each
node a certificate for `<node>.<tailnet>.ts.net` and proxies to T3 on loopback,
so T3 never listens on a network interface.

**Tailscale SSH for Open in VS Code.** When the client isn't on the server's
machine, T3 Code opens a thread in an editor with a
`vscode://vscode-remote/ssh-remote+dev@<node>.<tailnet>.ts.net/<path>` link. It
only advertises that route when the machine has an SSH server, so the
entrypoint runs `tailscale set --ssh` and tailscaled's own SSH server (it works
in userspace mode) provides one. There's no sshd; the tailnet policy's `ssh`
rules decide who may log in.

**One shared model proxy.** CLIProxyAPI turns subscription OAuth accounts into
Anthropic-, OpenAI- and Gemini-compatible endpoints and spreads load across
accounts. T3 Code treats a non-Anthropic `ANTHROPIC_BASE_URL` as an
authenticated custom endpoint, and a Codex `model_provider` with
`requires_openai_auth = false` as ready. Gemini CLI uses the Gemini API with
the proxy key as its API key (`GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`), and
the pool's Google Antigravity accounts serve it. So environments need no
per-user login.

**Gemini CLI, not T3 Code's Antigravity provider.** Antigravity accounts are
pooled in the proxy, but the agent that spends them is Gemini CLI: it takes a
custom base URL and key, so it fits the same pattern as the other two. T3 Code's
built-in Antigravity provider runs Google's closed `agy` agent, which T3 Code
downloads itself and which has no base URL setting, so it stays as upstream
ships it (each person's own Google sign-in). In T3 Code, `configure-agents.sh`
adds Gemini CLI once as a provider instance named `gemini` (driver
`acpRegistry`, source `local`, `/usr/local/bin/gemini --acp`, auth method
`gemini-api-key`); the entrypoint passes the two Gemini variables to `t3 serve`.
Gemini CLI's model is pinned to one the Antigravity accounts serve
(`gemini-3.8-flash-high`, unless the person picked one), because unpinned it
routes between models of its own (`gemini-3.1-pro-preview-customtools`, …)
that those accounts don't have. For the same reason its model list (what
T3 Code's picker shows over ACP) is replaced: at each start
`configure-agents.sh` reads the pool's models from the proxy's
`/v1beta/models`, keeps the `gemini-*` chat models and writes them as
`modelConfigs.modelDefinitions` with `experimental.dynamicModelConfiguration`,
hiding Gemini CLI's built-ins (`auto`, `gemini-2.5-pro`, …). Models Gemini CLI
always sends as another one (`gemini-3-flash` goes out as
`gemini-3.8-flash`) are left out. If the proxy can't be reached the last list
stays. Antigravity accounts are not aliased to
Claude Code's model names, so Claude traffic only goes to Claude accounts.

## Data flow for one request

1. The agent (Claude Code, Codex or Gemini CLI) in `t3-env-alice` calls
   `http://proxy:8317/v1/messages`, `http://proxy:8317/v1/responses` or
   `http://proxy:8317/v1beta/models/<model>:streamGenerateContent` with alice's
   key (Gemini CLI sends it as `x-goog-api-key`; blocks cover every place a key
   can be sent).
2. The proxy authenticates the key, picks an account (round-robin or
   fill-first) and forwards the request upstream.
3. Upstream's usage hook emits a record. `t3ext` normalizes the tokens and
   queues the event, and a writer commits batches to `usage.db` (raw event plus
   hourly rollups per dimension combination).
4. The dashboard asks `t3ext` for time series grouped by `[dimension, model]`,
   prices each model's tokens and collapses to the requested grouping.

## Usage store (`services/proxy/t3ext`)

- **Raw events.** Key: big-endian timestamp + request id. Default retention is
  45 days. Used for minute-level charts, the request log, CSV export, live view
  and unusual filter combinations.
- **Hourly rollups.** One row per hour × dimension combination × values:
  - totals
  - key, account, model and provider
  - key×model, account×model, account×key and model×provider

  Each row holds additive counters and a 12-bucket latency histogram for
  p50/p95. Default retention is 800 days.
- **Exact window edges.** A query uses rollups for whole hours and raw events
  for the partial hours at either end, so totals stay exact at any window
  boundary.
- **Token normalization.** Input is *uncached* input. Output includes reasoning.
  Cache read and cache write are separate. This holds for every provider and
  makes cost a simple dot product with the price table.

## Subscription limits (`services/proxy/t3ext/limits.go`)

Token counts say what an account *served*. The 5-hour and weekly limits are
the provider's own numbers, so `t3ext` reads them from the provider:

- **Live check.** It calls the same usage endpoint each provider's CLI uses
  (Anthropic `/api/oauth/usage`, ChatGPT `/backend-api/wham/usage`, Cloud
  Code's private `v1internal:retrieveUserQuotaSummary` for Google Antigravity)
  with the account's own token. Antigravity reports quota buckets per model
  family (Gemini, Argon, Carbon, and a shared Claude & GPT bucket), each with a
  5-hour and a weekly window; the plain Gemini family, which Gemini CLI spends,
  leads as `5h`/`7d`, the others are prefixed (`argon_5h`, `3p_7d`).
- **Caching.** Each account is checked at most every 5 minutes, and requests in
  flight are shared. That keeps the dashboard from creating provider traffic or
  tripping their rate limits.
- **Passive updates.** Every proxied Claude and ChatGPT response carries
  rate-limit headers, which upstream already records (Antigravity sends none,
  so it relies on the live check). When those are newer than the cached check, they
  replace the 5-hour and weekly numbers, so values stay current between checks
  at no cost. If a live check fails, the headers alone are shown, with the
  error.
- **After a reset.** If a window's reset time has passed since the last
  reading, the dashboard shows it as full again.

### In T3 Code (`apps/dashboard/server/envlimits.ts`)

T3 Code's own limit check sees only the proxy, which isn't an account. So each
environment's T3 Code reads the pool from the dashboard instead, and
**Usage → Limits** shows one bar per pool account.

- **How T3 Code finds it.** T3 Code can already read accounts from a
  CLIProxyAPI hub (a `usageLimitSources` entry of kind `cliproxy`). The
  dashboard answers that protocol at `/api/env/cliproxy/v0/management/*`.
  `configure-agents.sh` adds a `t3manager` entry to T3 Code's `settings.json`
  on every start, using `T3M_DASHBOARD_URL`, which the dashboard sets from
  `DASHBOARD_URL_FOR_ENVS` (default `http://dashboard:8080`). A policy lock
  isn't used because T3 Code won't take a credential in its policy file.
- **Auth.** The bearer token is the environment's own proxy key. The session
  cookie and the management key aren't accepted.
- **No pass-through.** `api-call` only answers the provider usage, banked-reset
  list and redeem URLs (and Antigravity's quota summary, rebuilt into the
  bucket shape T3 Code's Antigravity reader decodes, with a placeholder project
  id it requires), using the limits above (one shared snapshot, about
  15 s). It never forwards a request, so environments can't use the pool's
  tokens.
- **Banked resets.** Environments may redeem a Codex account's banked reset
  from T3 Code. That goes through the same proxy route as the Accounts page and
  then clears the account's cooldown.
- **Local readings.** A patch to T3 Code's `packages/shared/src/usageLimits.ts`
  hides a local provider's failed check when a source reports that provider's
  accounts. Otherwise Codex would show "couldn't read usage" next to the pool.

## Trust boundaries and networks

Environments are untrusted: people and agents have `sudo` in them. So an
environment can reach only what it needs, through one gateway, and holds no
shared secret.

| Network | Members | Why |
| --- | --- | --- |
| `t3-control` (internal) | dashboard (`dashboard-control`), proxy (`proxy-control`), mcp-hub | Management traffic: the proxy's management API, the hub's admin port, the dashboard's environment API on 8081 |
| `t3-egress` | dashboard, proxy, mcp-hub | Internet access for the services (model providers, git hosts, Tailscale) |
| `t3-db` (internal) | dashboard, postgres | The database |
| `t3-docker` (internal) | dashboard, docker-guard | The Docker API |
| `t3env-<name>-net`, one per environment | that environment, mcp-hub | The environment's only route to T3 Manager; a /28 from `ENV_SUBNET_POOL` |

- **No route between environments.** Each environment has its own bridge
  network. A single shared network with `enable_icc=false` would also cut
  environments off from the gateway, so it isn't used.
- **The hub is the gateway** (`services/mcp-hub/src/gateway/`). On every
  environment network it answers as `t3m-gateway` (and, for older images, as
  `proxy`, `dashboard` and `mcp-hub`):
  - `:8317` forwards only the model routes (`/v1/`, `/v1beta/`,
    `/backend-api/codex/`, `/openai/v1/`) to the proxy. Its management API,
    OAuth callbacks and `/t3/v1` answer 403.
  - `:8080` forwards only `/api/env/*` to the dashboard's environment
    listener (`ENV_API_PORT`, 8081). The dashboard's UI, login, setup and
    webhooks aren't reachable from environments.
  - `:8318` is the hub itself: MCP, the sandbox helper API, and the git and
    Gitea brokers.
- **Network upkeep.** `reconcileEnvNetworks` (supervisor loop `env-networks`,
  at boot and every 30 s) creates missing environment networks, attaches the
  hub (compose label `t3m.role=gateway`; a running container wins over a
  stopped one, then the newest) to each, and moves containers still on the
  old `t3-net` to their own network without an Update. A recreated hub
  container starts without those attachments, so the loop checks the gateway
  container's id every 5 s and converges at once when it changes
  (`runtime/envnetworks.ts`); a failed pass is retried on every check.
- **Restarts during updates.** The gateway connects to its upstream before it
  sends anything; while the proxy or the dashboard's env API refuses
  connections or doesn't resolve (being recreated), it keeps trying for up to
  `GATEWAY_WAIT_SECONDS` (60) and then answers 502. `/api/v1/cpa` does the
  same for the proxy (`waitForUpstream` in `cpa.ts`). Nothing is sent twice:
  only the connect is retried. `deploy/update.sh` builds first and recreates
  only changed services, one at a time.
- **docker-guard** (`services/docker-guard`) is the only service that mounts
  `/var/run/docker.sock`. The dashboard reaches it at
  `DOCKER_HOST=tcp://docker-guard:2375`. It allows operations only on
  T3 Manager's own objects (label `t3m.env=1` or `t3m.probe=1`), checks every
  container create (no privileged mode, host mounts, devices or host
  namespaces; capabilities from a fixed list), and lets only the gateway join
  environment networks. Its README has the full policy.
- **Hardened containers.** Environments run with `CapDrop: ["ALL"]` plus
  `ENV_CAPS` (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `SETGID`,
  `SETUID`, `SETPCAP`, `NET_BIND_SERVICE`, `AUDIT_WRITE`) and the default
  seccomp and AppArmor profiles. That drops `NET_RAW`, `MKNOD`, `SYS_CHROOT`
  and `SETFCAP` from Docker's defaults while sudo, `setpriv` and userspace
  tailscaled keep working; CI's image smoke test runs with these flags.
  `no-new-privileges` is not set because it would break sudo.

## Git setup (`apps/dashboard/server/git.ts`, hub module `git`)

The dashboard keeps git credentials (one per `host[:port]`: a token, or a
GitHub App) and an author template in its settings, encrypted (see
"Settings and secrets"). **No upstream credential is written into
environments.** Git traffic goes through the hub's git broker
(`services/mcp-hub/src/modules/git/`), which authenticates the environment by
its own hub token and adds the real credential on the way out.

On every change, on environment creation and on dashboard start, the
dashboard writes into each environment container through the Docker archive
API (running or stopped):

| File | Owner, mode | Purpose |
| --- | --- | --- |
| `/etc/gitconfig` | root, 0644 | `user.name`/`user.email` from the template; `url."http://t3m-gateway:8318/git/<host>/".insteadOf "https://<host>/"` per configured host; `credential.helper` |
| `/etc/t3m-git/credential-helper` | root, 0755 | Answers git's `get` only for the gateway, with username `t3m` and the environment's hub token from `/etc/t3m-mcp/hub.json` |
| `/etc/t3m-git/credentials` | root:dev, 0640 | Empty; older versions kept org tokens here |

Remotes keep their normal `https://<host>/…` URLs; git rewrites them on the
fly. The broker:

- serves git smart HTTP at `/git/<host>/<path>`, streaming both ways;
- checks the repository (`owner/repo`) against the person's allowlist
  (Settings → Git → Repository access: a default list of globs plus per-user
  lists; workers use the default; `GET/PUT /api/git/access`);
- reads the commands at the start of every push and refuses updates or
  deletes of `refs/heads/master`, `refs/heads/main` and the repository's
  default branch, with a normal `[remote rejected]` message. There is no
  override; changes reach those branches through pull requests;
- for a GitHub App credential, mints installation tokens itself (cached under
  50 minutes), so nothing long-lived exists anywhere but the hub;
- records every push as `git.push` in its audit log, which the dashboard
  copies into `audit_log` as `hub.git.push` with the environment's owner.

Using system scope leaves `~/.gitconfig` to the person. The author shows on
each environment card ("commits as …"). The dashboard's own server-side Gitea
calls (boards, review bot, code maps) still use the stored tokens directly;
they never leave the dashboard.

## Gitea CLI setup (`apps/dashboard/server/gitea.ts`)

`gt`, Gitea's official CLI (it replaces `tea`), logs in to the hub's Gitea
broker, not to the instance: `http://t3m-gateway:8318/gitea/<id>`, where
`<id>` is the first 12 hex characters of the sha256 of the instance URL. Its
token is the environment's hub token. The broker swaps it for the server
token, applies the same repository allowlist, refuses merges, writes to
protected branches through the API (contents, diffpatch, merge-upstream),
deleting or renaming a protected branch, branch-protection changes,
repository edits, deletes and transfers, `/admin/*`, and token, key, hook and
collaborator changes, and audits every non-GET call as `gitea.<METHOD>`.

gt has no system-wide config: its logins live in `~/.config/gitea-cli`. So
instead of writing gt's files, the dashboard writes the server list and a
login script, and gt writes its own config:

| File | Owner, mode | Purpose |
| --- | --- | --- |
| `/etc/t3m-gitea/servers` | root:dev, 0640 | `gateway-url<TAB>hub-token<TAB>default\|-` |
| `/etc/t3m-gitea/sync` | root, 0755 | Runs as `dev`. Logs out of every login it made before (kept in `~/.config/gitea-cli/.t3m-managed`, including old direct instance URLs), pipes the hub token into `gt auth login --with-token --credential-store file --yes --no-input` for each gateway URL, and sets `default_host` |

The dashboard runs the script in every running container on each change and
on dashboard start, and reports per environment and server whether gt could
log in. gt checks the token against the server, so this is a real check. A
failed login keeps the earlier one. Stopped and new containers run the script
from the entrypoint when they start, retrying a few times and logging to
`/var/log/t3m-gitea.log`. Logins people add with `gt auth login` are not in
the managed list, so the script leaves them alone.

## Agent instructions (`apps/dashboard/server/agents.ts`)

**Settings → Agent instructions** holds one markdown text (up to 64 KB) for
Claude Code, Codex and Gemini CLI. On save, on environment creation and on dashboard
start, the dashboard writes it to `/etc/t3m-agent/instructions.md` (root,
0644; `/etc/t3m` holds secrets and is root-only) through the archive API.

`images/t3-env/lib/agent-guidance.sh` runs as `dev` on every start and copies
the file into a managed block in `~/.claude/CLAUDE.md`,
`~/.codex/AGENTS.md` and `~/.gemini/GEMINI.md`, after the tools block, between
`<!-- >>> t3-manager instructions … -->` and `<!-- <<< t3-manager instructions -->`.
An empty text removes the block. Everything outside the markers is the
person's and is kept. After a save, the dashboard also runs the script in each
running environment, so the change applies without a restart. Environments on
an image older than this feature are reported as needing a rebuild.

## Global skills (`apps/dashboard/server/skills.ts`, `skillstore.ts`)

The **Skills** page is a file manager for skills that every environment gets
for Claude Code, Codex and Gemini CLI: folders with a `SKILL.md` (name and description in
its frontmatter) plus any reference files and scripts. They live on the host in
`<DATA_DIR>/skills/<name>/…`, not in Postgres. The page edits
`SKILL.md` as name/description fields plus a markdown body (or raw), other
markdown in the markdown editor and other text in a code editor; binary files
can be uploaded and downloaded. Uploads take zips, folders and loose files: in
an upload, every folder with a `SKILL.md` becomes a skill. A skill downloads
as a zip that uploads back as the same skill. One upload may unpack to at
most the 32 MB total, across all its zips. Limits (`SKILL_LIMITS`): 100
skills, 200 files and 8 MB per skill, 1 MB per file, 32 MB in all. Names
follow Claude Code's rules (lowercase, digits, hyphens, 64 characters), and
`ptero-servers` is reserved for the image's built-in skill.

Every change is pushed to every environment (running or stopped) through the
archive API, as a new generation: `/etc/t3m-agent/skills/<hash>/<skill>/…`
plus `/etc/t3m-agent/skills/current` holding the hash. Tar can't delete files,
so a new folder per change is what makes deleted skills and files disappear
from stopped containers too. `agent-guidance.sh` copies the current generation
into `~/.claude/skills`, `~/.codex/skills` and `~/.gemini/skills` with a `.t3m-managed` marker
whose first line starts with `global:`, removes global skills that are no
longer listed, and leaves skills it didn't install alone (even with the same
name). Old generations are removed by the dashboard after a change (running
environments) and by the entrypoint at start. A stopped environment can't
delete them meanwhile, so each generation also lists its files in
`<hash>/.files`, and the next change overwrites the previous generation's files
with empty ones (an unchanged generation isn't written again). Pushes run one
at a time and read and pack the skills once for every environment, so the
newest skills always land last. Running environments apply the change right
away; ones on an older image are reported as needing a rebuild.


**Scopes.** A skill whose `SKILL.md` frontmatter has `t3m-scope:` (tags
`env:<name>`, `owner:<username>`, `role:person` or `role:worker`,
`feature:ptero`, `feature:sandbox`, `feature:codemap`) goes only to
environments with one of the tags. Each generation lists the scoped skills in
`.scopes`; each environment gets its tags in `/etc/t3m-agent/scope` (written
with the agent files, on hub syncs and when its owner changes), and
`agent-guidance.sh` installs (or removes) a scoped skill by matching them.

**From Git** (`skillsgit.ts`, Skills → Sync from Git). The skills can come
from a repository folder instead of being edited on the page, so changes go
through pull requests. The dashboard has no git or tokens, so an environment
(or the worker pool) fetches it: a shallow fetch into `~/.cache/t3m`, then the
folder comes back as a tar in the command's output (up to 8 MB). Every folder
with a `SKILL.md` is imported, replacing a same-named skill; skills an earlier
sync made that are gone from the repository are deleted; skills made on the
page are kept. It checks the branch head every 10 minutes and syncs when it
moved, on **Sync now**, and on a signed push webhook (`POST
/api/hooks/skills`). Skills from Git are marked on the page; edits there are
overwritten by the next sync.

## Cloud sandboxes (`apps/dashboard/server/sandbox.ts`, `images/t3-env/sandbox-mcp`, `services/mcp-hub/src/modules/sandbox`)

Environments have no Docker and share the host's CPU. Agents can run
container builds and heavy test suites in a cloud sandbox from
[boat.dev](https://boat.dev) through a **stdio MCP server** that ships in the
image (`/opt/t3m/sandbox-mcp/server.mjs`, bundled by esbuild into one file and
run on the agents' own Node). Claude Code, Codex and Gemini CLI start one server process
per agent session. The server, its tools and the agents' notes are named
`sandbox` and never name the provider; only the hub's
`modules/sandbox/provider.ts` (the one file that imports `@boatdev/sdk`) and
the admin side know it.

- **The key stays in the MCP hub.** Settings → Cloud sandboxes holds one API
  key and the limits; the dashboard pushes them to the hub's `sandbox` module
  with the rest of its state. Environments that may use sandboxes (every one,
  or the ones an admin picks: `EnvRecord.features.sandbox`) get `sandbox` in
  their `/etc/t3m-mcp/hub.json` modules. The server reaches the provider only
  through the hub (`POST /api/sandbox/<route>` with the environment's hub
  token), and file contents go through provider URLs the hub signs. The hub
  enforces labels, ownership, the per-environment cap, sizes and the auto-stop
  time, sweeps leftovers, lets admins list and stop every sandbox, and audits
  creates, commands and deletes. Details: [`mcp-hub.md`](mcp-hub.md#sandbox-module).
- The server asks the hub for the limits on every tool call, so new limits
  apply without restarting anything.
- **Moving the key out.** Images from before the hub kept the key in
  `/etc/t3m-sandbox/config.json`. The dashboard overwrites that file with a
  keyless marker in every container (tar can't delete) and removes the folder
  in running ones. Those images have no sandboxes until **Update**; the apply
  step reports them as outdated (no `/usr/local/share/t3m/features/sandbox-hub`).
- `lib/configure-mcp.sh` runs as `dev` on every start and right after a save.
  It merges `mcpServers.sandbox` into `~/.claude.json` and writes a
  `# >>> t3m-mcp sandbox` block with `[mcp_servers.sandbox]` at the end of
  `~/.codex/config.toml`, and merges `mcpServers.sandbox` into
  `~/.gemini/settings.json`, or removes them when sandboxes are off. The marker
  deliberately doesn't start with `# >>> t3-manager`, so `configure-agents.sh`
  keeps it. `agent-guidance.sh` adds a `t3-manager sandbox` block from
  `/usr/local/share/t3m/SANDBOX.md` to CLAUDE.md / AGENTS.md / GEMINI.md while it's on.
- **Replacing Daytona.** This replaced a Daytona integration. Both scripts
  always remove its `daytona` MCP entries and note blocks, the dashboard
  deletes `/etc/t3m-daytona` on sync and drops the stored Daytona settings
  (the key doesn't work with boat.dev).
- Every sandbox gets the labels `t3m-managed=1`, `t3m-env=<env>` and
  `t3m-session=<uuid of the server process>`. The tools refuse sandboxes
  without this environment's labels, and the per-environment cap counts them.
- Sandboxes are created with `noEnv: true` (none of the boat.dev account's
  secrets, repos or logins) unless the admin names a boat.dev environment,
  with `snapshots: false` (a stop erases the disk instead of keeping a
  snapshot), a machine size capped by the admin, and an idempotency key so a
  retried create can't start a second sandbox.
- **Idle timeout.** boat.dev stops a sandbox at a fixed deadline
  (`ttlSeconds`). The server makes that an idle timeout: it sets the deadline
  to the idle timeout at create, and moves it forward (`PATCH ttlSeconds`, at
  most once a minute) whenever a tool uses the sandbox and every minute while
  `sandbox_exec` waits for a long command.
- **Cleanup has four layers.** The agent is told to call `sandbox_delete`.
  When the session ends (stdin closes, SIGTERM/SIGINT/SIGHUP), the server
  deletes everything labelled with its session. If the process is killed
  outright, the deadline stops the sandbox and erases its disk; the stopped
  record no longer counts against the cap. The hub's sweep (every five
  minutes) deletes stopped records and the live sandboxes of environments that
  lost access.
- **Commands** run detached (`POST /commands` with `detached: true`) inside a
  wrapper that writes stdout and stderr to `/tmp/t3m-logs/` and runs in its
  own process group; the server polls the status and, at the timeout, stops
  the command through the API and kills the group by its marker.
- **Files** move through signed upload and download URLs, which only reach
  `/home/user` and `/tmp`. Uploads go to `/tmp`; a download from elsewhere is
  copied to `/tmp` first.
- **Uploads go from the environment.** `sandbox_upload_repo` runs
  `git bundle create` (or `git archive`) locally, uploads the file and fetches
  it into the sandbox, so private repositories work without giving the sandbox
  any git credentials.
- **Drift.** CI runs the server's unit tests (a fake client that runs the
  "remote" shell scripts locally), the hub's tests (the real SDK client
  against a local mock of the API, the module's rules over HTTP), and an
  end-to-end test of the server's Manager against a real hub
  (`services/mcp-hub/test/cross`). `.github/workflows/sandbox-live.yml` runs
  the same end-to-end path against the real API weekly.

## MCP hub and Pterodactyl (`services/mcp-hub`, `apps/dashboard/server/ptero.ts`, `mcphub.ts`)

Some agent tools need credentials that mustn't sit in environments, where
people have `sudo`. These tools are served by the **MCP hub**: one internal
service on `t3-control` and `t3-egress`, and the gateway on every environment network (no published ports; on the tailnet outbound only, to reach
panels there) that hosts every
such MCP endpoint, one module each: `ptero` (Pterodactyl game servers),
`codemap` (shared code maps) and `sandbox` (the cloud sandbox key and rules).
Modules can take per-environment settings (each environment's Pterodactyl
server access), and the hub keeps an audit log of what agents changed, which
the dashboard copies into `audit_log` (Settings → Agent activity). Details are
in [`mcp-hub.md`](mcp-hub.md).

- **Two ports.** The agent port (8318) serves `POST /mcp/<module>` over
  stateless Streamable HTTP, plus one-time transfer links. The admin port
  (8319) serves the dashboard's management API. Every admin call needs
  `MCP_HUB_MANAGEMENT_PASSWORD`, because environments can reach both ports.
- **The dashboard is the source of truth.** On every change and on startup it
  pushes the whole state: module configs (with keys) and, per opted-in
  environment, a sha256 of its token and its modules. The hub keeps it in
  `/data/state.json` so it works across restarts.
- **Environments get a token, not keys.** `/etc/t3m-mcp/hub.json` (root:dev
  0640) holds the hub's URL, the environment's token and its modules.
  `configure-mcp.sh` registers each module as an HTTP MCP server in
  `~/.claude.json`, `~/.codex/config.toml` (in its own marked block) and
  `~/.gemini/settings.json` (`httpUrl` and `headers`).
  `agent-guidance.sh` adds `share/PTERO.md` and installs the `ptero-servers`
  skill (the plugin deploy runbook) in `~/.claude/skills`, `~/.codex/skills`
  and `~/.gemini/skills`.
- **Opt-in is per environment** (`EnvRecord.features`), on top of the global
  switch. Opting out or deleting the environment drops its token from the hub.
- **The Pterodactyl module uses the Client API only.** The hub enforces the
  allowlist, read-only servers, `confirm` for deletes and kill, and a guard on
  world data. A dedicated subuser's panel permissions are a second line.
- **Files.** File edits are exact replacements applied in the hub, so the agent
  never sends whole files. Uploads and downloads go through single-use links
  that the agent's `curl` streams through the hub to Wings' signed URLs.

## Code maps (`apps/dashboard/server/codemaps.ts`)

Each tracked repository has one shared map that every agent reads with
`codemap_get` (the MCP hub's `codemap` module, see
[mcp-hub.md](mcp-hub.md#code-maps-module)), instead of mapping the codebase
with research agents before it plans. The dashboard keeps the maps current;
the map itself never passes through it.

- **The Code maps page** lists the tracked repositories (HTTPS clone URL,
  optional branch) and the settings: on/off, the **mapper environment**
  runs happen in, the model (Claude with fast mode by default: T3's
  `modelSelection.options` `fastMode`), the poll interval, the debounce and the
  run timeout. Settings live in the `codemaps` settings domain; repositories and run history in `codemap_repos` and `codemap_runs`.
- **Finding new commits.** Every `pollMinutes` (5) the runner runs `git
  ls-remote` as dev in the mapper environment, so the tokens from Settings →
  Git apply to any host. A Gitea webhook (`POST /api/hooks/codemap/<id>`,
  `X-Gitea-Signature` HMAC with the page's secret, outside session auth) only
  triggers an immediate poll of that repo. The payload is ignored, so a forged
  body can't choose a commit.
- **Coalescing.** A new head waits `debounceSeconds` (120), so a burst of
  pushes is one run. There's at most one run per repo, and pushes during a run
  are mapped by one follow-up run aimed at the newest head.
- **A run.** The runner:
  1. checks the commit out in a dedicated clone, `/home/dev/codemaps/<id>`
     (detached, cleaned; nobody else works there, so no worktrees pile up);
  2. registers the clone as a T3 project (`t3_project_create`);
  3. asks the hub for a run token (`start-run`);
  4. starts a thread there through the developer API's `threads.create`,
     full-access, with the prompt from `codemapPrompt()`.

  An incremental run reads `git diff <mapped>..<target>`, edits only the
  affected sections with `codemap_edit` and publishes. A first map, an admin's
  **Rebuild from scratch**, or a mapped commit that's gone after a force push
  writes the whole map. The prompt forbids subagents and changes to the
  checkout.
- **Finishing.** Every 30 s the runner reads the hub's `run-status`. A publish
  sets `mappedSha`. These count as failures: a thread that goes idle without
  publishing (after a 90 s grace period), an expired or cancelled run, and the
  timeout. On a failure the run is cancelled and the old map stays. After 3
  failures for the same head it waits for a newer head or **Map now**.
- **Settling.** After a publish the runner settles the mapping thread
  (`t3_thread_organize`, `settle`) once its last turn has ended, so finished
  maps don't pile up in the mapper environment's active threads. Settling from
  outside applies at once, even mid-turn, so it waits for the thread to go idle
  (`toSettle` on the repo); it stops trying after 6 hours or when the thread is
  gone. Threads of failed runs stay active for someone to look at.
- **Hub state.** `buildHubState` pushes the repos and heads (no secrets) and
  adds `codemap` to every environment's modules while code maps are on.
  Environments get a hub token at creation for this, and `syncHub` runs when
  code maps are turned on or off. `agent-guidance.sh` adds `share/CODEMAP.md`
  to CLAUDE.md/AGENTS.md: call `codemap_get` before exploring, read only the
  diff since the map's commit, and hand the map to subagents.

## Settings and secrets (`apps/dashboard/server/settings.ts`, `secrets/`)

All dashboard state is in Postgres, so one `pg_dump` (plus the master key)
backs up the control plane. Only global skills (`DATA_DIR/skills/`) stay on
disk.

- **`app_settings`**: one row per domain (core, image, pricing, git, gitea,
  gitAccess, agents, sandbox, ptero, locks, codemaps, reviewBot, smallModel,
  resources, skillsGit, audit), each with a `version`. Writes run in a
  transaction, check the version they started from (409 when someone saved
  in between; cookie requests may send it as `If-Match`), and add an
  `audit_log` row `settings.<domain>` naming the changed keys with secrets
  redacted. The server keeps an in-memory snapshot, loaded before it serves
  anything, so reads stay synchronous.
- **Records and runtime state** have their own tables so frequent updates
  touch one row: `environments` (owner, role, features, Pterodactyl access,
  resources, idle stop; `env_owners` is now a read-only view over it),
  `management_api_keys`, `codemap_repos`, `codemap_runs`, `codemap_state`,
  `skills_git_runs` and `lock_catalog`.
- **Secrets** are never stored in plaintext. A setting's secret field holds
  `{"$secret": "<ref>"}`, and the `secrets` table holds an envelope per ref:
  a random 256-bit data key encrypts the value with AES-256-GCM, the master
  key wraps the data key (also AES-256-GCM), and the ref is the additional
  authenticated data of both, so a ciphertext can't be moved to another slot.
  This covers git and Gitea credentials, provider keys, webhook secrets, the
  session secret, every environment's proxy key, hub token and API session,
  and management, user and model proxy keys. Proxy keys are found by a hash
  column when an environment authenticates.
- **The master key** is `T3M_MASTER_KEY` (base64, 32 bytes) with key id
  `T3M_MASTER_KEY_ID`. Without it the dashboard uses `DATA_DIR/master.key`,
  generating it (0600, with a warning) only while no secret exists yet. If
  secrets exist and their key is missing, `/readyz` says so and nothing is
  overwritten. To rotate: set the new key and id, list the old ones in
  `T3M_MASTER_KEYS_OLD` (`<id>:<base64>,…`), run
  `node dist/server/cli.js rotate-secrets`, then drop the old keys.
- **Upgrading from `settings.json`.** On the first start after migrations,
  the dashboard imports `DATA_DIR/settings.json` in one transaction
  (encrypting every secret), then renames it to
  `settings.json.migrated.<timestamp>` (0600). A corrupt file is left alone
  and `/readyz` reports it instead of the dashboard crashing.

## Runtime, health and metrics (`apps/dashboard/server/main.ts`, `runtime/`)

- **Entry points.** `app.ts` builds the app (`createApp`) without starting
  anything; `main.ts` connects the database, runs migrations, loads the
  keyring and settings, starts the supervisor and both listeners (`PORT`
  8080, `ENV_API_PORT` 8081). Routes live in `routes/`.
- **RuntimeSupervisor.** Every background loop (meter, key refresh, desktop
  cleanup, identity sweep, hub audit import, Gitea board sweep, archive and
  transcript sweeps, skills Git, worker GC, code maps, review bot, board
  watches, resource monitor, environment networks, audit retention) runs
  under one supervisor with one abort signal and per-worker counters.
- **Graceful shutdown.** On `SIGTERM`/`SIGINT`: readiness turns false, both
  listeners stop accepting, SSE streams and lock long-polls are closed, the
  supervisor aborts and waits for running ticks and environment operations
  (create, update, delete, start, stop), then the database closes. After
  30 s it exits anyway; compose allows 40 s.
- **Probes.** `/healthz` answers 200 while the process runs. `/readyz` answers
  200 only when the database is migrated, settings and the keyring are
  loaded, Docker answers and the last network reconcile succeeded; otherwise
  503 with the reasons. Compose healthchecks use them for the dashboard, the
  proxy (`/t3/v1/health`), the hub and docker-guard.
- **`/metrics`** (Prometheus text; an admin session or
  `Authorization: Bearer $METRICS_TOKEN`): `t3m_worker_runs_total`,
  `t3m_worker_errors_total`, `t3m_worker_last_success_seconds`,
  `t3m_worker_running` per worker, `t3m_meter_lag_seconds`,
  `t3m_containers{state}`, `t3m_sse_connections` and
  `t3m_http_request_duration_seconds` by matched route.

## Audit log (`apps/dashboard/server/audit.ts`, web `pages/Audit.tsx`)

`audit_log` records admin and security events (sign-ins and failed sign-ins,
users, setup, settings changes, environment lifecycle, git and Gitea
credentials, API keys, desktop grants, shares, boards, limits) and, copied
from the hub, agent actions (`hub.*`, including `hub.git.push` and
`hub.gitea.*`). Admins browse it on the Audit log page (`GET /api/audit`,
filters by category prefix, actor (`system` for none), target and time).
`app_settings.audit.retentionDays` (default 365, 0 keeps everything) drives
an hourly job that deletes older rows in batches of 5,000.

## Users and sessions (`apps/dashboard/server/users.ts`, `auth.ts`, `setup.ts`)

The dashboard has user accounts with two roles. They live in **Postgres**
(`db.ts`, migrations in `migrations.ts`), like all other dashboard state (see
"Settings and secrets"). Only global skills stay on disk.

- **Database.** Compose runs `postgres:17-alpine` on its own `internal`
  network, `t3-db`. Only the dashboard joins it; environments, which have
  `sudo`, are on their own networks and can't reach it.
  - `DATABASE_URL` can point at an external server instead. The bundled
    container still starts, since the dashboard waits for it to be healthy.
  - Without `DATABASE_URL`, the dashboard builds the URL from
    `POSTGRES_HOST` and `POSTGRES_PASSWORD`, percent-encoding the password,
    so any characters work.
  - Migrations run at startup in one transaction under an advisory lock.
  - Start-up retries the connection for a minute, then keeps retrying in the
    background. Meanwhile `/api/session` reports `db-unavailable` and the UI
    explains it, instead of the container crash-looping.
  - Tests use PGlite (an embedded Postgres) through the same `Db` interface,
    and so can local development (`DATABASE_URL=pglite:<dir>`).
- **Roles.**
  - **Admins** can do everything there was before.
  - **Users** see only the environments they own. They can start, stop,
    restart, update, pair, and see logs and paired devices.
  - Every cookie route declares its policy where it's defined
    (`server/http/policy.ts`: `allow("user")`, `allow("admin")`,
    `allowEnvOwner()`). When the app is built, a check walks every route and
    refuses to start if one has no policy, so a forgotten route fails closed.
    `test/rbac.test.ts` keeps the table of user-reachable routes.
  - Environment routes also check ownership (`assertEnvAccess`). Someone
    else's environment answers 404, as if it didn't exist.
- **Owners.** `env_owners` maps an environment to a user. `users.directory`
  mirrors users and owners in memory, so listings don't query per
  environment. The `{owner}` in the git author template is the owner's
  display name.
- **Passwords and sessions.**
  - Passwords are scrypt hashes.
  - The `t3m_sid` cookie holds 32 random bytes; only their sha256 is stored.
    Sessions last 30 days after their last use.
  - Disabling a user, changing a password or setting a temporary one ends
    their sessions.
  - New users and password resets get a temporary password, shown once, and
    must choose their own at the next sign-in. Until they do, every other
    route answers `403 password_change_required`.
  - Failed sign-ins back off per username after 3 failures, and per client
    address after 30 (behind Tailscale Serve, browsers can share one address).
- **There is always an admin.** The last active admin can't be demoted,
  disabled or deleted. Users who own environments can't be deleted.
- **Recovery.** `node dist/server/cli.js reset-admin <username>` gives that
  user a new temporary password and makes them an active admin, creating the
  account if needed.

### Setup and the upgrade from one password

Until there is an active admin, every API route answers
`409 setup_required`, and the UI shows the setup wizard.

- **Who may run it.** The wizard first asks for a secret, so nobody else on
  the network can claim the first admin account:
  - the one-time setup code the dashboard prints to its log at start, or
  - on an upgrade, the old `ADMIN_PASSWORD`.

  Passing either sets a two-hour `t3m_setup` cookie.
- **Upgrade vs fresh.** It counts as an upgrade when the stored settings have
  environments or `ADMIN_PASSWORD` is set. On an upgrade, the wizard groups
  every environment by its old free-text owner (the record, or the
  container's `t3m.owner` label). Each group goes to the new admin or to a new
  user, with the username derived from the text.
- **All or nothing.** Nothing is stored until **Finish**. Then the admin, the
  new users (with temporary passwords, shown once) and the owners are written
  in one transaction. The answers, but never passwords, are kept in the tab's
  `sessionStorage`, so a reload resumes. After setup, `ADMIN_PASSWORD` isn't
  used; the dashboard warns at start while it's still set.

## Desktop sign-in (`apps/dashboard/server/desktopauth.ts`)

The desktop opens `#authorize-desktop` in the browser. The signed-in user
approves a loopback callback; a single-use, two-minute code returns to the
app, which exchanges it with an S256 PKCE verifier at `/api/desktop/token`.
Only literal IPv4/IPv6 loopback HTTP callbacks at `/t3m/callback` are allowed.
The token exchange isn't throttled: codes are 256 random bits and spent on
first use, and behind Tailscale Serve every client shares one address, so a
throttle would let anyone block everyone's sign-in. Each user keeps at most 10
pending codes.

- **Grants.** The app receives a `t3md_` bearer token once. Postgres stores
  only its SHA-256 hash. Expiry slides 90 days from use, written at most once
  a minute. Cookie sessions and developer API keys cannot authenticate this API.
- **Ending sign-in.** Desktop sign-out or revoking a device in the dashboard
  deletes its grant. Disabling or deleting the user, changing their password,
  or setting a temporary password revokes all their grants in the same
  transaction as browser sessions. Expired grants are purged opportunistically.
- **Environment sessions.** Five-minute pairing links carry
  `T3 Manager desktop · <device> · g:<grant id without dashes>` (100 chars
  maximum). Pairing first revokes that grant's earlier session in the
  environment, since the app only pairs again to replace it.
- **Cleanup after revocation.** The transaction that deletes a grant also
  queues it in `desktop_session_cleanup`. A sweep (after each revocation,
  every minute, and shortly after a dashboard start) expands the queue to one
  row per environment, revokes matching `client.label`s in running ones and
  deletes their rows. Stopped or failing environments keep theirs, so a laptop
  that's signed out while an environment is stopped loses access once it runs.
  Rows for deleted environments are dropped, and rows older than 31 days
  expire, since T3 sessions last at most 30.
- **Preferences.** Hidden flags live in `desktop_env_prefs`, keyed by user
  and environment name. They are shared across that user's desktop devices,
  and cleared when the dashboard creates or deletes an environment of that
  name.

All `/api/desktop/v1` routes require the desktop bearer token. Users see and
control only their own environments; admins can access every environment.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/me` | User, dashboard origin and grant id |
| GET | `/envs` | Visible environments, owners and hidden flags |
| PUT | `/envs/:name/prefs` | Set the user's hidden flag |
| POST | `/envs/:name/pair` | One-time pairing credential and HTTPS base URL |
| POST | `/envs/:name/start` | Start the environment |
| DELETE | `/session` | Revoke the current grant |
| GET | `/shares/users` | People to share with (see Thread sharing) |
| POST | `/shares` | Register shares the person's own environment prepared |
| GET | `/shares/incoming` | Shares to this person, with the credentials to open them |
| GET, PUT, DELETE | `/locks`, `/locks/:scope/:key` | Read or change setting locks (admins only for changes) |
| … | `/boards/*` | Board changes (see Boards inside T3 Code) |

The app accepts a plain `http://` dashboard only on this computer (loopback),
and signing in again ends the sign-in it replaces.

Cookie routes `/api/desktop/authorize` (POST) and `/api/desktop/grants`
(GET, DELETE `/:id`) require a dashboard session and permit regular users;
grant listings and revocations are restricted to the current user.

## Thread sharing (`apps/dashboard/server/shares.ts`, T3 Code `apps/server/src/t3m/`)

A person can share one T3 Code thread with other people on the same
dashboard, as **Read** or **Read & send**, for at most 24 hours. Shared threads
appear in the recipient's sidebar under **Shared**, and open in the normal chat
view. This replaces upstream's guest links, which need T3 Connect; their
entry points are hidden.

```
owner's desktop app ──1. t3m.share.prepare──► owner's T3 Code (issues sessions, nothing granted yet)
        │ 2. POST /api/desktop/v1/shares (owner's own sign-in) ──► dashboard records the share
        └─3. t3m.share.confirm──► owner's T3 Code checks /api/env/shares/outgoing, then grants
recipient's desktop app ──GET /api/desktop/v1/shares/incoming (own sign-in)──► dashboard
        └──── bearer session to the owner's environment, straight over the tailnet
```

- **The dashboard keeps the record** in Postgres (`thread_shares`,
  `share_connections`): owner, recipient, thread, permission, expiry, and the
  recipient's session token for the owner's environment.
- **People share, environments don't.** An environment's proxy key is readable
  by its agents, so nothing reachable with it creates a share or returns a
  credential. Shares are registered and incoming credentials fetched by the
  desktop app with the person's own sign-in (`/api/desktop/v1/shares`, the owner
  of the environment only). With the proxy key an environment can only list its
  own shares (`/outgoing`, with each recipient's session id, never a token), end
  them, and list who shared what with its owner (`/received`, no credentials).
  Older images get 410 `moved_to_desktop` for `POST /`, `/incoming` and `/users`.
- **Environment ids are pinned.** Recipients' apps key share connections by the
  owner's T3 environment id, so the dashboard reads each environment's id itself
  (docker exec to `/.well-known/t3/environment` on loopback) every 5 minutes and
  at each share, stores it in `env_identities` (UNIQUE), refuses an environment
  that reports an id another one holds, and hands recipients that id, never one
  an environment claims. A recipient's app also refuses to connect when shares
  name one id at two addresses.
- **The owner's T3 Code issues and enforces.** `prepare` issues one bearer
  session per recipient on the owner's server and keeps a pending row
  (`t3m_share_pending`): the sessions reach nothing yet. `confirm` turns on only
  the shares `/outgoing` lists for exactly those sessions, thread, permission and
  expiry, and an empty `confirm` (or a pending row older than 10 minutes in the
  reconcile) revokes them. The reconcile also turns on a registered share whose
  app never confirmed. Sessions have subject
  `t3m-share:<user id>`, and keeps per-thread grants beside it. The session
  only has `orchestration:read`, plus `orchestration:operate` and
  `filesystem:read` when a grant is Read & send, and expires with the
  recipient's last grant. On top of the scopes, a share policy covers every RPC
  method (`SHARE_RPC_POLICY` must name each one, so a method upstream adds
  doesn't compile until someone classifies it). It allows only the granted
  threads, filters the shell to them, hides server settings, allows only
  thread-level commands for Read & send (send, stop the run, answer requests,
  model and plan mode, queue, revert), and caps the thread's runtime mode at
  what it was when shared. HTTP routes outside a short allowlist refuse share
  sessions.
- **The recipient's desktop app opens shared threads.** It fetches incoming
  shares with its own sign-in and connects to the owner's environment like any
  bearer environment. Bearer requests aren't origin-checked, and the tailnet
  policy above already lets members reach `tag:t3` on 443. The web UI inside an
  environment can't share or open shared threads: it only lists incoming shares
  (`t3m.share.incoming`, from `/received`) and says to use the desktop app.
- **When shares end:** on expiry, on Stop (the thread's Share dialog or
  **Account → Thread sharing**), when the thread is settled, archived or
  deleted, and when the owner or recipient is disabled, removed or changes
  password, or the environment changes owner. A settled thread's shares end
  for good: unsettling it doesn't share it again. The owner's server ends its
  grants on those thread events, and reconciles with the dashboard on start and
  every 30 s. When a recipient's last share in an environment ends from the
  dashboard side, the dashboard also revokes their session there at once.
- **Attribution.** A message from a recipient carries `sharedBy`, set only by
  the owner's server, and shows "Sent by <name>". The agent gets the text as
  written.

**Read & send isn't a sandbox.** The recipient can't open a terminal, but they
can ask the agent to run commands in the owner's environment. Share Read & send
only with people you'd let use that environment.

## Boards (`apps/dashboard/server/boards.ts`, `boardstream.ts`, `boardgitea.ts`)

GitHub-Projects-style planning that knows about T3. The dashboard's Postgres is
the source of truth (migration 7). T3 Code calls workspace folders *projects*,
so this feature is **Boards** and its items are **cards** (`KEY-12`).

- **Model.** `boards` (key, automation switches), `board_statuses` (each has a
  **category**: todo, in progress, review, done; automation targets categories
  so columns can be renamed), `board_fields` (custom text, number, single
  select, date), `board_items` (core fields, custom values as jsonb, a
  fractional `rank` within its column, a `version`, and the plan columns),
  `board_item_links` (threads, PRs, issues) and `board_activity` (history,
  comments and plan versions in one table, ordered by an identity column).
- **One write path.** Every card change locks the row, bumps `version`, writes
  activity and publishes the new card to the board's stream after the
  transaction commits. Content edits (title, description, repository, custom
  values) also bump `content_version` (migration 9) and must send the
  `contentVersion` they started from; a stale one gets `409` with the current
  card. Moves, quick edits (status, assignee, priority, labels), comments,
  links and automation don't touch `content_version`, so they never make
  someone's open edit conflict. (The legacy `version` check still works for
  old clients.)
- **Order.** `rank` is a base-62 string between its neighbours
  (`shared/boards.ts → rankBetween`), so a move writes one row. Ties sort by
  card number.
- **Access.** Every signed-in user may read boards and create, edit, comment on
  and link cards (the `/api/boards…` routes with `allow("user")`). Creating,
  deleting and configuring boards is admin-only, checked by the allow-list and
  again in `boards.ts`. Only a card's creator or an admin may delete it.
- **Live updates.** `boardstream.ts` is in-process pub/sub with one sequence
  per board, starting at the clock so a restart never reuses an id. The page
  opens `GET /api/boards/:key/stream` (SSE) with the board's `seq` from its
  last fetch; missed events (the last 500) are replayed from `Last-Event-ID`,
  otherwise the server sends `reset` and the page refetches. Streams end after
  10 minutes so EventSource reconnects through the session check.
- **Gitea links.** Pasting an issue or PR URL looks it up with the token saved
  for that server in Settings → Gitea CLI (`/api/v1/repos/…/issues/<n>`, which
  answers for PRs too and says whether they're merged). Without a matching
  server the link is kept with an unknown state.

### Plan → Implement (`boardplan.ts`, `boardprompts.ts`, `boards-env.ts`, `boardauto.ts`, `boards-sync.ts`)

One card is one thread, one branch and one pull request. Nothing splits a
card into sub-cards, threads or PRs, and every prompt says so.

```
Todo ──Plan──► planning ──plan ready──► Implement ──► In progress ──PR──► In review ──merged──► Done
                 ▲            │
                 └─ Request changes (same thread, still plan mode; the new plan is the next version)
```

- **Plan** (`POST /api/boards/items/:id/plan`) checks the user may use the
  environment (`assertEnvAccess`), then calls `t3_thread_launch` through the
  dashboard's MCP client (`threads.ts`). It uses `interactionMode: "plan"` and a
  worktree on a new branch named after the card (`t3m-12-short-title`), started
  from origin's default branch with `startFromOrigin`, so T3 Code fetches it
  first and never builds on a stale local branch. The default is `origin/HEAD`
  of the project's checkout; a checkout made with `git init` and pushed later has
  none, so `REPO_INFO_SCRIPT` falls back to `origin/main`, `origin/master` or
  `origin/<checked-out branch>`, whichever was published. Only when origin has
  none of these (or there's no remote) does the thread start from the
  checkout's local branch. The `run` activity records the base (`base`). If that branch already exists in the checkout (an earlier thread
  on the card made it), the thread gets the first free `-2`, `-3`, … name
  (`freeBranch`, from `git for-each-ref` in the container); when the branches
  can't be listed it asks for the plain name. The project list in the dialog puts the project whose `origin`
  matches the card's repository first (`git` runs in the container as `dev`).
  The thread becomes the card's **primary** link, and the card stays in Todo.
- **Plans come back through T3 Code.** `BoardReactor` (a T3 Code patch) follows
  the threads `GET /api/env/boards/links` names and posts **snapshots** to
  `/links/sync`: thread state, interaction mode, the newest finished proposed
  plan and the thread's PRs. Events only mark a thread dirty. The reactor
  then reads the thread and sends the whole snapshot, and reconciles every
  30 s, so a lost request is repaired. Applying a snapshot is idempotent:
  - A new plan id is the next plan version, kept in activity. The same plan
    re-sent, or grown (Codex streams drafts), replaces the text
    (`plan_source_id`, migration 8).
  - Leaving plan mode while a plan is ready means it was approved in T3 Code
    itself.
- **Request changes** sends the feedback with `t3_thread_send` and
  `interactionMode: "plan"`. **Implement** sends the implement prompt with
  `interactionMode: "default"`. That argument is the T3 Code patch to
  `t3_thread_send`, which switches the thread's mode first and refuses to go
  above the caller's ceiling. Older images reject it, so they need **Update**.
- **Models** (`threadmodels.ts`, migration 13). A board keeps default models
  for planning and implementing (`boards.thread_models`, set in board
  settings, admins only); the Plan / Run dialog starts from them and can
  change them for one card. The choice is stored on the thread's link
  (`board_item_links.models`). Plan launches with the planning model, Run
  without plan with the implementing one. **Implement** switches the thread
  to the implementing model with `t3_thread_configure` *before* it sends the
  prompt, only when that differs from the planning one; if the switch fails
  it answers 422 and sends nothing, so a plan is never implemented on a model
  nobody chose. null means the environment's default (for Implement: keep
  the thread's model). Pickers read `GET /api/boards/:key/models?env=`
  (also `/api/desktop/v1/boards/:key/models`, `assertEnvAccess`), which
  calls T3 Code's `orchestrator_capabilities` and caches each environment's
  answer for a minute. Launches use that catalog for each model's own option
  ids (Claude `effort`, Codex `reasoningEffort`, `fastMode`) and drop an
  effort the model doesn't offer; with no catalog they fall back to the
  review bot's rule. An unreachable environment answers `{ providers: [],
  error }` and the pickers switch to typed fields.
- **Automation** (`boardauto.ts`, pure) maps an event and the board's rules to
  at most one move by status category:
  - Implementation starting moves a card out of Todo. Planning never moves it.
  - A PR opening moves it to review, a merge to done, and a close without
    merging back to in progress.
  - Settling with no PR moves it to done; this rule is off by default.

  A person's manual move in the last 10 minutes wins (an agent's status edit
  doesn't hold automation off). Moves are written as `system` activity.
- **Gitea sweep.** Every minute the dashboard re-reads up to 100 open or
  unreadable PR and issue links with the server's token, so a PR merged on
  Gitea moves its card even when no thread reports it.
- **Second PR.** A card with more than one PR that isn't closed shows a
  warning. Nothing is done automatically.
- **One at a time.** Plan, Run, Request changes and Implement for one card
  run one after another (`boardplan.ts → oneAtATime`), so a double click or
  the dashboard and desktop app at once can't launch two threads or send a
  prompt twice.
- **Snapshots are checked one by one.** `/links/sync` validates each thread's
  snapshot on its own and cuts long titles and plans to size, so one bad
  thread never blocks the others. It answers `{ applied, rejected }`.

### Card watches (`boardwatch.ts`)

A card's thread is told when someone else changes the card, the way T3 Code
wakes a thread that watches a pull request.

- **Who watches.** The card's one thread, once linked: Plan, Run, Add to board,
  or an agent's `board_item_create` / `board_item_watch` set
  `board_item_links.watching`. The agent stops with `board_item_unwatch`, a
  person with the thread chip in T3 Code (`POST /api/desktop/v1/boards/items/:id/watch`).
- **What wakes it.** Changes by people and by other agents: comments, title
  and description, status, assignee, priority, labels, links. The thread's own
  writes (its tools and its reactor snapshots) and automation never do.
  `boards.ts` calls `BoardDeps.onItemChange` after every committed change.
- **How.** Changes are coalesced per thread (15 s after the last, at most 60 s
  after the first) into one message, "Update on board card T3M-12 …, which T3
  Code is watching for you:", sent with `t3_thread_send` and a `notification`
  (the T3 Code patch). T3 Code shows it as a notification row and, like a PR
  watch's wake, queues it behind a running turn or starts one. Images without
  the argument get a plain message instead.
- **Loop guard.** After 10 wakes in a row caused only by agents, the watch
  stops and the thread is told. A person's change resets the count.
- **Linking tells the thread.** Add to board (create or link) sends the thread
  an immediate message naming the card and asking the agent to keep it
  current (`boardwatch.ts → linkedMessage`).
- Sends run on one queue per thread, so a hung environment only delays its own
  threads. The watch ends only when T3 Code says the thread is gone (deleted or
  archived), not when its environment is stopped.
- Pending wakes live in memory; a dashboard restart drops ones not yet sent.

### Review bot (`boardreview.ts`, `reviewbot.ts`)

One admin-configured bot audits the pull request of every card that's in a
review-category status. Settings live in the `reviewBot` settings domain
(`GET/PUT /api/review-bot`, admin-only); reviews in the `board_reviews` table,
one per card and PR URL.

- **Where it runs.** In one reviewer environment, like the code map runner's
  mapper environment, so usage is charged there and reviews don't depend on
  the implementer's environment being up. The base repository is cloned once
  to `/home/dev/reviews/<host-owner-name>` (`REVIEW_PREPARE_SCRIPT`, which also
  fetches `refs/pull/<n>/head`) and registered as a T3 project. Each review is
  a thread in a worktree started at `origin/<head branch>` (fork PRs:
  `origin/pr/<n>`), launched with the configured model; the effort option is
  `effort` for `claudeAgent` and `reasoningEffort` for `codex`.
- **Why it pushes to the PR branch.** A separate review PR would break "one
  card, one PR", and comments alone leave the fixing to the implementing
  thread. The bot commits each fix separately with a `T3-Review-Fix: <ref>`
  trailer and comments on the card. Fork PRs can't be pushed to, so there it
  only comments.
- **How it's linked.** A non-primary, non-watching thread link with
  `role = 'reviewer'`. The bot's `board_comment` calls resolve its card through
  that link; card watches only wake primary threads, so card changes never wake
  the bot, and it can't take the card over. Its `board_item_update` calls are
  refused (it reads and comments only). The reactor follows the link until
  it's settled (`/api/env/boards/links`).
- **Waking the implementer.** The bot's comments are agent changes from another
  thread, so the card watch wakes the implementing thread as usual. The
  watcher labels them "<name> (review bot)" and adds a line asking it to
  `git pull --rebase` before its next push. The implement and run prompts, and
  the message sent when a thread is added to a card, describe the bot when it
  covers the board (`reviewBotLines`).
- **The runner.** A 30 s tick follows active reviews, then starts new ones (at
  most 3 per tick). A card change (`onItemChange`) also runs the start pass a
  couple of seconds later, so a card moved to review starts at once. For each active review it
  reads the PR from Gitea and the thread from T3 Code:
  - merged or closed: settle once the turn ends (give up waiting after 6 h);
  - a turn running past `turnTimeoutMinutes`: interrupt it and mark the review
    failed, leaving the thread unsettled so someone can look at it;
  - idle with a new head: wait `debounceSeconds` for pushes to settle, then
    compare the audited commit with the head. Commits that all carry the
    trailer are just marked audited. Otherwise it sends a follow-up (only the
    new commits, or the whole PR after a force-push), up to `maxRounds` audits.
  - its thread deleted, archived, settled by hand or unlinked from the card:
    stop.
  PRs whose branch names contain anything but letters, digits and `. _ / -`
  aren't reviewed: the names end up in the git commands the bot runs.
  Reviews are claimed in the database before a thread starts, and every state
  change is guarded by the expected state, so a tick and a Run review / Stop
  click can't start two threads or undo each other.
- **Manual controls.** `POST /api/boards/items/:id/review` starts a review (or
  asks a running one for a full re-audit); `…/review/stop` interrupts and
  settles it. Everyone may use them, like other card actions. A stopped or
  failed review doesn't restart by itself; a review closed with its PR restarts
  when the PR's link reads open again.
- Turning the bot off starts no new reviews or follow-ups; running reviews
  still settle when their PR ends.

### Agent board tools (`boards-agent.ts`, T3 Code `mcp/toolkits/board/`)

Agents in T3 Code threads get `board_*` tools in T3's own MCP server (the
`t3-code` server they already have). They aren't in the MCP hub, because T3
knows which thread is calling: `board_item_current` needs no ids, and writes
are attributed to that thread. The tools forward to
`/api/env/boards/agent/*` with the environment's proxy key.

- **Tools:**
  - `board_list` and `board_item_search` read across boards.
  - `board_item_current` and `board_item_read` return one card: description,
    plan, links, recent comments.
  - `board_item_update` takes names, not ids. Status is a name or a
    category (key or label), assignee a username (`board_list` lists them),
    custom fields field name → value. It edits the title and description too:
    without a `contentVersion` the edit applies on top of the current card
    (retried once if a person saved in between). It never touches the plan.
  - `board_comment` and `board_item_link` default to the calling thread's
    card.
  - `board_item_create` makes a card for the calling thread's own work and
    links the thread as its one thread, watching it (like `link_pull_request`
    plus `watch_pull_request`). A thread already on a card gets `409`.
  - `board_item_watch` puts the calling thread on a card that has no running
    thread and watches it; `board_item_unwatch` stops the wakes and keeps the
    link.
- **No deletion, and one card is one thread and one PR.** An agent creates a
  card only for its own thread; follow-up work goes in a comment or the PR.
  A card's plan only ever comes from its thread's own plan.
- **Limits:** 60 agent writes per minute per environment, and bodies up to
  64 KB.
- **Errors:** the dashboard's 4xx messages are written for the agent ("This
  board has: Todo, In progress, …"). Other failures become a generic "try
  again".
- **Visibility:** the tools are hidden from MCP clients that aren't threads,
  such as the dashboard's own client.

### Boards inside T3 Code (`boards-ui.ts`, T3 Code `t3manager/boards/`)

T3 Code's web and desktop apps show boards at `/boards`: the boards list, then
a board's Kanban or Table and its card panel, built to match the dashboard's
Boards page. A signed-in admin also creates boards and changes their settings
there.

- **The environment's key never acts as its owner.** Agents can read the
  proxy key (it's their model key, and they have `sudo`), so anything it
  authenticates is treated as the environment or its agents:
  - `/api/env/boards/view/*` only reads (boards, a card, the environment's
    thread → card map). It shows nothing the agent board tools don't.
  - Agent tools and reactor snapshots are recorded as "<owner>'s agent", with
    a bot icon, never as the person.
- **Reading.** The app calls one RPC, `t3m.boards.call` (`boards`, `board`,
  `item`, `threadCards`), which the server forwards to `/api/env/boards/view/*`.
  It needs `orchestration:operate`; share sessions are denied it.
- **Changing.** Everything the dashboard's Boards page does is the person's
  own change: cards (new, move, edit, delete), comments, linking and unlinking
  PRs and issues, Add to board, watch / stop watching, remove from card, Plan,
  Run, Request changes and Implement, and for admins new boards and board
  settings. The desktop app sends
  them from its main process with its T3 Manager sign-in (the `t3md_` grant,
  which stays encrypted on the computer) to `/api/desktop/v1/boards/*`.
  - The renderer names an operation, not a path; the main process maps it to
    a fixed route.
  - The dashboard applies the Boards page's rules (`planActions`; deleting a
    card is its creator's or an admin's; board settings are admin-only).
    Linking a thread or starting Plan or Run also checks that the person may
    use that environment, whose name the view routes return.
  - In a browser, or a desktop app that isn't signed in, boards are read-only,
    with a note saying where to change them.
- **Threads and cards.**
  - A thread's header shows its card like its PR (`T3M-12 · In review`, the
    plan state while planning, an eye while watched, dimmed for a previous
    thread). Its menu opens the card, watches or stops, or removes the thread
    from the card. A signed-in desktop app shows **Add to board** on a thread
    without one, which creates a card with the thread as its one thread, or
    links it to a card that has no running thread; elsewhere it's shown
    disabled with the reason.
  - Sidebar rows show the card ref.
  - Both read one cached `/view/threads` map per environment, refreshed every
    15 s by a single shared timer (every 5 s for the open thread's
    environment, and on focus), and right after a change made here.
- **Shared UI.** The boards list, board view, Kanban, Table, card panel and
  Inbox are the dashboard's own components from `packages/boards-ui`
  (`@t3m/boards-ui`, logic in `@t3m/boards-core`). T3 Code's patches only add
  thin adapters in `apps/web/src/t3manager/boards/`: `client.ts` (reads
  through `t3m.boards.call`, writes through the desktop app, polling for
  updates) and `kit.tsx` (T3 Code's own buttons, dialogs and sheets), so the
  view looks like T3 Code. `npm run sync` and the builds copy both packages
  into the checkout as `packages/t3m-boards-*` (excluded from patches), and
  the env image gets them through the `t3m-packages` BuildKit context. The
  Inbox shows when the desktop app is signed in
  (`/api/desktop/v1/me/inbox`).
- **Not live.** The view polls (the board every 5 s, an open card every 5 s)
  instead of using the dashboard's SSE stream, which needs a dashboard
  session.

### Review verdicts, dependencies, archive, transcripts, inbox

- **Review verdicts.** The review bot's summary comment starts with
  `Verdict: approved | fixed | changes-requested | needs-human`. When its turn
  ends, `ReviewRunner.takeVerdict` reads the line from the card's activity
  (only that thread's comments since the turn started) into `board_reviews`
  (`verdict`, `verdict_summary`, `verdict_sha`, `rejections`), shown on the
  card. `needs-human` stops the review; so do `stopAfterRejections`
  changes-requested verdicts in a row (default 3), which keeps the
  implementing thread and the bot from going back and forth.
- **Review settings per board** (`reviewBot.profiles[<KEY>]`): extra
  instructions and a model for that board's cards. **Wait for CI**
  (`waitForCi`): a review or follow-up starts once the head's Gitea commit
  status isn't pending, and the prompt says what failed. **Review on the PR**
  (`postPrReview`): each verdict is posted as a Gitea review (approve,
  request changes, or comment for needs-human).
- **Gitea webhook** (`POST /api/hooks/gitea`, signed with
  `reviewBot.webhookSecret`): push and pull request events run the board
  sweep and wake the review runner at once instead of at their next poll.
- **Dependencies** (`board_item_deps`, `boards-extra.ts`): "blocked by"
  between cards, cycles refused. Plan and Run on a card waiting for
  unfinished cards answer 409 unless sent with `force`. When a card is done,
  the cards that waited for it get a comment (which wakes their threads).
  Kanban cards show their open blockers.
- **Archive** (`board_items.archived_at`, `boards.archive_after_days`):
  archived cards leave the board's views and keep their history; a board can
  archive done cards N days after they closed (hourly sweep). **Archived** on
  the board lists and restores them.
- **Transcripts** (`GET /api/boards/items/:id/links/:linkId/transcript`):
  anyone who can see a card can read its threads, read-only with tokens and
  keys masked, including other people's environments and the review bot's,
  which T3 Code can't open. Every 10 minutes settled card threads are copied
  into `board_thread_snapshots`, which answer once the thread or its
  environment is gone.
- **Inbox** (`GET /api/me/inbox`, the Inbox page): plans ready to approve,
  reviews that need a person, the person's open cards (blocked ones say so)
  and comments that @mention them in the last two weeks.
- **Clone on Plan/Run** (`POST /api/boards/items/:id/clone {env}`): when no
  project in the chosen environment has the card's repository, the start
  dialog clones it into `~/workspace/<name>` (with the environment's git
  tokens; `owner/name` goes to the default Gitea server) and adds it as a
  project.
- **Plan versions**: the card panel diffs any two plan versions from the
  card's activity.
- The review, dependency, archive and transcript routes are also on the
  desktop API (`/api/desktop/v1/boards/*`), with the person's own sign-in.

### Refine a description and the small model (`smallmodel.ts`, `modelkeys.ts`, `boards-refine.ts`)

- **Small model** (`smallModel` settings domain → `model`, Settings → Small
  model, `GET/PUT /api/small-model`, admin-only): one fast, cheap pool model
  for quick jobs the dashboard does itself. Refining card descriptions is the
  first. Calls go to the proxy's OpenAI-compatible `/v1/chat/completions`,
  which serves Claude, GPT and Gemini models in one shape.
  `GET /api/small-model/models` lists the pool's models for the picker.
- **Charged to the person.** Each person gets their own proxy key for these
  calls (`user_model_keys`, migration 17), made on first use and registered
  through the same `ProxyKeyRegistry` as API keys. `apiClientKeys()` adds them
  as `{ env: "dashboard" }`, so the meter charges the person and the block
  list refuses the key while they're over a limit. `createSmallModel` also
  limits one request at a time and 20 a minute per person.
- **Refine** (`POST /api/boards/items/:id/refine {body?}`, open to every
  user, also on the desktop API): sends the card's title and description (or
  the draft being edited) with `REFINE_SYSTEM` from `boardprompts.ts` (keep the
  meaning, add nothing, keep code and refs) and answers `{ body, model }`. It
  never writes: the card panels show the current and refined text side by
  side, the refined one editable, and Replace saves it through the normal
  versioned PATCH. `BoardDetail.refine` tells the UIs whether to offer it.

## Setting locks (`apps/dashboard/server/locks.ts`, T3 Code `apps/server/src/t3m/SettingLocks.ts`)

Admins can hard-set T3 Code settings for every environment. A locked
setting can't be changed by anyone, admins included, until an admin unlocks
it. Admins lock from the dashboard (**Settings → Locked T3 Code settings**) or
from T3 Code, with the lock button beside a setting; **Settings → Server-wide
locks** in T3 Code lists every lock.

```
dashboard: one lock list ──long-poll (proxy key)──► each environment's T3 Code server
   ▲                                                   │ enforces server-setting locks
   │                                                   │ sends every lock to its clients
   │                                                   ▼
   └── PUT/DELETE /api/desktop/v1/locks ── app (env web UI, desktop): lays device-setting and
       (an admin's desktop sign-in)        theme locks over this device's own settings
```

- **One list, two kinds.** A lock is `{ scope, key, value }`. `server` locks
  are T3 Code server settings (top-level keys or dot paths, upstream's
  managed-policy rules). `client` locks are per-device settings
  (`ClientSettings` keys such as `chatWidth`, plus `theme` for the theme and
  light/dark mode; only built-in themes, since imported ones live on one
  device). Per-device choices, personal state, anything that can carry a
  credential, and settings desktop's native side reads from disk (quit
  confirmation, SnapShot) can't be locked (`T3M_UNLOCKABLE_*_KEYS` in T3 Code's
  `packages/contracts/src/t3mLocks.ts`).
- **Live, no restart.** Each server long-polls `GET /api/env/locks?since=…`
  (about 25 s per request) with its proxy key and keeps the last list in
  `<T3 home>/userdata/t3m-locks.json`, so locks hold while the dashboard is
  down. A change reaches clients on the existing `settingsUpdated` event, which
  older clients ignore.
- **Server locks** reuse upstream's managed-policy overlay
  (`makeManagedSettings`): the value is laid over every read and writes that
  change it are refused, including per-project overrides. A lock this build
  can't enforce is skipped and logged, not fatal, since one dashboard serves
  every image. A policy file (`/etc/t3code/policy.json`), if present, wins.
- **Client locks** are applied by the patched app: `useSettings` lays them
  over this device's saved settings and drops writes to locked keys, and
  `useTheme` does the same for the theme. Saved values are never touched, so
  unlocking brings back each person's own choice.
- **Who can lock from T3 Code.** An admin signed in to the desktop app; the
  change goes through that sign-in (`/api/desktop/v1/locks`), never through an
  environment, whose proxy key its agents can read. `/api/env/locks` only
  serves the list (and `canManage` is always false; `PUT`/`DELETE` there answer
  410 for older images). In the env web UI locks are read-only. Share sessions
  never see locks, and an app ignores the lock list of a connection it made only
  to open someone else's shared thread. Every change is written to the audit
  log (`lock.set`, `lock.remove`, `lock.organization`, with `via`) before it is
  applied, so a change that can't be audited never happens.
- **Catalog.** Each server reports the settings it can lock (key, label, JSON
  Schema, default) to `POST /api/env/locks/catalog` on start. The dashboard
  keeps the newest build's list for its "Lock a setting" picker; a report from
  an admin-owned environment always beats one from any other environment, and
  admins can clear a list that came from a non-admin environment.

**Not covered.** The hosted app.t3.codes and the mobile app ignore device and
theme locks (server locks still apply to them). The catalog (which settings the
dashboard's picker offers) is still reported with the proxy key; an admin-owned
environment's report wins, so an agent there could shape the picker, but not
the locks. Someone with sudo in a container can edit their own server, which
bypasses enforcement for that environment only.

## Usage limits (`apps/dashboard/server/limits.ts`, `meter.ts`, `services/proxy/t3ext/access.go`)

Each user has two limits, the way Claude and ChatGPT subscriptions do:

- **A 5-hour session and a week.** Each window opens at the user's first
  request after the previous one ended, so a quiet user's clock isn't
  running.
- **Dollars, not tokens.** Limits are a cost budget, priced with
  Settings → Pricing, and stored as micro-dollars. Users only see a
  percentage and the reset time; admins see dollars as well.
- **Defaults and overrides.** The global policy (Users page) sets the
  default. A per-user override replaces it for one or both windows, or makes
  the user unlimited. Admins aren't limited by the default, only by their own
  override.
- **Manual reset.** An admin can reset either window or both. The window
  ends now, so the next request opens a new one. Requests that started
  before the reset but haven't been counted yet don't count.
- **Which window a request counts in.** The one it started in. A long
  request that started before the current window opened, but after the
  previous one ended, was really the first, so the window moves back to it.
  One that started in an earlier window (or before a reset) doesn't count:
  each window keeps a `floor_at` for this.
- **A zero limit** blocks the user until it's raised.

**Metering.** Every 10 s the dashboard's meter does the following:

1. Reads the proxy's usage feed (`GET /t3/v1/usage/feed`) from the cursor in
   `meter_state`. The feed lists events in the order they were written. Event
   keys are request start times, so a long request lands after newer ones; a
   time cursor would skip it. The cursor carries the proxy database's ID: if
   that database is recreated, the meter reads the new one from the start.
2. Maps each key fingerprint to an environment, then to its owner.
3. Prices each request.
4. In one transaction per page:
   - inserts it into `usage_charges`, keyed by event, so a replay is
     harmless
   - adds it to the owner's `usage_windows`
   - moves the cursor forward

Notes:

- The first run starts at the feed's head: history isn't charged.
- Requests from environments with no owner are recorded without a user.
- Unpriced models count as $0, and the Users page lists them.
- Charges are kept 35 days.

**Enforcement.** The proxy refuses requests from over-limit users:

- **Computing blocks.** After any batch that charged something, after any
  change to users, owners or limits, and every minute anyway, the dashboard
  computes the block list:
  - every proxy key of a user over a limit, until that window resets (the
    later reset if both are over; with no end for a zero limit)
  - every proxy key of a disabled user, with no end

  It sends the whole list with `PUT /t3/v1/blocks`, one push at a time, so
  an older list never overwrites a newer one.
- **The proxy side.** t3ext registers an `sdk/access` provider that runs
  before the config key check. A blocked key gets
  `429 {"error": "T3 Manager usage limit reached (weekly). Resets …"}`;
  anything else falls through to the normal check.
- **Resets happen on time.** Blocks lift themselves at their reset time, even
  if the dashboard is down.
- **Codex WebSocket.** Its turns re-authenticate, so a block applies on the
  next turn.
- **Realtime client secrets.** Requests with one skip the access manager,
  so a one-line hook in upstream's realtime middleware checks the key that
  minted the secret.
- **Not exact.** A request that's already running finishes. Usage is counted
  a few seconds after a request ends, so a user can go a little over a limit,
  much as with the real subscriptions.
- **Why not remove keys instead?** Removing keys from the proxy would have
  meant rewriting its whole key list, with the "never remove the last key"
  hazard. Users would also only have seen a generic 401.

**In T3 Code.** For an environment whose owner has limits,
`/api/env/cliproxy` lists a first account, "T3 Manager plan". Its 5-hour and
weekly windows come in Claude's usage shape, so **Usage → Limits** in T3 Code
shows the user's own budget above the pool accounts.

## Developer API (`apps/dashboard/server/devapi.ts`)

`/api/v1` lets scripts run threads, control environments, call models and, with
management keys, administer T3 Manager (see
[developer-api.md](developer-api.md)). It is a separate Hono sub-app mounted
before the dashboard's `/api`, authenticated only by API keys (`apikeys.ts`):

- `t3mk_` plus 32 random bytes. Only the sha256 is stored.
- **Management keys** (admins) live in the settings file, so they work
  without the database. **User keys** live in Postgres (`api_keys`, cascading
  with the user) and are mirrored in memory: loaded at start, after every
  change and every minute. Both are checked in constant time.
- Each key has **scopes** (`shared/scopes.ts`, shared with the web UI) and an
  environment scope. A user key also only reaches environments its user owns at
  the moment of the request, and stops working when the user is disabled or
  deleted. Admin routes (`devapi-admin.ts`) need management scopes, which user
  keys can't hold, and call the same functions as the dashboard's admin routes.

The session cookie doesn't work there, and the keys don't work anywhere else.

- **Models (`cpa.ts`).** `/cpa/openai/*` and `/cpa/anthropic/*` are forwarded
  to the proxy's `/v1/*` through an allowlist of model routes, with bodies
  streamed both ways. Every API key has its own proxy client key
  (`t3m-api-…`), registered with the proxy on first use and labelled in usage
  statistics; the caller's own credentials (`Authorization`, `x-api-key`,
  `?key=`) never reach the proxy. The meter charges user keys' proxy keys to
  their user (as `api:<key name>`), and `computeBlocks` blocks them with the
  user's environment keys, so limits and blocks work exactly as for agents.
  Management keys' proxy keys aren't in the meter's map, so they're counted by
  the proxy but never charged.
- **Closing the gaps.** A revoked user key stops authenticating at once, but
  its row stays for 35 days so usage the proxy reports late is still charged.
  The meter waits for the key mirror to load and rebuilds its key map for every
  feed page. A key's first model call pushes the block list before the key is
  registered with the proxy, so a user who's over a limit can't slip a request
  through with a new key. In the proxy, `t3ext` keeps `"generate": false`
  records that used tokens (see `services/proxy/T3_PATCHES.md`).
- **T3 Code's thread API.** Every environment's T3 serves an orchestrator MCP
  endpoint (`POST /mcp`) with `t3_project_list`, `t3_thread_list`,
  `t3_thread_launch`, `t3_thread_send` and `t3_thread_read` (plus
  `t3_thread_organize` for settling code map threads). The first five are the
  tools the `t3 thread` CLI itself uses. `t3mcp.ts` is a small Streamable HTTP
  client for it: `initialize`, keep `Mcp-Session-Id`, `tools/call`, with JSON
  or SSE replies. It starts a new MCP session when T3 forgets one (after a
  restart).
- **Reaching a loopback port.** T3 listens on 127.0.0.1 inside the container.
  For each HTTP request the dashboard runs `socat - TCP:127.0.0.1:<T3_PORT>`
  with `docker exec` (stdin attached, as `dev`), wraps the exec's stdio in a
  Duplex (`docker.openExecStream`) and gives it to Node's HTTP client as the
  socket. This works without the tailnet, and nothing new listens on an environment network.
- **Credentials.** `/mcp` only accepts *MCP client* sessions; tokens from
  `t3 auth session issue` are rejected, and they couldn't carry a runtime-mode
  ceiling anyway. So the dashboard signs in the way any MCP client does, through
  T3's OAuth flow for MCP clients:
  1. `t3 auth pairing create` mints a one-time pairing code with the scopes
     `full-access` needs.
  2. `POST /oauth/mcp/register`.
  3. `POST /oauth/mcp/decision` approves the request with
     `{_tag: "pairing-code", access: "full-access"}`.
  4. `POST /oauth/mcp/token` exchanges the code (PKCE).

  The 30-day token is stored in the environment's record
  (`EnvRecord.apiSession`) and renewed a week before it expires, or when T3
  answers 401. The dashboard then revokes its older sessions. They show in
  the environment's paired devices as "T3 Manager API". Deleting the
  environment deletes the record.
- **Events.** `threadstream.ts` keeps one poller per (environment, thread),
  shared by every SSE client following it. Each tick:
  1. Read the activity timeline from the first item that may still change
     (or after the last one).
  2. Have each subscriber diff that read against its own state
     (`diffThreadState` in `threadlogic.ts`).
  3. Send each subscriber the resulting `thread`, `item.added`,
     `item.updated` (with text deltas), `run.*` and `input.required` events.

  Item events carry their position as the SSE `id`, so `Last-Event-ID`
  resumes exactly. A subscriber that joins with an earlier start triggers one
  full re-read for it. The poller runs every 0.75 s while the thread works,
  every 4 s while it's idle, backs off on errors and stops 30 s after its last
  subscriber leaves. Streams are capped at 10 per key and 100 in total.
- **Why polling rather than T3's WebSocket push.** T3's web app gets
  token-level updates over an internal WebSocket RPC (`subscribeThread`), but
  that protocol changes with upstream. The MCP tools are the contract T3's own
  CLI depends on.

## Environment image and toolchains (`images/t3-env`)

The image is `buildpack-deps:trixie` plus every supported version of Node,
Python, Java, Go, Ruby, PHP, Rust and Clang, with their package managers.
Versions are managed by mise (system installs) and rustup. The lists of what
gets installed are plain files in `toolchains/`, so changing them doesn't
touch the Dockerfile. See [toolchains.md](toolchains.md).

The build ends by writing `/usr/local/share/t3m/toolchains.json`. The
dashboard reads it from the image through a created-but-never-started
container and the archive API, caches it per image id, and shows it in
**Settings → Environment tools**. Each environment summary compares the
container's image id with the current image's, which drives **Update
available**. `envs.update` swaps the container and keeps the volumes, and it
rolls back if the new container fails to start.

## Environment resources (`apps/dashboard/server/resources.ts`)

Every environment shares one host, so one runaway build or memory leak could
starve the rest. **Settings → Environment resources** sets default limits,
and each environment can have its own (**Resources…** in its menu):

- **Limits.** Memory (no swap beyond it), CPUs and processes, as Docker's
  `Memory`/`MemorySwap`, `NanoCpus` and `PidsLimit`. 0 means no limit, and
  that's the default. They're set when a container is created, and a save
  applies them to existing containers in place with `docker update`. Docker
  can't lift a memory or CPU limit in place; that applies at the
  environment's next **Update** (the card says so while the container still
  has the old limit).
- **Telemetry.** A monitor in the dashboard reads every running
  container's `stats` once a minute (CPU like `docker stats`, memory without
  the droppable page cache, process count), and home volume sizes from
  `docker system df` at most every 10 minutes. `GET /api/resources/usage`
  serves it: admins see the host's load and memory too (a bar at the top of
  Environments); people see their own environments' meters on the cards.
- **Idle stop** (off by default). With **Stop idle environments after N
  hours** set, the monitor stops an environment that had no model request
  through the proxy (`usage_charges`), no CPU use above 5% of a core and no
  dashboard work (developer API, boards, code maps, the review bot) for N
  hours, and marks it `idleStoppedAt`. `envs.apiTarget`, which every one of
  those goes through, starts such an environment again and waits up to two
  minutes for its T3 Code to answer; concurrent callers share one wake. An
  environment someone stopped on purpose isn't woken. The code map mapper,
  the review bot's environment, worker environments (the worker pool only
  picks running ones) and environments set to **Keep awake** are never
  stopped. A desktop app can't wake an environment by itself (its
  tailnet node is down), so people start theirs from the Environments page.

## Worker environments (`apps/dashboard/server/workers.ts`)

The review bot and code maps used to run in one person's environment: their
threads filled that person's sidebar, their clones sat in that person's home,
their model use counted toward that person's limits, and restarting that
environment stopped both. A **worker** is an environment created with
"Worker" ticked (`EnvRecord.role = "worker"`): it has no owner (it can't be
given one), so its model use, on its own proxy key, shows under its name in
Usage and is never charged to a person.

- **The worker pool.** The review bot's environment and the code maps'
  mapper environment can be one environment or `@workers`. With the pool,
  each new review or mapping run goes to the running worker with the fewest
  reviews (or runs) in flight; ties go to the same worker for the same
  repository (rendezvous hashing), so its clone and T3 project are reused.
  A review stays in the worker it started in (`board_reviews.env`); a mapping
  run records its env, which the hub checks writes against. With no worker
  running, the review fails with a message saying so, and code maps show a
  poll error.
- **Cleanup.** Every hour the dashboard runs a script in each environment
  the bots use. It removes the T3 worktrees and branches of reviews that are
  over (any `review/*` branch not stored on a running review in
  `board_reviews.branch`, untouched for an hour), review clones with nothing
  left in them and no fetch for 14 days, and, in mapper environments, code
  map clones of repositories no longer tracked. It does nothing to review
  worktrees while the database is unavailable.

## Proxy fork policy

`services/proxy` is a squashed `git subtree` of upstream. Changes are new
files plus one line in `cmd/server/main.go`, so `git subtree pull` stays
clean. See `services/proxy/T3_PATCHES.md`.

## T3 Code from source (`images/t3-env/t3code`)

Environments run a patched T3 Code, not the npm `t3` release. The repository
holds no T3 Code source, only:

- `upstream.json`: the upstream repo and the pinned commit (plus the release
  version stamped into the build).
- `patches/<upstream path>.patch`: one cumulative `git diff` per changed file,
  stored at that file's path. New files are `--- /dev/null` diffs, deletions
  `+++ /dev/null`. `--full-index` keeps the preimage blob ids, which is what
  lets `git apply --3way` merge them onto a newer upstream.

`npm run sync` makes `.build/t3code` (a blobless partial clone at the pin with
every patch applied). People and agents edit there, and `npm run save` turns
the checkout's diff against the pin back into `patches/`. `npm run upgrade --
<ref>` moves the pin and 3-way merges every patch, leaving conflict markers
labelled `upstream <sha>` / `t3m patch`. The checkout remembers what it held
after the last sync or save (`.git/t3m-state.json`), so `sync` and `upgrade`
refuse to discard unsaved edits, and `save` refuses to delete patches that a
failed sync or upgrade never applied.

The image's `t3code` stage runs `npm run build`. That runs upstream's own
release steps (version stamp, `pnpm install`, `vp run build:desktop`, the Rust
resource monitor, `cli.ts build-exe`, `build-cli-archive.ts`) with upstream's
exact Node and pnpm. It then unpacks the Linux archive into `dist/`, which the
image copies to `/opt/t3m/t3code`, with `/usr/local/bin/t3` running it.
`dist/t3m-build.json` records the commit and a digest of the patch set. The
executable bundles its own Node, and T3's self-update only runs under its boot
service or desktop app, so `t3 serve` can't replace itself with a stock release.

`npm run build:desktop` builds the same patched checkout into desktop installers
("T3 Manager": AppImage and .deb, and a Windows NSIS installer cross-built on
Linux; dmg on a Mac) in `dist-desktop/`. It runs upstream's
`build-desktop-artifact.ts` after the same JS build. Two things keep a patched
desktop app from turning into stock T3 Code or fighting it:

- **No release feed; it rebuilds itself instead.** Upstream writes
  `app-update.yml` only when the build sees `GITHUB_REPOSITORY` or
  `T3CODE_DESKTOP_UPDATE_REPOSITORY`. The build clears them, then fails if any
  feed file was produced, so the app never updates to upstream's release. In its
  place, a `T3ManagerUpdates` patch keeps a clone of this repo, offers an update
  when `master`'s build digest differs from its own, runs `build:desktop` there
  when asked and installs the result (PATCHING.md → Desktop updates).
- **Its own identity.** A handful of patches change the app id
  (`com.bloxblast.t3manager`), product name, Electron profile and T3 home
  (`~/.t3manager`), Linux desktop entry and deb package name. Sharing `~/.t3`
  would put both apps' local backends on one database and lock. The
  `t3code://` scheme stays: it is the renderer's origin, which T3 servers
  trust for cookie sessions. (Only cookie sessions are origin-checked; bearer
  clients, like the desktop app's paired environments and shared threads, work
  from any origin.)

The build also bakes in upstream's public T3 Connect config (Clerk key, relay
URL) from its `.env.example`, like upstream's release does, so sign-in and the
relay work as in the official app.
