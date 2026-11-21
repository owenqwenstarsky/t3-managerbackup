#!/bin/bash
# Registers (or removes) the T3 Manager MCP servers with Claude Code, Codex and
# Gemini CLI.
# Runs as dev on every start and right after the dashboard saves. Only the
# entries named here are touched; other MCP servers are kept.
#
# - "sandbox" (stdio): the cloud sandbox server shipped in the image, on when
#   this environment may use the hub's "sandbox" module (Settings → Cloud
#   sandboxes). It runs here because it packs repositories and writes
#   downloads locally, but it holds no provider key: it reaches the provider
#   through the hub with the token in hub.json, which it reads itself. The
#   "daytona" entries of the integration it replaced are always removed.
# - MCP hub modules (Streamable HTTP): "ptero" (Settings → Pterodactyl) and
#   "codemap" (the Code maps page), served by the internal MCP hub, which
#   holds their credentials and data. The
#   dashboard writes /etc/t3m-mcp/hub.json (root:dev 0640) with the hub's URL,
#   this environment's token and the modules it may use. The token only
#   identifies the environment to the hub.
set -euo pipefail
umask 077

mkdir -p "$HOME/.config/t3m"
exec 9>"$HOME/.config/t3m/agent-config.lock"
flock 9
tmp=
trap '[ -z "$tmp" ] || rm -f -- "$tmp"' EXIT

server="${T3M_SANDBOX_SERVER:-/opt/t3m/sandbox-mcp/server.mjs}"
node="${T3M_NODE:-/opt/t3m/node/bin/node}"
hub_cfg="${T3M_HUB_CONFIG:-/etc/t3m-mcp/hub.json}"
# Modules of the hub this script manages, with where in the dashboard each is controlled.
# (The ptero marker text must stay as it is: existing config files are matched by it.)
hub_modules=(ptero codemap)
declare -A hub_where=([ptero]="Settings → Pterodactyl" [codemap]="Code maps")

begin='# >>> t3m-mcp sandbox (managed: Settings → Cloud sandboxes in the T3 Manager dashboard)'
end='# <<< t3m-mcp sandbox'
# The Daytona integration's block, removed wherever it is found.
legacy_begin='# >>> t3m-mcp daytona (managed: Settings → Daytona in the T3 Manager dashboard)'
legacy_end='# <<< t3m-mcp daytona'
hub_begin() { echo "# >>> t3m-mcp $1 (managed: ${hub_where[$1]} in the T3 Manager dashboard)"; }
hub_end() { echo "# <<< t3m-mcp $1"; }

claude_failed=
gemini_failed=
enabled=
if [ -f "$server" ] && [ -r "$hub_cfg" ] &&
  jq -e '((.url // "") | length > 0) and ((.token // "") | length > 0) and ((.modules // []) | index("sandbox") != null)' "$hub_cfg" >/dev/null 2>&1; then
  enabled=1
fi

# Hub modules this environment may use: "name<TAB>url" per line.
hub_on=()
hub_url=
hub_token=
if [ -r "$hub_cfg" ] && jq -e '((.url // "") | length > 0) and ((.token // "") | length > 0)' "$hub_cfg" >/dev/null 2>&1; then
  hub_url="$(jq -r '.url | sub("/+$"; "")' "$hub_cfg")"
  hub_token="$(jq -r '.token' "$hub_cfg")"
  for m in "${hub_modules[@]}"; do
    if jq -e --arg m "$m" '(.modules // []) | index($m) != null' "$hub_cfg" >/dev/null 2>&1; then hub_on+=("$m"); fi
  done
fi
is_on() {
  local m
  for m in "${hub_on[@]}"; do [ "$m" = "$1" ] && return 0; done
  return 1
}

# Claude Code: user-scope servers live in ~/.claude.json, which Claude Code
# rewrites itself, so merge through a temp file.
state="$HOME/.claude.json"
if [ -n "$enabled" ] || [ "${#hub_on[@]}" -gt 0 ] || [ -s "$state" ]; then
  [ -s "$state" ] || echo '{}' >"$state"
  tmp="$(mktemp "$state.XXXXXX")"
  # Everything this script manages goes, then what's enabled comes back.
  managed="$(printf '%s\n' sandbox daytona "${hub_modules[@]}" | jq -R . | jq -sc .)"
  on="$(printf '%s\n' "${hub_on[@]}" | jq -R 'select(length > 0)' | jq -sc .)"
  if T3M_HUB_TOKEN="$hub_token" jq --argjson managed "$managed" --argjson on "$on" --arg enabled "$enabled" \
    --arg node "$node" --arg server "$server" --arg url "$hub_url" '
    def without: with_entries(select(.key as $k | $managed | index($k) | not));
    if .mcpServers or $enabled != "" or ($on | length) > 0 then
      .mcpServers = ((.mcpServers // {}) | without)
        + (if $enabled != "" then {sandbox: {type: "stdio", command: $node, args: [$server], env: {}}} else {} end)
        + ($on | map({key: ., value: {type: "http", url: "\($url)/mcp/\(.)", headers: {Authorization: "Bearer \(env.T3M_HUB_TOKEN)"}}}) | from_entries)
    else . end' "$state" >"$tmp"; then
    mv "$tmp" "$state"
  else
    # Left as is (replacing it would drop the user's Claude Code state); Codex
    # below is still configured.
    rm -f "$tmp"
    claude_failed=1
    echo "t3-env: $state is not valid JSON; the MCP servers aren't registered with Claude Code" >&2
  fi
fi

# Codex: marked blocks at the end of config.toml. A table at the end is valid
# wherever the other keys are. The markers don't start with "# >>> t3-manager",
# so configure-agents.sh keeps them. Long builds: the sandbox's
# tool_timeout_sec is above the longest command timeout the dashboard allows
# (3600 s); hub tools wait at most 300 s (power with wait).
config="$HOME/.codex/config.toml"
if [ -n "$enabled" ] || [ "${#hub_on[@]}" -gt 0 ] || [ -s "$config" ]; then
  mkdir -p "$(dirname "$config")"
  touch "$config"
  markers=("$begin" "$end" "$legacy_begin" "$legacy_end")
  for m in "${hub_modules[@]}"; do markers+=("$(hub_begin "$m")" "$(hub_end "$m")"); done
  rest="$(awk -v list="$(printf '%s\n' "${markers[@]}")" '
    BEGIN { n = split(list, a, "\n"); for (i = 1; i <= n; i++) if (a[i] != "") { if (i % 2) b[a[i]] = 1; else e[a[i]] = 1 } }
    $0 in b {skip = 1; next} $0 in e {skip = 0; next} !skip' "$config")"
  tmp="$(mktemp "$config.XXXXXX")"
  {
    [ -n "$rest" ] && printf '%s\n' "$rest"
    if [ -n "$enabled" ]; then
      command="$(jq -nc --arg path "$node" '$path')"
      args="$(jq -nc --arg path "$server" '[$path]')"
      echo "$begin"
      echo '[mcp_servers.sandbox]'
      printf 'command = %s\n' "$command"
      printf 'args = %s\n' "$args"
      echo 'startup_timeout_sec = 30'
      echo 'tool_timeout_sec = 3660'
      echo "$end"
    fi
    for m in "${hub_on[@]}"; do
      url="$(jq -nc --arg url "$hub_url/mcp/$m" '$url')"
      auth="$(T3M_HUB_TOKEN="$hub_token" jq -nc '"Bearer " + env.T3M_HUB_TOKEN')"
      hub_begin "$m"
      echo "[mcp_servers.$m]"
      printf 'url = %s\n' "$url"
      printf 'http_headers = { Authorization = %s }\n' "$auth"
      echo 'startup_timeout_sec = 30'
      echo 'tool_timeout_sec = 360'
      hub_end "$m"
    done
  } >"$tmp"
  mv "$tmp" "$config"
fi

# Gemini CLI: user servers live in ~/.gemini/settings.json (configure-agents.sh
# owns other keys there). HTTP servers take httpUrl; timeouts are in ms, with
# the same limits as Codex above.
gsettings="$HOME/.gemini/settings.json"
if [ -n "$enabled" ] || [ "${#hub_on[@]}" -gt 0 ] || [ -s "$gsettings" ]; then
  mkdir -p "$(dirname "$gsettings")"
  [ -s "$gsettings" ] || echo '{}' >"$gsettings"
  tmp="$(mktemp "$gsettings.XXXXXX")"
  managed="$(printf '%s\n' sandbox daytona "${hub_modules[@]}" | jq -R . | jq -sc .)"
  on="$(printf '%s\n' "${hub_on[@]}" | jq -R 'select(length > 0)' | jq -sc .)"
  if T3M_HUB_TOKEN="$hub_token" jq --argjson managed "$managed" --argjson on "$on" --arg enabled "$enabled" \
    --arg node "$node" --arg server "$server" --arg url "$hub_url" '
    def without: with_entries(select(.key as $k | $managed | index($k) | not));
    if .mcpServers or $enabled != "" or ($on | length) > 0 then
      .mcpServers = ((.mcpServers // {}) | without)
        + (if $enabled != "" then {sandbox: {command: $node, args: [$server], timeout: 3660000}} else {} end)
        + ($on | map({key: ., value: {httpUrl: "\($url)/mcp/\(.)", headers: {Authorization: "Bearer \(env.T3M_HUB_TOKEN)"}, timeout: 360000}}) | from_entries)
    else . end' "$gsettings" >"$tmp" 2>/dev/null; then
    mv "$tmp" "$gsettings"
  else
    rm -f "$tmp"
    gemini_failed=1
    echo "t3-env: $gsettings is not valid JSON; the MCP servers aren't registered with Gemini CLI" >&2
  fi
  chmod 600 "$gsettings"
fi

if [ -n "$enabled" ]; then echo "sandbox: registered"; else echo "sandbox: not enabled"; fi
if [ -r "$hub_cfg" ]; then
  for m in "${hub_modules[@]}"; do
    if is_on "$m"; then echo "$m: registered"; else echo "$m: not enabled"; fi
  done
fi
# The dashboard reports a failed apply from the exit status.
[ -z "$claude_failed" ] && [ -z "$gemini_failed" ]
