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

# A broken ~/.claude.json is kept and reported, and Codex still gets the servers.
printf '%s\n' '{"broken":' >"$HOME/.claude.json"
printf '%s\n' 'model = "user-model"' >"$config"
if bash "$lib/configure-mcp.sh" >/dev/null 2>&1; then exit 1; fi
grep -Fxq '{"broken":' "$HOME/.claude.json"
grep -Fxq '[mcp_servers.sandbox]' "$config"
grep -Fxq 'model = "user-model"' "$config"
echo "ok: an invalid ~/.claude.json doesn't stop the Codex registration"

# agent-guidance.sh: concurrent runs and guides without a trailing newline keep
# exactly one managed block and the user's own text.
export T3M_TOOLS_FILE="$fixture/TOOLS.md" T3M_INSTRUCTIONS_FILE="$fixture/instructions.md"
export T3M_SANDBOX_GUIDE="$fixture/SANDBOX.md" T3M_PTERO_GUIDE="$fixture/PTERO.md" T3M_CODEMAP_GUIDE="$fixture/CODEMAP.md"
export T3M_SKILLS_DIR="$fixture/skills" T3M_GLOBAL_SKILLS="$fixture/global-skills"
printf 'tools list' >"$T3M_TOOLS_FILE"
printf 'be nice' >"$T3M_INSTRUCTIONS_FILE"
printf 'sandbox guide' >"$T3M_SANDBOX_GUIDE"
printf 'ptero guide' >"$T3M_PTERO_GUIDE"
printf 'codemap guide' >"$T3M_CODEMAP_GUIDE"
mkdir -p "$HOME/.claude"
printf '%s\n' 'my own notes' >"$HOME/.claude/CLAUDE.md"
pids=()
for _ in 1 2 3 4; do
  bash "$lib/agent-guidance.sh" >/dev/null &
  pids+=("$!")
done
for p in "${pids[@]}"; do wait "$p"; done
bash "$lib/agent-guidance.sh" >/dev/null
for f in "$HOME/.claude/CLAUDE.md" "$HOME/.codex/AGENTS.md"; do
  [ "$(grep -c '^<!-- >>> t3-manager tools' "$f")" = 1 ]
  [ "$(grep -c '^<!-- <<< t3-manager tools -->$' "$f")" = 1 ]
  [ "$(grep -c '^<!-- <<< t3-manager sandbox -->$' "$f")" = 1 ]
  [ "$(grep -c '^<!-- <<< t3-manager instructions -->$' "$f")" = 1 ]
  grep -Fxq 'sandbox guide' "$f"
done
[ "$(grep -c '^my own notes$' "$HOME/.claude/CLAUDE.md")" = 1 ]
[ ! -e "$HOME/.claude/CLAUDE.md.tmp" ]
echo "ok: agent-guidance keeps one managed block and the user's text"
