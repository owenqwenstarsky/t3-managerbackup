#!/bin/bash
# Exercise the config writers offline with a temporary agent home.
set -euo pipefail

lib="$(cd "$(dirname "$0")/../lib" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
export HOME="$fixture/home"
export PROXY_URL=https://proxy.example PROXY_KEY=test-proxy-key
export T3M_HUB_CONFIG="$fixture/hub.json"
export T3M_SANDBOX_SERVER="$fixture/paths with \"quotes\"/server.mjs"
unset T3M_DASHBOARD_URL T3CODE_HOME
mkdir -p "$HOME/.codex" "$HOME/.gemini" "$HOME/.config/t3m"
printf '%s\n' '{"ui":{"theme":"Dracula"},"privacy":{"usageStatisticsEnabled":true},"mcpServers":{"mine":{"command":"my-server"},"ptero":{"command":"stale"}}}' \
  >"$HOME/.gemini/settings.json"
mkdir -p "$(dirname "$T3M_SANDBOX_SERVER")"
touch "$T3M_SANDBOX_SERVER"
printf '%s\n' '{"numStartups":4}' >"$HOME/.claude.json"
printf '%s\n' '{"url":"https://hub.example","token":"test-hub-token","modules":["ptero","sandbox"]}' >"$T3M_HUB_CONFIG"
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
# Gemini CLI: the proxy's Gemini API, a pool model, the user's own keys kept,
# and the managed MCP servers replaced.
gsettings="$HOME/.gemini/settings.json"
jq -e '.security.auth.selectedType == "gemini-api-key" and .security.folderTrust.enabled == false
  and .general.disableAutoUpdate == true and .model.name == "gemini-3.8-flash-high"
  and .ui.theme == "Dracula" and .privacy.usageStatisticsEnabled == true' "$gsettings" >/dev/null
# The proxy can't be reached here: Gemini CLI lists the pinned model, none of
# its own.
visible='[.modelConfigs.modelDefinitions | to_entries[] | select(.value.isVisible) | {id: .key, name: .value.displayName}] | sort_by(.id)'
jq -e ".experimental.dynamicModelConfiguration == true and ($visible) == [{id: \"gemini-3.8-flash-high\", name: \"gemini-3.8-flash-high\"}]
  and .modelConfigs.modelDefinitions[\"gemini-2.5-pro\"].isVisible == false" "$gsettings" >/dev/null
jq -e '.mcpServers.mine.command == "my-server" and .mcpServers.ptero.httpUrl == "https://hub.example/mcp/ptero"
  and .mcpServers.ptero.headers.Authorization == "Bearer test-hub-token" and (.mcpServers.ptero | has("command") | not)
  and (.mcpServers.sandbox.args[0] | endswith("quotes\"/server.mjs")) and .mcpServers.sandbox.timeout == 3660000' "$gsettings" >/dev/null
# shellcheck disable=SC1091 # written above
(. "$HOME/.config/t3m/env" && [ "$GEMINI_API_KEY" = test-proxy-key ] && [ "$GOOGLE_GEMINI_BASE_URL" = https://proxy.example ] &&
  [ "$T3PROXY_API_KEY" = test-proxy-key ])
for file in "$config" "$HOME/.claude.json" "$HOME/.config/t3m/env" "$HOME/.claude/settings.json" "$gsettings"; do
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

# A broken Gemini settings.json is kept and reported, the others are configured.
printf '%s\n' '{}' >"$HOME/.claude.json"
printf '%s\n' '{"gemini":' >"$gsettings"
if bash "$lib/configure-mcp.sh" >/dev/null 2>&1; then exit 1; fi
bash "$lib/configure-agents.sh" >/dev/null 2>&1
grep -Fxq '{"gemini":' "$gsettings"
jq -e '.mcpServers.sandbox' "$HOME/.claude.json" >/dev/null
printf '%s\n' '{"model":{"name":"my-model"}}' >"$gsettings"
bash "$lib/configure-agents.sh" >/dev/null
jq -e '.model.name == "my-model"' "$gsettings" >/dev/null
echo "ok: Gemini CLI keeps a broken settings file and the user's own model"

# Gemini CLI lists the Gemini chat models the proxy says the pool serves, each
# sent as itself, with its own built-ins hidden. Without the proxy the last
# list stays. curl reads the proxy's model list from a file here.
mkdir -p "$fixture/proxy/v1beta"
printf '%s\n' '{"models":[
  {"name":"models/gemini-4-argon-high","displayName":"Gemini 4 Argon"},
  {"name":"models/gemini-3.8-flash-high","displayName":"Gemini 3.8 Flash"},
  {"name":"models/gemini-3.5-flash-lite"},
  {"name":"models/gemini-3-flash","displayName":"Gemini 3 Flash"},
  {"name":"models/gemini-3.1-flash-image","displayName":"Gemini 3.1 Flash Image"},
  {"name":"models/claude-opus-5-5-high","displayName":"Claude Opus 5.5 (High)"},
  {"name":"models/gemini-4-argon-high","displayName":"Duplicate"}]}' >"$fixture/proxy/v1beta/models"
printf '%s\n' '{"ui":{"theme":"Dracula"}}' >"$gsettings"
PROXY_URL="file://$fixture/proxy" bash "$lib/configure-agents.sh" >/dev/null
jq -e "($visible) == [
    {id: \"gemini-3.5-flash-lite\", name: \"gemini-3.5-flash-lite\"},
    {id: \"gemini-3.8-flash-high\", name: \"Gemini 3.8 Flash\"},
    {id: \"gemini-4-argon-high\", name: \"Gemini 4 Argon\"}]
  and .modelConfigs.modelIdResolutions == {
    \"gemini-4-argon-high\": {default: \"gemini-4-argon-high\", contexts: []},
    \"gemini-3.8-flash-high\": {default: \"gemini-3.8-flash-high\", contexts: []},
    \"gemini-3.5-flash-lite\": {default: \"gemini-3.5-flash-lite\", contexts: []}}
  and .modelConfigs.modelDefinitions.auto == {displayName: \"Auto\", tier: \"auto\", isPreview: false,
    features: {thinking: true, multimodalToolUse: false}, isVisible: false}
  and .modelConfigs.modelDefinitions[\"gemini-3.5-flash-lite\"].tier == \"flash-lite\"
  and .experimental.dynamicModelConfiguration == true and .ui.theme == \"Dracula\"" "$gsettings" >/dev/null
cp "$gsettings" "$fixture/gemini-before.json"
bash "$lib/configure-agents.sh" >/dev/null 2>&1
jq -e --slurpfile before "$fixture/gemini-before.json" '.modelConfigs == $before[0].modelConfigs' "$gsettings" >/dev/null
# Definitions this script didn't write are no saved list: without the proxy
# the built-ins are still hidden and the pinned model is listed.
printf '%s\n' '{"modelConfigs":{"modelDefinitions":{}}}' >"$gsettings"
bash "$lib/configure-agents.sh" >/dev/null 2>&1
jq -e "($visible) == [{id: \"gemini-3.8-flash-high\", name: \"gemini-3.8-flash-high\"}]
  and .modelConfigs.modelDefinitions.auto.isVisible == false" "$gsettings" >/dev/null
echo "ok: Gemini CLI lists the pool's Gemini models and keeps them without the proxy"

# T3 Code gets the Gemini provider once; changes people make to it stay.
export T3M_DASHBOARD_URL=https://dash.example T3CODE_HOME="$fixture/t3"
t3settings="$T3CODE_HOME/userdata/settings.json"
bash "$lib/configure-agents.sh" >/dev/null
jq -e '.providerInstances.gemini == {driver: "acpRegistry", displayName: "Gemini", enabled: true,
  config: {source: "local", commandPath: "/usr/local/bin/gemini", commandArgs: ["--acp"], authMethodId: "gemini-api-key"}}
  and .usageLimitSources.t3manager.managementKey == "test-proxy-key"' "$t3settings" >/dev/null
jq '.providerInstances.gemini.enabled = false' "$t3settings" >"$t3settings.new" && mv "$t3settings.new" "$t3settings"
bash "$lib/configure-agents.sh" >/dev/null
jq -e '.providerInstances.gemini.enabled == false and .providerInstances.gemini.driver == "acpRegistry"' "$t3settings" >/dev/null
unset T3M_DASHBOARD_URL T3CODE_HOME
echo "ok: T3 Code's Gemini provider is added once"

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
for f in "$HOME/.claude/CLAUDE.md" "$HOME/.codex/AGENTS.md" "$HOME/.gemini/GEMINI.md"; do
  [ "$(grep -c '^<!-- >>> t3-manager tools' "$f")" = 1 ]
  [ "$(grep -c '^<!-- <<< t3-manager tools -->$' "$f")" = 1 ]
  [ "$(grep -c '^<!-- <<< t3-manager sandbox -->$' "$f")" = 1 ]
  [ "$(grep -c '^<!-- <<< t3-manager instructions -->$' "$f")" = 1 ]
  grep -Fxq 'sandbox guide' "$f"
done
[ "$(grep -c '^my own notes$' "$HOME/.claude/CLAUDE.md")" = 1 ]
[ ! -e "$HOME/.claude/CLAUDE.md.tmp" ]
echo "ok: agent-guidance keeps one managed block and the user's text"

# Sandboxes follow the hub's "sandbox" module: without it the server and its notes go.
printf '%s\n' '{"url":"https://hub.example","token":"test-hub-token","modules":["ptero"]}' >"$T3M_HUB_CONFIG"
bash "$lib/configure-mcp.sh" >/dev/null
bash "$lib/agent-guidance.sh" >/dev/null
jq -e '(.mcpServers | has("sandbox") | not) and .mcpServers.ptero != null' "$HOME/.claude.json" >/dev/null
if grep -Fxq '[mcp_servers.sandbox]' "$HOME/.codex/config.toml"; then exit 1; fi
jq -e '.mcpServers | has("sandbox") | not' "$HOME/.gemini/settings.json" >/dev/null
if grep -q 't3-manager sandbox' "$HOME/.claude/CLAUDE.md"; then exit 1; fi
echo "ok: sandboxes are removed when the environment loses the hub's sandbox module"

# Scoped global skills: installed only where the environment has one of the skill's tags.
gen="$T3M_GLOBAL_SKILLS/g1"
for s in everyone reviewers alice-only; do
  mkdir -p "$gen/$s"
  printf -- '---\nname: %s\ndescription: x\n---\n' "$s" >"$gen/$s/SKILL.md"
done
printf 'reviewers\trole:worker,feature:ptero\nalice-only\towner:alice\n' >"$gen/.scopes"
echo g1 >"$T3M_GLOBAL_SKILLS/current"
export T3M_SCOPE_FILE="$fixture/scope"
printf 'env:dev\nrole:person\nowner:bob\n' >"$T3M_SCOPE_FILE"
bash "$lib/agent-guidance.sh" >/dev/null
[ -s "$HOME/.claude/skills/everyone/SKILL.md" ]
[ ! -e "$HOME/.claude/skills/reviewers" ] && [ ! -e "$HOME/.claude/skills/alice-only" ]
printf 'env:dev\nrole:person\nowner:alice\nfeature:ptero\n' >"$T3M_SCOPE_FILE"
bash "$lib/agent-guidance.sh" >/dev/null
[ -s "$HOME/.codex/skills/reviewers/SKILL.md" ] && [ -s "$HOME/.gemini/skills/alice-only/SKILL.md" ]
# Losing the tag removes the skill again.
printf 'env:dev\nrole:person\nowner:alice\n' >"$T3M_SCOPE_FILE"
bash "$lib/agent-guidance.sh" >/dev/null
[ ! -e "$HOME/.claude/skills/reviewers" ] && [ -s "$HOME/.claude/skills/alice-only/SKILL.md" ]
echo "ok: scoped global skills follow the environment's tags"
