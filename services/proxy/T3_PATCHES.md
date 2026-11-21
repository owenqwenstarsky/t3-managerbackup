# T3 Manager changes to CLIProxyAPI

`services/proxy` is a `git subtree` of
[router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).
Keep this list current. Everything here is designed to survive
`git subtree pull` with few or no conflicts.

## Changed upstream files

| File | Change |
| --- | --- |
| `cmd/server/main.go` | One line after `serverOptions := []api.ServerOption(nil)`: `serverOptions = append(serverOptions, t3extServerOptions()...)`. |
| `internal/api/server_middleware.go` | In `realtimeAuthMiddleware`, before `principal := authorization.IssuerPrincipal`: a block (marked `T3 Manager`) that asks `RealtimeIssuerGuard` about the issuing key and answers its status and message if it refuses. Requests with a realtime client secret skip the access manager, so usage-limit blocks need this. |

If an upstream update conflicts here, re-add those lines: the `serverOptions`
line wherever `serverOptions` is built before the service starts, and the
guard wherever a realtime client secret is accepted.

## New files (no upstream equivalent)

| Path | Purpose |
| --- | --- |
| `cmd/server/t3ext_hook.go` | Bridges `main` to `t3ext.ServerOptions()`. |
| `internal/api/t3_realtime_guard.go` | Declares `RealtimeIssuerGuard`, which `t3ext` sets in `init()`. |
| `sdk/auth/t3_codex_device.go` | Exposes the existing Codex device-code flow in two steps (`RequestCodexDeviceCode`, `CompleteCodexDeviceLogin`) plus `SaveLoginRecord`. It only calls unexported helpers from `codex_device.go`; if upstream renames them, fix the calls here. |
| `t3ext/` | Usage analytics store, subscription limits, usage-limit blocks and the `/t3/v1` API (see below). |
| `t3ext/docker-entrypoint.sh`, `Dockerfile.t3` | Container image used by `deploy/docker-compose.yml`. |

## t3ext

- **Usage capture.** `t3ext` registers a `sdk/cliproxy/usage` plugin in
  `init()`. Each upstream attempt becomes an event with these fields:
  - client key fingerprint (first 16 hex characters of its SHA-256; the key itself is never stored)
  - provider, account (auth id), model
  - tokens: uncached input, output (including reasoning), reasoning, cache read, cache write and total, normalized from upstream's `TokenBreakdown`
  - latency and time to first token
  - status and failure code
  - Records flagged `"generate": false` (a Responses warm-up) are dropped only
    when they used no tokens. Clients can set that flag on any request, and
    some executors strip it and generate anyway; usage limits rely on these
    events.
- **Storage.** A bbolt database at `$T3EXT_DATA_DIR/usage.db` holds:
  - raw events (default 45 days, `T3EXT_EVENT_RETENTION_DAYS`)
  - hourly rollups for common dimension combinations (default 800 days, `T3EXT_HOURLY_RETENTION_DAYS`), each with a latency histogram for p50/p95
- **Queries** mix rollups for whole hours with raw events for partial hours,
  so totals are exact at any window boundary.
- **Subscription limits** (`limits.go`, `limits_antigravity.go`). For each Claude, Codex and Google Antigravity OAuth
  credential, `t3ext` reads how much of the rolling windows (5-hour, weekly,
  and any extra windows the provider reports) is used:
  - **Live:** the provider's own usage endpoint, as its CLI calls it.
    - Claude: `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`, sent through upstream's Anthropic uTLS client with the Claude Code user agent from `helps.ResolveClaudeDeviceProfile` (the endpoint only reports banked resets to Claude Code, version 2.1.280 or newer).
    - Codex: `GET https://chatgpt.com/backend-api/wham/usage`, with the account's proxy settings.
    - Antigravity: `POST https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary` with `{"project": <project_id>}`, then the same path on `cloudcode-pa.googleapis.com` when the daily host has no buckets (consumer tiers are metered on daily, GCP-terms tiers on prod). This is a **private** Cloud Code endpoint, the one the Antigravity agent and T3 Code's Antigravity usage reader call. Buckets become windows: the plain Gemini family's 5-hour and weekly buckets are `5h`/`7d`, other families are prefixed (`argon_5h`, `carbon_7d`, `3p_7d` for the shared Claude & GPT quota), and buckets with other windows keep their bucket id. Buckets of one family and window are merged, keeping the most used. Antigravity sends no rate-limit headers, so only live checks feed it.
  - **Caching:** results are cached per credential for 5 minutes (1 minute after a failure), and concurrent requests share one fetch.
  - **Banked resets (Codex):** the usage response's `rate_limit_reset_credits` becomes `reset_credits: {"available": <int>, "credits": [{"id", "granted_at", "expires_at"}]}` (credits and timestamps optional; timestamps are parsed from RFC 3339 or unix numbers). Redeeming one calls the **private, undocumented** ChatGPT endpoint `POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume` with `{"redeem_request_id": "<uuid v4>"}` and the usage call's headers. If OpenAI changes or removes it, the reset route answers 502.
  - **Banked resets (Claude):** the usage response's `cedar_ember` block (**private, undocumented**, the one Claude Code's `/limit-reset` reads) becomes the same `reset_credits` shape: `available` is the sum of `resets_left` over grants whose `ends_at` hasn't passed, with one credit per reset carrying the grant's `starts_at`/`ends_at`. Grant ids are not kept. An ineligible block (`eligible: false`, e.g. `ineligible_reason: "surface"` or `"cli_version"`) leaves `reset_credits` out, since the count is unknown. Claude resets can't be redeemed through the proxy; the reset route stays Codex only.
  - **Headers:** between live checks, the rate-limit headers upstream already captures on every proxied response (`QuotaState.Signals`) are laid over the cached result when they are newer.
  - It relies on upstream's `Auth.Metadata["access_token"]`/`["account_id"]`/`["project_id"]`, `Auth.Quota.Signals` and `claudeauth.NewAnthropicHttpClient`; check those still exist after an upstream pull.
- **Usage-limit blocks** (`access.go`). T3 Manager limits each user's spend
  per 5-hour and weekly window, and blocks a user's client keys while they're
  over.
  - **How it hooks in.** `t3ext` registers an `sdk/access` provider
    (`t3m-usage-limits`) in `init()`. That runs before `main` registers the
    config key provider, so it's asked first.
  - **What it does.** It reads the client key from the same places the config
    provider does (Bearer, `X-Api-Key`, `X-Goog-Api-Key`, `?key=`,
    `?auth_token=`). A blocked fingerprint gets
    `NewDeniedError(message, 429)`; anything else gets `NotHandled`, so the
    normal key check still decides.
  - **Where it applies.** It covers every route group that uses the access
    manager, including each Codex WebSocket turn. Realtime client secrets
    skip the access manager, so the realtime middleware asks
    `RealtimeIssuerGuard` about the key that minted the secret.
  - **No api-keys configured.** Upstream lets every request through when no
    access provider is registered. While it's the only provider, this one
    allows requests that aren't blocked, so that doesn't change.
  - **Storage.** The list lives in memory and in the `blocks` bucket. A
    `PUT` updates both under one lock.
  - **Expiry.** Entries expire at their `until` by themselves.
  - **What to check after an upstream pull.** The provider relies on
    `sdkaccess.RegisterProvider`, the provider order in
    `RegisteredProviders`, and `Manager.Authenticate` stopping at a
    `denied` error.
- **Feed.** Events are keyed by request start, so a long request is stored
  after newer ones. The `feed` bucket maps an insertion sequence to each
  event's key. That lets the dashboard's meter read every event exactly once,
  in write order. Feed entries are pruned with their events. Cursors are
  `<store id>.<sequence>`; the random ID lives in the `meta` bucket. A
  cursor from another store (the database was recreated) or past the head
  reads from the start.
- **API.** All routes require `Authorization: Bearer $MANAGEMENT_PASSWORD`, except `health`.
  - `GET /t3/v1/health`
  - `GET /t3/v1/usage/summary?from&to&<dim>=<value>`: totals, previous-period comparison, and breakdowns by key, account, model and provider
  - `GET /t3/v1/usage/timeseries?from&to&step&tz&group=a,b&<dim>=<value>&limit`: zero-filled series, top-N plus "other"
  - `GET /t3/v1/usage/windows?dim=account|key|model|provider`: rolling 1h, 5h, 24h, 7d and 30d windows
  - `GET /t3/v1/usage/events?before&limit&failed&<dim>=<value>`: request log, newest first
  - `GET /t3/v1/usage/live`: the last 60 minutes per minute
  - `GET /t3/v1/usage/export.csv`
  - `GET /t3/v1/usage/feed?after=<cursor|now>&limit`: events in write order after a cursor, plus `next` (the cursor to send next time, `<store id>.<sequence>`) and `more`. `after=now` returns only the current head.
  - `GET|PUT /t3/v1/blocks`: the usage-limit block list. `PUT` takes `{"blocks": [{"key": "<fingerprint>", "message": "...", "until": <unix ms>|null}]}` and replaces the whole list. Expired or malformed entries are dropped.
  - `GET|PUT|DELETE /t3/v1/keys/:fingerprint`: labels keys with the T3 environment name. `PUT` accepts `{"api_key": "..."}` to fingerprint server-side.
  - `GET /t3/v1/limits?refresh=1&id=<auth id>`: subscription limits per account. `refresh=1` bypasses the cache, but at most once every 30 seconds per account.
  - `POST /t3/v1/limits/:id/reset-credit`: redeems one banked usage-limit reset on a Codex account (`:id` is the auth id or index), then refetches its limits past the 30-second throttle. 200 returns the fresh account entry (same shape as one `/limits` account; if the refetch fails it still answers 200, with `error` set). 404 unknown account, 400 not codex or no access token, 409 `{"error":"no banked resets available"}` when the known count is 0, 502 `{"error": ...}` when ChatGPT rejects the redeem. Requests for the same account are serialized so a double click cannot redeem twice.
  - `POST /t3/v1/oauth/codex-device`, `GET|DELETE /t3/v1/oauth/codex-device/:id`: ChatGPT sign-in by device code, no redirect pasting
  - Dimensions are `key`, `account`, `model` and `provider`. Steps are `minute`, `5m`, `15m`, `hour`, `6h`, `day` and `week`. `tz` is in minutes east of UTC and aligns day and week buckets; weeks start on Monday.
- **Off switch.** Set `T3EXT_ENABLED=false` to turn t3ext off entirely.

## Updating from upstream

```bash
git subtree pull --prefix services/proxy https://github.com/router-for-me/CLIProxyAPI.git main --squash
cd services/proxy && go build ./cmd/server && go test ./t3ext/ ./sdk/auth/ ./internal/api/
```
