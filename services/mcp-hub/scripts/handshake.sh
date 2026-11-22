#!/bin/bash
# Starts the built hub (dist/server.mjs) with no state and checks it over HTTP:
# auth is required, the dashboard can push state, and an environment with the
# ptero module gets every ptero_ tool, and one with codemap gets its read tools
# (writer tools only during a mapping run). Used by CI; run from services/mcp-hub.
set -euo pipefail

agent=18318
admin=18319
data="$(mktemp -d)"
log="$data/hub.log"
DATA_DIR="$data" MCP_HUB_MANAGEMENT_PASSWORD=ci-secret AGENT_PORT=$agent ADMIN_PORT=$admin HOST=127.0.0.1 GATEWAY_PROXY_PORT=0 GATEWAY_DASHBOARD_PORT=0 node dist/server.mjs 2>"$log" &
pid=$!
trap 'kill $pid 2>/dev/null || true; rm -rf "$data"' EXIT
for _ in $(seq 50); do curl -fsS "http://127.0.0.1:$agent/healthz" >/dev/null 2>&1 && break; sleep 0.2; done

fail() { echo "FAIL: $*"; cat "$log"; exit 1; }
rpc='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
code() { curl -sS -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$agent/mcp/ptero" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$rpc"; }

for port in "$agent" "$admin"; do
  [ "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/readyz")" = 503 ] || fail "ready before first state"
done

[ "$(code)" = 401 ] || fail "no token should get 401"
[ "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$admin/admin/health")" = 401 ] || fail "admin without the secret should get 401"

hash="$(printf '%s' ci-token | sha256sum | cut -d' ' -f1)"
state=$(jq -nc --arg h "$hash" --arg u "http://127.0.0.1:$agent" '{publicUrl: $u, modules: {ptero: {panelUrl: "https://panel.invalid", apiKey: "ptlc_ci", servers: [{id: "1a2b3c4d", name: "CI", mode: "full"}]}, codemap: {repos: [{id: "ci-repo", title: "CI repo", remotes: ["git.example.com/ci/repo"]}]}}, envs: [{name: "ci", tokenHash: $h, modules: ["ptero", "codemap"]}, {name: "off", tokenHash: ("0" * 64), modules: []}]}')
curl -fsS -X PUT "http://127.0.0.1:$admin/admin/state" -H 'Authorization: Bearer ci-secret' -H 'Content-Type: application/json' -d "$state" >/dev/null || fail "state push"

for port in "$agent" "$admin"; do
  curl -fsS "http://127.0.0.1:$port/readyz" >/dev/null || fail "not ready after state push"
done

out=$(curl -sS -X POST "http://127.0.0.1:$agent/mcp/ptero" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H 'Authorization: Bearer ci-token' -d "$rpc")
for t in ptero_list_servers ptero_server_status ptero_diagnose ptero_console_logs ptero_wait_for ptero_list_files ptero_read_file ptero_download_file \
  ptero_list_databases ptero_get_startup ptero_activity ptero_send_command ptero_power ptero_edit_file ptero_write_file ptero_upload_file ptero_pull_url \
  ptero_mkdir ptero_rename ptero_copy ptero_compress ptero_decompress ptero_delete ptero_create_database ptero_delete_database ptero_set_startup_variable; do
  grep -q "\"$t\"" <<<"$out" || fail "missing tool $t"
done
grep -q 'ptlc_ci' <<<"$out" && fail "the tool list leaks the key"

cm() { curl -sS -X POST "http://127.0.0.1:$agent/mcp/codemap" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H 'Authorization: Bearer ci-token' -d "$1"; }
out=$(cm "$rpc")
for t in codemap_get codemap_list; do grep -q "\"$t\"" <<<"$out" || fail "missing tool $t"; done
grep -q '"codemap_edit"' <<<"$out" && fail "writer tools should only be listed during a run"
curl -fsS -X POST "http://127.0.0.1:$admin/admin/modules/codemap/start-run" -H 'Authorization: Bearer ci-secret' -H 'Content-Type: application/json' \
  -d '{"repo":"ci-repo","env":"ci","targetSha":"0123456789abcdef0123456789abcdef01234567"}' >/dev/null || fail "codemap start-run"
grep -q '"codemap_edit"' <<<"$(cm "$rpc")" || fail "writer tools should be listed during a run"
[ "$(stat -c %a "$data/codemap/ci-repo/run.json")" = 600 ] || fail "codemap files should be 0600"
[ "$(stat -c %a "$data/state.json")" = 600 ] || fail "state.json should be 0600"
echo "mcp-hub handshake ok"
