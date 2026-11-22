# MCP hub and environment gateway

The MCP hub (`services/mcp-hub`) is one internal service that serves the
agents' tools that need credentials or shared data. It has four modules:

- **ptero**: tools for diagnosing and managing game servers on a Pterodactyl
  panel.
- **codemap**: one shared, automatically updated map of each tracked
  repository, so agents don't each map a codebase before they plan (see
  [Code maps module](#code-maps-module)).
- **sandbox**: the cloud sandbox provider's key and rules. The agents' MCP
  server stays a stdio process in the environment (it packs repositories and
  writes downloads locally) and calls the hub for everything else (see
  [Sandbox module](#sandbox-module)).
- **git**: streaming Git and Gitea brokers with repository scopes and protected
  branch rules (see [Git and Gitea broker](#git-and-gitea-broker)).

```
env container ──HTTP, Bearer <env token>──▶ mcp-hub:8318 /mcp/<module>   ──▶ panel /api/client
                                            mcp-hub:8318 /transfer/<id>   ──▶ Wings (wss, uploads, downloads)
sandbox-mcp (stdio, in the env) ──────────▶ mcp-hub:8318 /api/sandbox/*  ──▶ sandbox provider
              └── file contents ──────────────────────────────────────────▶ provider's signed URLs
dashboard ─────HTTP, Bearer <management>──▶ mcp-hub:8319 /admin/*
```

## Why a hub

Agents run as `dev` with `sudo`, so anything written into an environment can
be read there. A Pterodactyl key can change production game servers, and a
sandbox key can start machines billed to the account and reach every other
environment's sandboxes, so:

- **The key stays out of environments.** Only the dashboard and the hub hold it.
  An environment gets `/etc/t3m-mcp/hub.json` (root:dev 0640) with the hub's
  URL, its own random token and the modules it may use.
- **The hub enforces the rules.** These checks run in the hub, so an agent
  can't get around them:
  - only allowlisted servers are visible;
  - read-only servers refuse every change;
  - deleting files or databases, and the `kill` signal, need `confirm: true`;
  - world folders and the server root can't be deleted or moved.
- **Only the Client API is used** (`/api/client`, `ptlc_` keys). It can't
  create, delete, suspend or reinstall servers. `panel.ts` has one method per
  allowed endpoint and no generic request. A test fails if it ever names
  reinstall, backups, subusers, schedules, allocations, settings or the
  Application API. The dashboard refuses `ptla_` (Application API) keys.

## Pieces

**Hub (`services/mcp-hub`)**

- It is a standalone npm package bundled into `dist/server.mjs`, with an image
  built from its `Dockerfile`.
- The compose service `mcp-hub` joins the control and egress networks and each
  environment network, with no published ports. It also joins the tailnet,
  outbound only (see [Network](#network)).

**Ports and endpoints**

- **Agent port 8318:**
  - `POST /mcp/<module>`: Streamable HTTP, stateless. A new MCP server is
    built per request for the environment the token belongs to. Responses are
    SSE, so progress notifications reach the client during long waits.
  - `/transfer/<id>`: one-time transfer links.
  - `/healthz` and `/readyz` (also on the admin port).
- **Admin port 8319:** management calls need `MCP_HUB_MANAGEMENT_PASSWORD`.
  The management port stays on the control network; credentials still protect every
  admin route. `/healthz` and `/readyz` are public on both ports.
  - `PUT /admin/state`
  - `GET /admin/health`
  - `POST /admin/modules/<id>/test`
  - `POST /admin/modules/<id>/<route>`, for example `ptero/servers`.

**State**

- The dashboard pushes the whole state on every change and on startup. It
  retries for a minute while the hub starts.
- The state holds the module configs (with keys) and, per environment, a
  **sha256 of its token** and its modules.
- The hub keeps it in `/data/state.json` (0600) so it keeps working across
  restarts.
- An unknown token gets 401. A module that isn't turned on for the
  environment gets 403, with a message saying where to enable it.

**Transfer links** (`src/transfers.ts`)

- The hub can't read or write files inside an environment, so
  `ptero_upload_file` and `ptero_download_file` return a single-use link
  (5 minutes) and an exact `curl` command.
- The link already knows which environment, server, path and size cap it is
  for, so the request itself can't choose anything.
- The hub streams the body to or from Wings' signed URLs, then checks the
  uploaded size.

**Dashboard**

- `server/ptero.ts` holds the settings, validation and `hub.json`.
- `server/mcphub.ts` holds the management client, the state builder and the
  tokens.
- `envs.syncHub()` pushes state, then writes `hub.json` into every container
  and runs `configure-mcp.sh` and `agent-guidance.sh` in running ones.

**Per-environment opt-in**

- On top of the global switch, each environment must be turned on. This is
  stored as `EnvRecord.features.ptero` and set from Settings → Pterodactyl,
  an environment card's menu, or the New environment dialog.
- Turning it off, or deleting the environment, removes the environment's
  token from the hub.

**Image**

- `lib/configure-mcp.sh` registers each hub module the environment may use as
  an HTTP MCP server:
  - Claude Code: `mcpServers.ptero = {type: "http", url, headers}`.
  - Codex: a marked block with `[mcp_servers.ptero]`, `url` and
    `http_headers`, and `tool_timeout_sec = 360`.
  - Gemini CLI: `mcpServers.ptero = {httpUrl, headers, timeout: 360000}` in
    `~/.gemini/settings.json`.
  - It removes them when the module is off.
  - The `sandbox` module is registered as the stdio server shipped in the
    image (`/opt/t3m/sandbox-mcp/server.mjs`), which reads `hub.json` itself.
- `lib/agent-guidance.sh` adds `share/PTERO.md` to CLAUDE.md, AGENTS.md and GEMINI.md
  while ptero is on. It also copies the `ptero-servers` skill
  (`share/skills/ptero-servers/`) into `~/.claude/skills/`,
  `~/.codex/skills/` and `~/.gemini/skills/`. The skill holds the step-by-step plugin deploy runbook
  (build → stop → back up and upload → start → verify → report), a tool
  reference and troubleshooting notes. Each copy carries a `.t3m-managed`
  marker; the script removes only marked copies when ptero is turned off,
  and leaves a user's own folder of the same name alone.

## Setting up Pterodactyl

1. Set `MCP_HUB_MANAGEMENT_PASSWORD` in `deploy/.env` (`openssl rand -hex 32`),
   then run `docker compose up -d --build`.
2. On the panel, create a dedicated user, for example `t3-agent`. Don't use an
   admin. Add it as a **subuser** on just the servers agents should reach,
   with permissions that match the mode you'll give each server:
   - **Read-only:** `websocket.connect`, `file.read`, `file.read-content`,
     `database.read`, `startup.read`, plus `activity.read` if your panel has it.
   - **Full:** the read-only set plus `control.console`, `control.start`,
     `control.stop`, `control.restart`, `file.create`, `file.update`,
     `file.delete`, `file.archive`, `database.create`, `database.delete`,
     `database.view_password` and `startup.update`.
   - **Never needed:** backups, subusers (`user.*`), schedules, allocations,
     `settings.*` or `startup.docker-image`.
3. Log in as that user and create a **Client API key** (Account → API
   Credentials). If you restrict its allowed IPs, include the Docker host's
   public address.
4. In **Settings → Pterodactyl**:
   1. Enter the panel URL and the key.
   2. Click **Test connection**. The hub checks the key, the account, the
      allowlisted servers' permissions and that each Wings node is reachable
      **from the hub's network**.
   3. Click **Load servers from panel** and set each server to Hidden,
      Read-only or Full. Optionally add a ready line, such as `Done \(` for
      Paper or `Listening on` for BungeeCord/Velocity, so `ptero_power` waits
      until the server is really up.
   4. Turn it on and save, then turn on the environments that should have it.

### Network

The hub joins the tailnet as `t3-mcp-hub` (`MCP_HUB_HOSTNAME`), so the panel
and the Wings nodes can be on the tailnet, on the internet, or both:

- `docker-entrypoint.sh` starts `tailscaled` in userspace mode (no TUN, no
  `NET_ADMIN`) with a local HTTP proxy on `127.0.0.1:1055`, and runs Node
  with `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY`/`HTTP_PROXY` pointing at it.
  Node's `fetch` and `WebSocket` (console, transfers) then go through
  Tailscale: tailnet IPs and MagicDNS names (`panel.<tailnet>.ts.net`) over
  the tailnet, anything else over the Docker host's normal network.
  `localhost`, `mcp-hub`, `dashboard`, `proxy` and `MCP_HUB_NO_PROXY` bypass
  it.
- It joins with `TS_AUTHKEY` (or `MCP_HUB_TS_AUTHKEY` for a different key).
  Without one, its log shows a login URL; log in, then restart the hub. Its
  node state lives in the `mcp-hub-tailscale` volume.
- It runs with `--shields-up`, so nothing on the tailnet can connect to it.
  Environments reach it through their own environment network.
- The auth key's tag (`tag:t3` in the README's setup) needs an ACL grant to
  the panel and Wings ports, for example
  `{ "src": ["tag:t3"], "dst": ["tag:ptero"], "ip": ["tcp:443", "tcp:8080"] }`.
  Since the hub isn't on the tailnet's inbound side, it needs no grant for
  itself. A separate key with its own tag (`MCP_HUB_TS_AUTHKEY`) keeps the
  grant narrower than giving every environment's tag the panel.
- If Tailscale doesn't come up within 45 s, the hub starts without it and
  logs that outbound traffic uses the host's network only.
- `MCP_HUB_TAILSCALE=false` turns all of this off.

Console, uploads and large downloads go to `https://<node fqdn>:<wings port>`
and `wss://…` directly, so:

- the Wings TLS certificates must be trusted by Node (public CAs, which
  includes Tailscale HTTPS certificates for `*.ts.net` names);
- Wings checks the websocket `Origin`, and the hub sends the panel URL, which
  is Wings' allowed origin by default;
- Cloudflare in front of Wings can cap uploads at 100 MB.

## Tools

All tools are prefixed `ptero_`. Every tool takes `server` (name, short id or
uuid), except `ptero_list_servers`.

**Read-only and full servers**
- `ptero_list_servers`
- `ptero_server_status`
- `ptero_diagnose`: state and resource pressure, console, crash reports, JVM
  crash logs, and errors from the end of `logs/latest.log`, with what to read
  next.
- `ptero_console_logs`
- `ptero_wait_for`
- `ptero_list_files`
- `ptero_read_file`: `cat -n` style, with `offset`/`limit`, `tail` and
  `grep`/`context`. Big files stream from Wings, `.gz` files are decompressed,
  and output is capped at 100 KB.
- `ptero_download_file`
- `ptero_list_databases`: credentials and `mysql://`/`jdbc:mysql://` URLs
  only on full servers.
- `ptero_get_startup`
- `ptero_activity`

**Full servers only**
- `ptero_send_command`: refuses `stop`/`restart`.
- `ptero_power`: start, stop, restart, or kill (with `confirm`). It subscribes
  to the console first and then waits for the state and the ready line.
- `ptero_edit_file`: exact replacement like the Edit tool. The hub reads,
  edits and writes the file. It keeps BOM and CRLF, refuses ambiguous matches,
  gives a whitespace hint on a miss, and aborts if the file changed meanwhile.
- `ptero_write_file`: new files only, unless `overwrite` is set.
- `ptero_upload_file`
- `ptero_pull_url`
- `ptero_mkdir`
- `ptero_rename`
- `ptero_copy`
- `ptero_compress`
- `ptero_decompress`
- `ptero_delete`: needs `confirm`, at most 50 paths, and the world guard
  applies.
- `ptero_create_database`
- `ptero_delete_database`: needs `confirm`.
- `ptero_set_startup_variable`

The MCP server's instructions, the tool descriptions, `PTERO.md` and the
`ptero-servers` skill give the agent its purpose rules:

- only use the tools for requests about these servers;
- databases are only for that server's plugins;
- don't upload or test plugins unless asked;
- ask before deleting, killing, or restarting a server with players on it.

## Code maps module

Mapping a codebase before planning is most of what agents spend tokens on, and
every thread used to do it again. The `codemap` module keeps **one map per
tracked repository** and gives it to every environment in one call. The
dashboard keeps each map current (see [architecture.md](architecture.md#code-maps-appsdashboardservercodemapsts)).

**Who gets it.** Every environment, while code maps are on (the Code maps
page). Unlike ptero there's no per-environment opt-in: a map only describes
code. Every environment gets a hub token at creation for this reason.

**Config** (`state.modules.codemap`, pushed by the dashboard, no secrets):
`{ repos: [{ id, title, remotes: ["host/owner/name"], defaultBranch, headSha,
headSeenAt, running? }] }`. The heads let `codemap_get` say where the branch is
now, not just what was mapped. It's pushed even while code maps are off, so the
dashboard can still show and manage stored maps.

**Storage** (`src/modules/codemap/store.ts`, in `$DATA_DIR/codemap/<id>/`,
files 0600, every write a temp file renamed into place):

| File | What |
| --- | --- |
| `map.md`, `meta.json` | The published map; `{commit, mappedAt, revision, runId, summary, bytes}` |
| `draft.md`, `run.json` | Only while a run is active: the run's working copy and its token hash, environment, target and base commits, expiry |
| `history/<rev>.md`, `.json` | The last 5 published revisions, for rollback |

Each map document is capped at 256 KB. A map can have up to 32 **parts**
(`parts/<name>.md`, e.g. one per package of a monorepo, each also up to
256 KB, 2 MB together), so a large repository keeps a short main map and puts
detail where it belongs. The config is capped at 50 repos.

**Reading** (every environment):

- `codemap_get({repo, section?, outline?})`. `repo` is any form of the origin
  URL (HTTPS, scp-style or `ssh://`, normalized to `host/owner/name` by
  `remote.ts`), `owner/name` or an id. The header gives the map's commit,
  revision and age, the branch head and when it was checked, a status
  (`current`, `behind (map …, branch …)`, `update running`, `no map yet`), and
  the exact git commands to see what changed since the map's commit. An
  outdated map is still returned. `outline` lists the headings; `section`
  returns one heading with its subsections. `part` reads one of the map's
  parts instead (the header lists them). Output is capped at 100 KB.
- `codemap_list()`: tracked repos and their status.
- `codemap_search({query, repo?, regex?, limit?})`: lines in every map and
  part (or one repo's) that contain `query` (case-insensitive), or match it as
  a regular expression on V8's linear-time engine, each with its repo, part,
  line number and the heading it sits under.

**Writing** (only a mapping run):

- The dashboard starts a run with `start-run {repo, env, targetSha, baseSha?,
  rebuild?, ttlMinutes?}` and gets a token (`cmr_…`; the hub keeps its sha256).
  It's valid for that repo, from that environment, until it expires (60 minutes
  by default) or a newer run replaces it.
- The writer tools are listed only for an environment with an active run (or
  for a request that calls one, so a late call gets a clear error), so other
  agents don't carry them. They are `codemap_read_draft`, `codemap_edit`
  (exact replacement, the shared `src/textedit.ts` that ptero's file edits use
  too), `codemap_write`, `codemap_delete_part` and `codemap_publish`. The
  read, edit and write tools take an optional `part`; a new part may be
  written in any run, an existing one only edited.
- **Edit, don't rewrite.** The draft starts as a copy of the published map.
  `codemap_write` (the whole map) is refused when a map exists, unless the
  admin asked for a rebuild or the old commit can't be diffed against. This is
  enforced here, not only in the prompt.
- `codemap_publish` checks the required `## ` sections (Purpose, Layout,
  Components, Data and state, Interfaces, Build, test, run, Conventions and
  gotchas, Where to start for common tasks) and the size, then swaps the draft
  in (with its parts) for the run's target commit, bumps the revision and
  records history (parts included, so a rollback restores them).
- **Cited paths.** The admin route `paths {repo}` returns the repository
  paths the published map and its parts cite (backticked tokens that look
  like paths). After each publish the dashboard checks them against the
  commit's tree in the mapper's clone (`git ls-tree`; a path counts as present
  at the root or below any folder). The Code maps page shows the result, and
  the first time a commit's map cites paths that don't exist, the dashboard
  starts one edit-only run at the same commit that is told which paths to fix.
  Readers see the old map or the new one, never a half-edited draft.

**Admin routes** (`POST /admin/modules/codemap/<route>`): `start-run`,
`run-status {runId}` (running, expired, published, cancelled or unknown),
`cancel-run`, `list`, `get {repo, revision?}`, `rollback {repo, revision}`
(publishes an old revision again as a new one) and `delete {repo}`.

## Per-environment access

Each environment entry in the hub's state can carry `scopes.<module>`: settings
for that environment only. A module's `applyScope(config, scope)` turns the
admin's config into the one that environment sees, on every request; a scope
the module can't parse makes the module unavailable to that environment
rather than falling back to everything.

The ptero module uses it for per-environment server access
(`{ base: "inherit" | "read-only" | "hidden", servers: { <id>: "hidden" | "read-only" | "full" } }`).
`base` applies to every listed server ("inherit": the server's own mode), and
`servers` overrides single servers, which may grant more than the base: for
example read-only everywhere for one person, with full access to a dev
server. The dashboard edits it under **Settings → Pterodactyl → Environments**
(the access button next to each opted-in environment) and only sends what
differs from the plain list. Pending transfer links are revoked when an
environment's scope changes.

## Audit log

The hub records what agents changed: every MCP tool call of a module whose
tool isn't annotated `readOnlyHint` (ptero writes, commands, power, databases;
codemap opts out with `audit: false`), and the sandbox module's create, exec
and delete calls, plus admin stops and the sweep's deletions. Arguments are
summarized: secrets (`password`, `token`, `apiKey`, …) are dropped, file
contents become a size, long strings are cut. Entries are numbered and kept in
memory and in `$DATA_DIR/audit.jsonl` (the last 10,000).

The dashboard reads them every 30 s (`GET /admin/audit?after=<seq>`) into its
Postgres `audit_log` as `hub.<action>`, with the environment's owner as the
actor, and shows them under **Settings → Agent activity**. `hub_audit_cursor`
keeps its place; the log's `epoch` changes when the hub starts a new file, so
the dashboard starts over instead of skipping entries.

## Sandbox module

The provider key, the limits and the rules live in the hub
(`src/modules/sandbox/`). The image's stdio server (`images/t3-env/sandbox-mcp`)
keeps its six tools and their behaviour, but every provider call is a
`POST /api/sandbox/<route>` with the environment's hub token:

- `config` returns the limits and paths (never the key).
- `list`, `get`, `create`, `remove`, `extend`, `run`, `start`, `status`,
  `stop`, `fileInfo`, `uploadUrl`, `downloadUrl`.

The hub decides, whatever the helper sends (`service.ts`):

- Sandboxes are labelled `t3m-managed=1`, `t3m-env=<the token's environment>`
  and the helper's `t3m-session`. Every call on an id checks the labels first
  (cached for a minute, so polling a command doesn't look it up each time).
- At most `maxSandboxes` live ones per environment, no larger than `maxSize`,
  always with the admin's auto-stop time and provider environment. `extend`
  always uses the admin's time.
- Short commands (`run`) are capped at 600 s. Long ones (`start`) are polled by
  the helper, which kills them at the timeout; a helper that skips that still
  can't keep a sandbox past its auto-stop unless it keeps using it.
- File contents never pass through the hub: `uploadUrl`/`downloadUrl` return a
  provider URL signed for one path under `/home/user` or `/tmp`, valid for an
  hour.

A sweep every five minutes deletes the records of stopped sandboxes and any
live sandbox whose environment may no longer use sandboxes (deleted, or access
taken away). It does nothing before the dashboard's first state push.

Admin routes (`POST /admin/modules/sandbox/<route>`): `test`, `sandboxes`
(every managed sandbox, for **Settings → Cloud sandboxes → Live sandboxes**)
and `terminate {id}` (the kill switch, audited).

## Adding a module

1. Implement `HubModule` (`src/modules/types.ts`):
   - an `id`, a `title` and a zod `configSchema`;
   - `registerTools(server, ctx)` for MCP tools (with `instructions`), where
     `ctx` holds the environment's name, its config (scope applied),
     `transfers` and `log`; and/or `agentApi` for a helper in the image;
   - `agentRaw: [{prefix, handle(ctx, req, res, subpath)}]` for streaming HTTP
     routes. Prefixes start with `/` and match that path or a child path.
     Dispatch runs before JSON parsing and method restrictions: handlers own
     method validation and body streaming. `ctx` contains `env`, scoped `config`,
     `log` and `audit`, just like `agentApi`. Authentication and module access
     use the same checks as the other agent routes;
   - optionally `applyScope`, `background` (started with the hub; returns a
     stop function), `audit: false`, `test`, `adminRoutes`, `describeError`
     and `shutdown`.
2. Add it to `src/modules/index.ts`.
3. In the dashboard:
   - push its config under `state.modules.<id>` from `buildHubState`;
   - add it to `modulesFor()`;
   - add it to `hub_modules`/`hub_where` in `configure-mcp.sh`.

## Development

```sh
cd services/mcp-hub
npm ci && npm run typecheck && npm test && npm run build
npm run typecheck:cross && npm run test:cross   # the hub with the image's sandbox client, end to end (needs the whole repo)
bash scripts/handshake.sh        # the built bundle over HTTP, as in CI (ptero and codemap)
SANDBOX_API_KEY=boat_… npm run test:sandbox-live   # sandbox contract test against the real provider
PTERO_PANEL_URL=… PTERO_API_KEY=ptlc_… PTERO_SERVER=1a2b3c4d npm run test:live   # a dedicated test server only
```

`test/codemap.test.ts` drives the codemap module the same way: remote
normalization, the status header, sections and outlines, edit-only runs, run
token scope and expiry, publish checks, history and rollback.

Tests use a local fake panel and Wings (`test/fake-panel.ts`: HTTP routes,
signed URLs, and a websocket console with origin check, auth, history,
commands, power state changes and token refresh). `test/hub.test.ts` drives
the real hub with the SDK's Streamable HTTP client.


## Readiness

`/healthz` returns 200 while the process serves requests. `/readyz` on both
8318 and 8319 returns `{ready:true,reasons:[]}` once a valid persisted state
has loaded or a valid state has been pushed, including an intentionally empty
state. It returns 503 with `{ready:false,reasons:[...]}` before that, for an
invalid configured module, or as soon as shutdown begins. Unconfigured modules
and unknown modules from a newer dashboard do not block readiness. The check
validates local configuration; upstream availability is checked by requests,
so a panel outage does not take unrelated modules offline.

## Git and Gitea broker

The `git` module keeps upstream Git and Gitea credentials in the hub. It has
raw HTTP routes rather than MCP tools. Each environment receives only its hub
token: HTTP Basic password (any username), `Authorization: Bearer <token>`, or
`Authorization: token <token>`. The admin API continues to require its own
Bearer management secret.

The dashboard pushes this config under `state.modules.git`:

```ts
{
  hosts: [{host, scheme: "https" | "http", auth:
    {kind: "token", username?: string, token: string} |
    {kind: "github-app", appId: string, installationId: string,
      privateKey: string, apiUrl?: string}}],
  gitea: [{id: string, url: string, token: string}],
  protectedBranches: ["master", "main"],
  defaultAllow: ["*"]
}
```

Hosts are lowercase `host` or `host:port`; the dashboard permits HTTP only
when the credential has `allowHttp`. Gitea URLs are normalized without trailing
slashes, and their IDs are the first 12 hex characters of SHA-256 of that URL.
An environment's `scopes.git = {repos:["owner/repo", "owner/*"]}` replaces the
repo allowlist. No scope uses `defaultAllow`; an invalid scope permits no repos.
Repo names are matched case-insensitively and `*` permits all repos.

- `/git/<host>/<path>/info/refs?service=git-upload-pack|git-receive-pack`
  (GET) and `/git/<host>/<path>/git-upload-pack|git-receive-pack` (POST)
  stream smart HTTP to the configured origin, preserving the query and Git
  headers. The last two repo path components determine `owner/repo`, with
  `.git` removed. Unknown hosts get 404; disallowed repos get 403.
- Static credentials become upstream Basic auth, using `x-access-token` when
  no username was configured. GitHub App credentials mint installation tokens
  with an RS256 JWT via `apiUrl` (default `https://api.github.com`). Tokens are
  cached until ten minutes before expiry, at most fifty minutes. Redirects
  are never followed with credentials.
- Receive-pack buffers only its command pkt-lines (at most 1 MiB), through
  the flush packet. Gzip bodies are decoded as streams and forwarded decoded,
  with content encoding and length headers removed. The pack remains streamed.
  Updates, creations and deletions of `master`, `main`, configured protected
  branches and a known Gitea default branch are refused before contacting the
  Git upstream. A mixed push refuses every ref. Git gets a report-status
  response, including side-band channel 1 when requested, so it prints
  `[remote rejected] ... (blocked by T3 Manager: push to a branch and open a pull request)`.
- `/gitea/<id>/api/v1/...` swaps the environment token for the server's
  `Authorization: token ...`. Repo routes use the same allowlist. Merge,
  admin, branch protection, repository edits (`PATCH`, which could change the
  default branch), deletion and transfer, token, SSH/GPG key, repo hook and
  collaborator routes are denied as specified by the broker policy. Contents,
  diffpatch and merge-upstream writes whose target branch (`new_branch`, else
  `branch`, else the default branch) is protected are refused, as are deleting
  or renaming a protected branch. If the default-branch lookup fails and no
  branch was specified, the write is refused. Only those JSON bodies are
  buffered, up to 1 MiB; other request and response bodies stream.

Gitea default branches are looked up with server credentials and cached for
five minutes. A failed Git default-branch lookup leaves `master`, `main` and
explicit protected branches guarded. Audits use module `git`: `git.push`
contains `{refs:[{ref,old,new,result:"ok"|"blocked"|"error"}]}`;
`git.denied` and `gitea.denied` record refusals. Every non-GET Gitea call,
including refusals, records `gitea.<METHOD>` and `{status}`. Forwarded push
outcomes use upstream HTTP status, rather than parsing individual ref reports.
The dashboard imports these as `hub.*` with the environment owner's actor.

## Environment gateway

Two additional listeners let environments reach model APIs and their dashboard
API without access to the control services. They stream requests and responses,
strip hop-by-hop headers (including headers named by `Connection`), and replace
`X-Forwarded-For` with the immediate peer's IP. Upstreams check their own proxy
keys; these listeners add no authentication. Ambiguous encoded paths are refused.

| Variable | Default | Purpose |
| --- | --- | --- |
| `GATEWAY_PROXY_PORT` | `8317` | Model gateway; `0` disables |
| `GATEWAY_PROXY_UPSTREAM` | `http://proxy-control:8317` | Control-network model proxy |
| `GATEWAY_DASHBOARD_PORT` | `8080` | Environment API gateway; `0` disables |
| `GATEWAY_DASHBOARD_UPSTREAM` | `http://dashboard-control:8081` | Control-network environment API |
| `GATEWAY_WAIT_SECONDS` | `60` | How long gateway requests wait for an upstream that isn't accepting connections (a restart) before a 502; `0` fails at once |

The proxy listener forwards only paths starting `/v1/`, `/v1beta/`,
`/backend-api/codex/` or `/openai/v1/`, including `/v1/models` and
`/v1beta/models`. WebSocket upgrades pass through on those paths. All other
paths, including `/v0/management`, `/t3/v1/usage/feed` and `/management.html`,
get 403 `{error:"not available from environments"}`. The dashboard listener
forwards only `/api/env/...`, returning 404 for everything else. Both listeners
close on shutdown, including upgraded WebSocket connections.

Compose attaches the hub to each environment's network with aliases
`t3m-gateway`, `proxy`, `dashboard` and `mcp-hub`. Environment defaults are
`http://t3m-gateway:8317` (model proxy), `http://t3m-gateway:8080` (environment
API) and `http://t3m-gateway:8318` (hub and brokers). Older images' aliases reach
the same listeners. The dashboard and proxy control listeners stay on the
control network.

The broker tests use temporary local bare repos and a real `git http-backend`
with credential checks; they need the Git CLI. Other tests use fake local Gitea
and GitHub APIs, generated RSA keys, and streaming HTTP/WebSocket upstreams.
The Docker build stage includes Git for these tests; the runtime image only
needs Node. `scripts/handshake.sh` disables the two gateway ports to avoid
binding their shared development ports.
