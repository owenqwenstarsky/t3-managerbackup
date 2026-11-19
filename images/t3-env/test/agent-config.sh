#!/bin/bash
# Exercise the config writers offline with a temporary agent home.
set -euo pipefail

lib="$(cd "$(dirname "$0")/../lib" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
export HOME="$fixture/home"
export PROXY_URL=https://proxy.example PROXY_KEY=test-proxy-key
export T3M_HUB_CONFIG="$fixture/hub.json" T3M_SANDBOX_CONFIG="$fixture/sandbox.json"
export T3M_SANDBOX_SERVER="$fixture/paths with \"quotes\"/server.mjs"
unset T3M_DASHBOARD_URL T3CODE_HOME
mkdir -p "$HOME/.codex" "$HOME/.config/t3m"
mkdir -p "$(dirname "$T3M_SANDBOX_SERVER")"
touch "$T3M_SANDBOX_SERVER"
printf '%s\n' '{"enabled":true,"apiKey":"test-sandbox-key"}' >"$T3M_SANDBOX_CONFIG"
printf '%s\n' '{"numStartups":4}' >"$HOME/.claude.json"
printf '%s\n' '{"url":"https://hub.example","token":"test-hub-token","modules":["ptero"]}' >"$T3M_HUB_CONFIG"
printf '%s\n' '"model_provider" = "old-root-provider"' '[profiles.user]' 'model_provider = "user-provider"' \
  '[mcp_servers.user]' 'command = "user-server"' >"$HOME/.codex/config.toml"
printf '%s\n' 'old' >"$HOME/.config/t3m/env"
chmod 644 "$HOME/.config/t3m/env"

bash "$lib/configure-agents.sh" &
agents=$!
bash "$lib/configure-mcp.sh" &
mcp=$!
wait "$agents"
wait "$mcp"

config="$HOME/.codex/config.toml"
grep -Fxq '[mcp_servers.user]' "$config"
grep -Fxq '[mcp_servers.ptero]' "$config"
grep -Fxq '[mcp_servers.sandbox]' "$config"
grep -Fq 'paths with \"quotes\"/server.mjs"]' "$config"
grep -Fxq '[model_providers.t3proxy]' "$config"
grep -Fxq 'model_provider = "t3proxy"' "$config"
grep -Fxq 'model_provider = "user-provider"' "$config"
if grep -Fq 'old-root-provider' "$config"; then exit 1; fi
jq -e '.numStartups == 4 and .hasCompletedOnboarding == true and (.mcpServers.ptero.url == "https://hub.example/mcp/ptero")' \
  "$HOME/.claude.json" >/dev/null
jq -e '.mcpServers.ptero.headers.Authorization == "Bearer test-hub-token"' "$HOME/.claude.json" >/dev/null
jq -e '.env.ANTHROPIC_AUTH_TOKEN == "test-proxy-key"' "$HOME/.claude/settings.json" >/dev/null
for file in "$config" "$HOME/.claude.json" "$HOME/.config/t3m/env" "$HOME/.claude/settings.json"; do
  [ "$(stat -c %a "$file")" = 600 ]
done
echo "ok: concurrent agent config updates preserve settings and private modes"
