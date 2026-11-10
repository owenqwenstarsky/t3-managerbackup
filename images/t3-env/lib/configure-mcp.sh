#!/bin/bash
# Registers (or removes) the T3 Manager MCP servers with Claude Code and Codex.
# Today that is the cloud sandbox server ("sandbox"), enabled in the dashboard
# under Settings → Cloud sandboxes, which writes /etc/t3m-sandbox/config.json
# (root:dev 0640). Runs as dev on every start and right after the dashboard
# saves. The API key stays in that file: the server reads it itself, so no
# agent config holds it. Only the "sandbox" entries are touched (and the
# "daytona" ones of the integration it replaced, which are always removed);
# other MCP servers are kept.
set -euo pipefail

cfg="${T3M_SANDBOX_CONFIG:-/etc/t3m-sandbox/config.json}"
server="${T3M_SANDBOX_SERVER:-/opt/t3m/sandbox-mcp/server.mjs}"
node="${T3M_NODE:-/opt/t3m/node/bin/node}"
begin='# >>> t3m-mcp sandbox (managed: Settings → Cloud sandboxes in the T3 Manager dashboard)'
end='# <<< t3m-mcp sandbox'
# The Daytona integration's block, removed wherever it is found.
legacy_begin='# >>> t3m-mcp daytona (managed: Settings → Daytona in the T3 Manager dashboard)'
legacy_end='# <<< t3m-mcp daytona'

enabled=
if [ -r "$cfg" ] && [ -f "$server" ] &&
  jq -e '.enabled == true and ((.apiKey // "") | length > 0)' "$cfg" >/dev/null 2>&1; then
  enabled=1
fi

# Claude Code: user-scope servers live in ~/.claude.json, which Claude Code
# rewrites itself, so merge through a temp file.
state="$HOME/.claude.json"
if [ -n "$enabled" ] || [ -s "$state" ]; then
  [ -s "$state" ] || echo '{}' >"$state"
  tmp="$(mktemp "$state.XXXXXX")"
  if [ -n "$enabled" ]; then
    jq --arg node "$node" --arg server "$server" \
      '.mcpServers = ((.mcpServers // {}) | del(.daytona)) + {sandbox: {type: "stdio", command: $node, args: [$server], env: {}}}' \
      "$state" >"$tmp"
  else
    jq 'if .mcpServers then del(.mcpServers.sandbox, .mcpServers.daytona) else . end' "$state" >"$tmp"
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$state"
fi

# Codex: a marked block at the end of config.toml. A table at the end is valid
# wherever the other keys are. The marker doesn't start with "# >>> t3-manager",
# so configure-agents.sh keeps it. Long builds: tool_timeout_sec is above the
# longest command timeout the dashboard allows (3600 s).
config="$HOME/.codex/config.toml"
if [ -n "$enabled" ] || [ -s "$config" ]; then
  mkdir -p "$(dirname "$config")"
  touch "$config"
  rest="$(awk -v b="$begin" -v e="$end" -v lb="$legacy_begin" -v le="$legacy_end" \
    '$0 == b || $0 == lb {skip = 1; next} $0 == e || $0 == le {skip = 0; next} !skip' "$config")"
  {
    [ -n "$rest" ] && printf '%s\n' "$rest"
    if [ -n "$enabled" ]; then
      echo "$begin"
      echo '[mcp_servers.sandbox]'
      echo "command = \"$node\""
      echo "args = [\"$server\"]"
      echo 'startup_timeout_sec = 30'
      echo 'tool_timeout_sec = 3660'
      echo "$end"
    fi
  } >"$config.tmp"
  mv "$config.tmp" "$config"
fi

if [ -n "$enabled" ]; then echo "sandbox: registered"; else echo "sandbox: not enabled"; fi
