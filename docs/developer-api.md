# Developer API

Scripts, bots and CI can work with T3 Manager over HTTP:

- **Threads:** start threads, list and read them, send messages, and follow a
  thread live over Server-Sent Events.
- **Environments:** read their status and logs; start, stop, restart and
  update them.
- **Models:** call models through the account pool with OpenAI- and
  Anthropic-compatible endpoints (`/cpa/openai`, `/cpa/anthropic`), and the
  Gemini API (`/cpa/google`).
- **Administration (management keys):** create and delete environments, and
  manage users, usage limits and the model proxy.

Callers never touch an environment or need T3 pairing. The dashboard talks to
each environment's T3 Code, and to the model proxy, for them.

Base URL: `https://<dashboard>/api/v1`, for example
`https://t3-manager.your-tailnet.ts.net/api/v1`.

## Keys

There are two kinds of key. Both look like `t3mk_…` and are sent the same way.

| | User keys | Management keys |
| --- | --- | --- |
| Made by | Each user, on their **Account** page | Admins, in **Settings → Developer API** |
| Environments | Only ones their user owns *right now*: all of them, or a chosen list | All, including new ones, or a chosen list |
| Model usage | Charged to their user, under the usual 5-hour and weekly limits | Counted in **Usage** under the key's name; never charged or limited |
| Extra powers | None | Admin routes, as their scopes allow |

- **Scopes:** every key has a set of permissions (below). A request outside
  them gets **403** naming the missing scope.
- **Shown once:** the key appears only when it's created. Only its sha256 is
  stored.
- **What it opens:** a key works only for `/api/v1`, never for the dashboard
  itself.
- **Owners:** giving an environment to someone else cuts off the old owner's
  keys there at once. Disabling or deleting a user stops all their keys.
- **Sending it:** pass it as a bearer token:

```bash
export T3M=https://t3-manager.your-tailnet.ts.net/api/v1
export T3M_KEY=t3mk_...
curl -H "Authorization: Bearer $T3M_KEY" $T3M/me
```

A key that can run agents (`threads:write`) starts them with full access in its
environments, just like someone using T3 Code there. Treat every key like a
password.

- **Plain HTTP:** the dashboard's published port (8080 by default) is plain
  HTTP. Use the tailnet HTTPS address, or set `DASHBOARD_BIND=127.0.0.1`.
- **Revoking:** a revoked key fails right away. Its open event streams close
  within 15 seconds, as do streams a key edit no longer allows. Model requests
  it already started are still charged to its user.

### Scopes

A write scope includes the matching read scope.

| Scope | Allows | Kinds |
| --- | --- | --- |
| `envs:read` | List and read the environments the key covers, and their logs | both |
| `envs:control` | Start, stop, restart and update them | both |
| `threads:read` | Projects, threads, their timelines and event streams | both |
| `threads:write` | Start threads and send messages | both |
| `models` | `/cpa/openai`, `/cpa/anthropic` and `/cpa/google` | both |
| `boards:read` · `boards:write` | Boards and cards · create cards, change them and comment | both |
| `codemaps:read` | Tracked repositories and their code maps | both |
| `usage:read` | Your own 5-hour and weekly windows (`GET /usage`) | user |
| `envs:admin` | Create environments (keys covering every environment only), delete them, change owners and features | management |
| `users:read` · `users:write` | List users · create, update, disable and delete them, reset passwords | management |
| `limits:read` · `limits:write` | Everyone's windows and the limit policy · reset windows, change the policy | management |
| `proxy:read` · `proxy:write` | Pool accounts, subscription limits, routing and usage statistics · disable, refresh, verify and remove accounts, reset cooldowns, redeem resets, change routing | management |

**Presets** in the dashboard pick common sets:

- **User keys:** *Full access* (everything), *Agents* (`envs:read`,
  `threads:*`), *Models only* (`models`, `usage:read`), *Read only*
  (`envs:read`, `threads:read`, `usage:read`, `boards:read`, `codemaps:read`).
  Keys made before boards and code maps were in the API keep their scopes;
  edit them to add these.
- **Management keys:** *Full admin* (everything), *Operations* (`envs:*`,
  `threads:*`), *Monitoring* (every `:read` scope), *Models only* (`models`),
  *Threads* (`envs:read`, `threads:*`).

Keys created before scopes existed are management keys with the *Threads*
preset, which is what they could do then. They keep their environments.

## Errors

Errors are JSON, `{"error": "…"}`, with these status codes:

| Status | Meaning |
| --- | --- |
| 400 | Invalid input (the message says which field) |
| 401 | Missing or unknown key, or its user is disabled |
| 403 | The key doesn't have the scope for this (the message names it) |
| 404 | No such environment (or the key doesn't cover it), thread, project, user or model route |
| 409 | The environment isn't running, or a conflicting change |
| 413 | The body is too large (32 MB for model requests) |
| 422 | T3 Code refused the request (e.g. a runtime mode above the environment's limit) |
| 429 | Too many open event streams (10 per key, 100 in total) |
| 502 | T3 Code in the environment, or the model proxy, couldn't be reached or failed |
| 503 | The dashboard can't reach Docker, or the model proxy isn't set up |

Model endpoints pass the model proxy's own answers through unchanged, errors
included, so SDKs read them as usual. A user over their usage limit gets the
proxy's **429** with the reset time in the message.

## Endpoints

### `GET /me`

Any key. Returns what the key is:

```json
{ "id": "…", "name": "laptop", "kind": "user", "envs": "*", "scopes": ["models", "usage:read"],
  "user": { "id": "…", "username": "alice", "displayName": "Alice" } }
```

### `GET /envs`

`envs:read`. Lists the environments the key covers:

```json
{ "envs": [{ "name": "alice", "phase": "ready", "running": true, "url": "https://t3-alice.your-tailnet.ts.net/" }] }
```

### `GET /envs/:env`

`envs:read`. One environment in full: state, image, tailnet, owner and
features, as the dashboard shows it.

### `GET /envs/:env/logs?tail=300`

`envs:read`. The container's recent log lines as text (`tail` 1–5000).

### `POST /envs/:env/start` · `stop` · `restart` · `update`

`envs:control`. `start`, `stop` and `restart` return `{"ok": true}`. `update`
recreates the environment on the current image and returns it.

### `GET /envs/:env/projects`

`threads:read`. Lists the T3 Code projects in an environment. You need a project's `id` to
start a thread in it.

```json
{ "projects": [{ "id": "1a72…", "title": "bloxblast", "workspaceRoot": "/home/dev/bloxblast" }] }
```

### `GET /envs/:env/threads`

`threads:read`. Lists threads, newest first, without subagent threads.

| Query | |
| --- | --- |
| `projectId` | Only this project's threads (default: all projects) |
| `status` | Comma-separated: `idle`, `preparing`, `queued`, `starting`, `running`, `waiting`, `completed`, `interrupted`, `failed`, `cancelled`, `rolled_back` |
| `limit` | 1–100 (default 50) |
| `cursor` | The `nextCursor` of the previous page |

```json
{ "threads": [ <thread> ], "nextCursor": 50 }
```

A **thread** looks like this:

```json
{
  "id": "f2fa31f7-…", "projectId": "81e3…", "title": "Fix the build", "status": "running",
  "url": "https://app.t3.codes/threads/<environment id>/<thread id>",
  "provider": "claudeAgent", "model": "claude-opus-5-5",
  "runtimeMode": "full-access", "interactionMode": "default",
  "branch": "t3/fix-build", "worktreePath": "/home/dev/.t3/worktrees/…",
  "latestRunId": "run:…", "activeRunId": "run:…",
  "pendingRequestCount": 0, "itemCount": 14,
  "settled": false, "archived": false,
  "createdAt": "2026-11-16T15:42:36.805Z", "updatedAt": "2026-11-16T15:43:49.583Z"
}
```

`url` opens the thread in T3 Code for anyone paired with that environment.

### `POST /envs/:env/threads`

`threads:write`. Starts a thread and its first run. Returns **201**:

```bash
curl -X POST -H "Authorization: Bearer $T3M_KEY" -H 'content-type: application/json' \
  $T3M/envs/alice/threads \
  -d '{"projectId":"1a72…","message":"Run the tests and fix what fails","worktree":{"baseRef":"origin/master","startFromOrigin":true}}'
```

```json
{ "threadId": "…", "projectId": "1a72…", "runId": "run:…", "url": "https://app.t3.codes/threads/…" }
```

| Field | |
| --- | --- |
| `projectId` *or* `scratch: true` | Where it runs: a project, or a new empty scratch folder |
| `message` | The task (up to 120,000 characters) |
| `title` | Defaults to the message's first line |
| `model` | `{ "provider": "claudeAgent", "model": "claude-opus-5-5" }`. Defaults to the project's default |
| `runtimeMode` | `approval-required`, `auto-accept-edits`, `auto` or `full-access` |
| `interactionMode` | `default` or `plan` |
| `worktree` | `{ "baseRef": "origin/master", "branch"?: "…", "startFromOrigin"?: true }` to work in a new git worktree instead of the project folder |
| `clientRequestId` | Retry with the same value after a timeout, and T3 won't start a second thread |

### `GET /envs/:env/threads/:id`

`threads:read`. Returns one page of the thread's timeline:

```json
{ "thread": <thread>, "runs": [ <run> ], "items": [ <item> ], "nextPosition": 49, "hasMore": true }
```

| Query | |
| --- | --- |
| `view` | `messages` (default): user and assistant messages and plans. `activity`: every item, including commands, tool calls and reasoning |
| `after` | Only items after this position. Page with `after=<nextPosition>` |
| `limit` | 1–100 (default 50) |
| `fullText` | `1` reads the whole text of long items (otherwise they're cut, with `textTruncated: true`) |

An **item** looks like this:

```json
{ "position": 3, "id": "turn-item:…", "runId": "run:…", "type": "assistant_message",
  "status": "completed", "title": null, "text": "Done. All 182 tests pass.",
  "textTruncated": false, "updatedAt": "…" }
```

- **Types** include `user_message`, `assistant_message`, `reasoning`,
  `command_execution` and `error`.
- **Positions** start at 0 and never change.

A **run** looks like this:
`{ "id", "ordinal", "status", "provider", "model", "requestedAt", "startedAt", "completedAt" }`.

### `POST /envs/:env/threads/:id/messages`

`threads:write`. Sends a message. Returns **202** with `{ "runId": "run:…", "delivery": "queued" }`.

| Field | |
| --- | --- |
| `message` | The message |
| `mode` | `queue` (default): its own turn after the current one; nothing is interrupted. `auto`: starts an idle thread, steers a running turn. `steer`: added to the running turn. `restart`: interrupts and restarts |
| `clientRequestId` | Makes retries safe |

### `GET /envs/:env/threads/:id/events`

`threads:read`. A Server-Sent Events stream of the thread.

| Event | `data` | `id` |
| --- | --- | --- |
| `thread` | The thread: sent first, then whenever its status, active run, title, pending requests or settled state change | |
| `item.added` | A new item | its position |
| `item.updated` | `{position, id, status, title, textTruncated, updatedAt}` plus `delta` (text appended since the last event) or `text` (the whole new text) | its position |
| `run.started` | `{runId, status}` | |
| `run.completed` | `{runId, status}`: `completed`, `failed`, `cancelled`, `interrupted` | |
| `input.required` | `{threadId, pendingRequestCount}`: the agent is waiting for an answer or approval. Answer it in T3 Code (the API can't answer yet) | |
| `error` | `{error}`: sent before the server closes the stream, e.g. when the thread is deleted | |

A `: ping` comment arrives every 15 seconds.

**Where the stream starts:**

- **Default:** new items only.
- **`?replay=all`:** from the first item.
- **`?after=<position>`:** after that position.
- **Resuming:** `EventSource` reconnects with `Last-Event-ID` and picks up
  where it left off. With curl, pass the last `id:` you saw as
  `Last-Event-ID`.

```bash
curl -N -H "Authorization: Bearer $T3M_KEY" "$T3M/envs/alice/threads/$THREAD/events?replay=all"
```

```text
event: thread
data: {"id":"…","status":"running",…}

event: item.added
data: {"position":0,"type":"user_message","text":"Run the tests…",…}
id: 0

event: item.updated
data: {"position":5,"status":"running","delta":" All 182 tests",…}
id: 5

event: run.completed
data: {"runId":"run:…","status":"completed"}
```

Browsers' `EventSource` can't send headers. Use a fetch-based SSE client, or
proxy the stream through your own backend.

**Timing:**

- **Latency:** updates arrive item by item, about once a second while the agent
  works (the dashboard polls T3 every 0.75 s then, and every 4 s while the
  thread is idle).
- **Streaming granularity:** text isn't streamed token by token. A growing
  message arrives as a few `item.updated` deltas.
- **Shared polling:** clients following the same thread share one poller.

## Models (CLIProxyAPI)

`models` scope. The dashboard forwards these to the model proxy, which spreads
requests over the pool's Claude, ChatGPT and Antigravity accounts:

| Base URL | Compatible with | Routes |
| --- | --- | --- |
| `$T3M/cpa/openai` | OpenAI SDKs and tools | `GET models`, `GET models/:id`, `POST chat/completions`, `completions`, `responses`, `responses/compact`, `images/generations`, `images/edits`, `audio/speech` |
| `$T3M/cpa/anthropic` | Anthropic SDKs, Claude Code | `GET v1/models`, `GET v1/models/:id`, `POST v1/messages`, `v1/messages/count_tokens` |
| `$T3M/cpa/google` | Gemini API SDKs, Gemini CLI | `GET v1beta/models`, `GET v1beta/models/:id`, `POST v1beta/models/:id:generateContent`, `:streamGenerateContent`, `:countTokens`, `:embedContent`, `:batchEmbedContents` |

- **The version prefix is optional** (`v1/`, or `v1beta/` for Gemini), so
  tools that add it, and tools that don't, both work.
- **Authentication:** `Authorization: Bearer t3mk_…`. On these routes,
  `x-api-key: t3mk_…` (the Anthropic SDK and Claude Code), `x-goog-api-key:
  t3mk_…` and `?key=t3mk_…` (Gemini clients) also work. None of them is
  passed on to the proxy.
- **Streaming:** request and response bodies stream both ways, so
  `"stream": true` arrives token by token.
- **Usage:** every API key has its own client key in the proxy. A user key's
  requests are priced and charged to its user like their agents' requests, and
  blocked with a 429 while they're over a limit. A management key's requests
  appear in **Usage** under "Management key · <name>" and are never limited.
- **Not available:** WebSocket and realtime routes, and anything outside the
  table (404).
- **Bodies:** up to 32 MB.

```bash
curl -H "Authorization: Bearer $T3M_KEY" -H 'content-type: application/json' \
  $T3M/cpa/openai/chat/completions \
  -d '{"model":"gpt-5.5","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

```python
from openai import OpenAI
client = OpenAI(base_url=f"{T3M}/cpa/openai", api_key=T3M_KEY)
print(client.responses.create(model="gpt-5.5", input="Hello").output_text)

import anthropic
claude = anthropic.Anthropic(base_url=f"{T3M}/cpa/anthropic", api_key=T3M_KEY)
print(claude.messages.create(model="claude-opus-5-5", max_tokens=200, messages=[{"role": "user", "content": "Hello"}]).content[0].text)
```

Claude Code:

```bash
export ANTHROPIC_BASE_URL=$T3M/cpa/anthropic
export ANTHROPIC_AUTH_TOKEN=$T3M_KEY
claude
```

### `GET /usage`

`usage:read`, user keys. Your own windows, like the dashboard's **My usage**
page: percentages and reset times (dollar amounts only for admins).

```json
{ "userId": "…", "unlimited": false, "limited": false,
  "fiveHour": { "kind": "5h", "percent": 12.5, "resetsAt": 1763571234000, "limited": false, … },
  "weekly": { "kind": "week", "percent": 3.1, "resetsAt": 1764000000000, "limited": false, … },
  "envs": [{ "env": "alice", "share": 0.8 }, { "env": "api:laptop", "share": 0.2 }] }
```

Spend through a user key shows up as `api:<key name>` next to your
environments.

## Boards

`boards:read` / `boards:write`, both kinds of key. The same store and rules
as the Boards page: automation, activity and card watches all apply. Changes
are recorded as the key's user (a management key: the admin who made it).

- `GET /boards`: every board, with counts.
- `GET /boards/:key`: one board with its statuses, fields and cards.
- `GET /boards/items/:ref`: one card (`T3M-12`) with links, plan and activity.
- `POST /boards/:key/items` `{ title, body?, status?, priority?, labels?, repo? }`:
  a new card. `status` is a status name or a category (`todo`,
  `in_progress`, `review`, `done`); the board's first status otherwise.
- `PATCH /boards/items/:ref` `{ title?, body?, status?, priority?, labels?, repo?, contentVersion? }`:
  changes a card. Without `contentVersion`, a title, body or repository change
  applies on top of the card as it is now; with it, a card changed since
  answers 409 with the current card.
- `POST /boards/items/:ref/comments` `{ body }`: a comment.

```bash
curl -s -X POST "$T3M/boards/T3M/items" -H "Authorization: Bearer $T3M_KEY" \
  -H 'content-type: application/json' -d '{"title":"Nightly build failed","body":"See CI run 412","labels":["ci"]}'
```

## Code maps

`codemaps:read`, both kinds of key.

- `GET /codemaps`: the tracked repositories, with their branch head, mapped
  commit and status.
- `GET /codemaps/:id?part=<name>`: a map's text (or one of its parts), with
  `commit`, `revision` and the list of `parts`.

## Administration (management keys)

Only management keys can hold these scopes. They're the dashboard's own admin
functions, so the same rules apply (e.g. the last admin can't be deleted or
demoted). The audit log records the admin who created the key as the actor.

### Environments: `envs:admin`

| Request | Body | |
| --- | --- | --- |
| `POST /envs` | `{ "name": "bob", "ownerId"?: "<user id>", "features"?: { "ptero": true } }` | Creates an environment (**201**). Needs a key that covers every environment |
| `DELETE /envs/:env?purge=1` | | Deletes it; `purge=1` also deletes its volumes |
| `PUT /envs/:env/owner` | `{ "userId": "<user id>" \| null }` | Gives it to a user (`null`: nobody) |
| `PUT /envs/:env/features` | `{ "ptero": true }` | Turns the Pterodactyl tools on or off |

### Users: `users:read`, `users:write`

| Request | Body | |
| --- | --- | --- |
| `GET /users` | | `{ "users": [<user>] }` |
| `GET /users/:id` | | One user |
| `POST /users` | `{ "username", "displayName", "role": "user" \| "admin" }` | **201** with `{ "user", "temporaryPassword" }`; they choose their own at first sign-in |
| `PATCH /users/:id` | `{ "displayName"?, "role"?, "disabled"?, "limits"?: { "unlimited", "fiveHourMicros", "weeklyMicros" } }` | Changes a user; disabling signs them out and stops their keys |
| `POST /users/:id/password` | | A new temporary password, `{ "user", "temporaryPassword" }` |
| `DELETE /users/:id` | | Deletes a user who owns no environments |

### Usage limits: `limits:read`, `limits:write`

| Request | Body | |
| --- | --- | --- |
| `GET /limits` | | The global policy: `{ "enabled", "fiveHourMicros", "weeklyMicros", "updatedAt" }` |
| `PUT /limits` | `{ "enabled", "fiveHourMicros", "weeklyMicros" }` | Changes it (micro-dollars; `null`: no limit) |
| `GET /users/usage` | | `{ "users": [<usage>], "policy" }` with dollar amounts |
| `GET /users/:id/usage` | | One user's windows |
| `POST /users/:id/reset` | `{ "windows": ["5h", "week"] }` | Closes those windows; the next request opens fresh ones |

### Model proxy: `proxy:read`, `proxy:write`

Accounts are addressed by their credential name, as in `GET /accounts`.

| Request | Body | |
| --- | --- | --- |
| `GET /accounts` | | `{ "accounts": [<account>] }`: status, cooldowns and recent requests |
| `GET /accounts/limits?id=` | | Subscription limits (5-hour, weekly) per account |
| `POST /accounts/limits/refresh` | `{ "id"? }` | Fetches them now |
| `POST /accounts/:name/disabled` | `{ "disabled": true }` | Takes an account out of rotation, or puts it back |
| `POST /accounts/:name/refresh` · `verify` | | Refreshes its token · checks it works |
| `POST /accounts/:name/cooldown/reset` | | Clears its cooldown and quota blocks |
| `POST /accounts/cooldowns/reset` | | Clears every account's |
| `POST /accounts/:name/reset-credit` | | Redeems one banked ChatGPT usage-limit reset |
| `DELETE /accounts/:name` | | Removes the account |
| `GET /routing` · `PUT /routing` | `{ "strategy": "round-robin" \| "fill-first" \| "weighted-round-robin" }` | How requests are spread |
| `GET /usage/summary` · `timeseries` · `windows` · `events` | | Usage statistics, with the same query parameters as the dashboard's Usage page (`from`, `to`, `step`, `group`, `key`, `account`, `model`, `provider`, …) |

## Example: start a task and wait for the answer

```bash
T=$(curl -s -X POST -H "Authorization: Bearer $T3M_KEY" -H 'content-type: application/json' \
  $T3M/envs/alice/threads -d "{\"projectId\":\"$PROJECT\",\"message\":\"Summarize open TODOs\"}" | jq -r .threadId)
curl -sN -H "Authorization: Bearer $T3M_KEY" "$T3M/envs/alice/threads/$T/events?replay=all" |
  while IFS= read -r line; do
    case "$line" in "event: run.completed") break ;; esac
  done
curl -s -H "Authorization: Bearer $T3M_KEY" "$T3M/envs/alice/threads/$T?fullText=1" | jq -r '.items | map(select(.type=="assistant_message")) | last | .text'
```

## How it works

See [architecture.md](architecture.md#developer-api-appsdashboardserverdevapits).
