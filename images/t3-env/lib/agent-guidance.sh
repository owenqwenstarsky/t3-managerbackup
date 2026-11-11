#!/bin/bash
# Writes managed blocks into ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md (user
# memory, read by Claude Code and Codex in every repo):
#   1. the list of installed tools (from the image), and
#   2. the global agent instructions set in the dashboard (Settings → Agent
#      instructions), which the dashboard writes to /etc/t3m-agent/instructions.md,
#   3. how to use the cloud sandbox tools, when Settings → Cloud sandboxes is
#      enabled (/etc/t3m-sandbox/config.json). The block of the Daytona
#      integration it replaced is always removed.
#   4. how to use the Pterodactyl tools, when this environment may use the MCP
#      hub's "ptero" module (Settings → Pterodactyl; /etc/t3m-mcp/hub.json).
# Runs as dev on every start, and again when the dashboard saves new
# instructions. Anything outside the markers is the user's and is kept.
set -euo pipefail

tools="${T3M_TOOLS_FILE:-/usr/local/share/t3m/TOOLS.md}"
instructions="${T3M_INSTRUCTIONS_FILE:-/etc/t3m-agent/instructions.md}"
tools_begin='<!-- >>> t3-manager tools (managed: rewritten on every start) -->'
tools_end='<!-- <<< t3-manager tools -->'
instr_begin='<!-- >>> t3-manager instructions (managed: edit in the dashboard, Settings → Agent instructions) -->'
instr_end='<!-- <<< t3-manager instructions -->'
sandbox_guide="${T3M_SANDBOX_GUIDE:-/usr/local/share/t3m/SANDBOX.md}"
sandbox_cfg="${T3M_SANDBOX_CONFIG:-/etc/t3m-sandbox/config.json}"
sandbox_begin='<!-- >>> t3-manager sandbox (managed: Settings → Cloud sandboxes in the dashboard) -->'
sandbox_end='<!-- <<< t3-manager sandbox -->'
legacy_begin='<!-- >>> t3-manager daytona (managed: Settings → Daytona in the dashboard) -->'
legacy_end='<!-- <<< t3-manager daytona -->'
ptero_guide="${T3M_PTERO_GUIDE:-/usr/local/share/t3m/PTERO.md}"
hub_cfg="${T3M_HUB_CONFIG:-/etc/t3m-mcp/hub.json}"
ptero_begin='<!-- >>> t3-manager ptero (managed: Settings → Pterodactyl in the dashboard) -->'
ptero_end='<!-- <<< t3-manager ptero -->'
ptero=
if [ -s "$ptero_guide" ] && [ -r "$hub_cfg" ] &&
  jq -e '((.token // "") | length > 0) and ((.modules // []) | index("ptero") != null)' "$hub_cfg" >/dev/null 2>&1; then
  ptero=1
fi
sandbox=
if [ -s "$sandbox_guide" ] && [ -r "$sandbox_cfg" ] &&
  jq -e '.enabled == true and ((.apiKey // "") | length > 0)' "$sandbox_cfg" >/dev/null 2>&1; then
  sandbox=1
fi

for file in "$HOME/.claude/CLAUDE.md" "$HOME/.codex/AGENTS.md"; do
  mkdir -p "$(dirname "$file")"
  touch "$file"
  user_part=$(awk -v b1="$tools_begin" -v e1="$tools_end" -v b2="$instr_begin" -v e2="$instr_end" \
    -v b3="$sandbox_begin" -v e3="$sandbox_end" -v b4="$legacy_begin" -v e4="$legacy_end" \
    -v b5="$ptero_begin" -v e5="$ptero_end" '
    $0 == b1 || $0 == b2 || $0 == b3 || $0 == b4 || $0 == b5 {skip = 1; next}
    $0 == e1 || $0 == e2 || $0 == e3 || $0 == e4 || $0 == e5 {skip = 0; next}
    !skip' "$file")
  {
    wrote=
    if [ -s "$tools" ]; then
      echo "$tools_begin"
      cat "$tools"
      echo "$tools_end"
      wrote=1
    fi
    if [ -r "$instructions" ] && grep -q '[^[:space:]]' "$instructions"; then
      [ -n "$wrote" ] && echo
      echo "$instr_begin"
      cat "$instructions"
      # Keep the end marker on its own line even without a trailing newline.
      [ -z "$(tail -c 1 "$instructions")" ] || echo
      echo "$instr_end"
      wrote=1
    fi
    if [ -n "$sandbox" ]; then
      [ -n "$wrote" ] && echo
      echo "$sandbox_begin"
      cat "$sandbox_guide"
      echo "$sandbox_end"
      wrote=1
    fi
    if [ -n "$ptero" ]; then
      [ -n "$wrote" ] && echo
      echo "$ptero_begin"
      cat "$ptero_guide"
      echo "$ptero_end"
      wrote=1
    fi
    if [ -n "$user_part" ]; then
      [ -n "$wrote" ] && echo
      printf '%s\n' "$user_part" | sed '/./,$!d'
    fi
  } >"$file.tmp"
  mv "$file.tmp" "$file"
done
