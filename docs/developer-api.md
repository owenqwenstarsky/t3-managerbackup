# Developer API

Scripts, bots and CI can work with threads in any environment through the
dashboard:

- start threads
- list and read them
- send messages
- follow a thread live over Server-Sent Events

Callers never touch an environment or need T3 pairing. The dashboard talks to
each environment's T3 Code for them.

Base URL: `https://<dashboard>/api/v1`, for example
`https://t3-manager.your-tailnet.ts.net/api/v1`.

## Keys

Create keys in **Settings → Developer API**.

- **Scope:** a key is limited to the environments you pick, or covers all of
  them, including ones created later.
- **Shown once:** the key appears only when it's created. Only its sha256 is
  stored.
- **What it opens:** a key works only for `/api/v1`, never for the dashboard
  itself.
- **Sending it:** pass it as a bearer token:

```bash
export T3M=https://t3-manager.your-tailnet.ts.net/api/v1
export T3M_KEY=t3mk_...
curl -H "Authorization: Bearer $T3M_KEY" $T3M/envs
```

A key can start agents with full access in its environments, just like someone
using T3 Code there. Treat it like a password.

- **Plain HTTP:** the dashboard's published port (8080 by default) is plain
  HTTP. Use the tailnet HTTPS address, or set `DASHBOARD_BIND=127.0.0.1`.
- **Revoking:** a revoked key fails right away. Its open event streams close
  within 15 seconds.

## Errors

Errors are JSON, `{"error": "…"}`, with these status codes:

| Status | Meaning |
| --- | --- |
| 400 | Invalid input (the message says which field) |
| 401 | Missing or unknown key |
| 404 | No such environment (or the key doesn't cover it), thread or project |
| 409 | The environment isn't running |
| 422 | T3 Code refused the request (e.g. a runtime mode above the environment's limit) |
| 429 | Too many open event streams (10 per key, 100 in total) |
| 502 | T3 Code in the environment couldn't be reached or failed |
| 503 | The dashboard can't reach Docker |

## Endpoints

### `GET /me`

Returns the key's name and environments.

### `GET /envs`

Lists the environments the key covers:

```json
{ "envs": [{ "name": "alice", "phase": "ready", "running": true, "url": "https://t3-alice.your-tailnet.ts.net/" }] }
```

### `GET /envs/:env/projects`

Lists the T3 Code projects in an environment. You need a project's `id` to
start a thread in it.

```json
{ "projects": [{ "id": "1a72…", "title": "bloxblast", "workspaceRoot": "/home/dev/bloxblast" }] }
```

### `GET /envs/:env/threads`

Lists threads, newest first, without subagent threads.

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

Starts a thread and its first run. Returns **201**:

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

Returns one page of the thread's timeline:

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

Sends a message. Returns **202** with `{ "runId": "run:…", "delivery": "queued" }`.

| Field | |
| --- | --- |
| `message` | The message |
| `mode` | `queue` (default): its own turn after the current one; nothing is interrupted. `auto`: starts an idle thread, steers a running turn. `steer`: added to the running turn. `restart`: interrupts and restarts |
| `clientRequestId` | Makes retries safe |

### `GET /envs/:env/threads/:id/events`

A Server-Sent Events stream of the thread.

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
