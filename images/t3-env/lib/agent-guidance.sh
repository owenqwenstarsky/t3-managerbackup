#!/bin/bash
# Writes managed blocks into ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md and
# ~/.gemini/GEMINI.md (user memory, read by Claude Code, Codex and Gemini CLI
# in every repo):
#   1. the list of installed tools (from the image), and
#   2. the global agent instructions set in the dashboard (Settings → Agent
#      instructions), which the dashboard writes to /etc/t3m-agent/instructions.md,
#   3. how to use the cloud sandbox tools, when this environment may use the
#      MCP hub's "sandbox" module (Settings → Cloud sandboxes;
#      /etc/t3m-mcp/hub.json). The block of the Daytona integration it
#      replaced is always removed.
#   4. how to use the Pterodactyl tools, when this environment may use the MCP
#      hub's "ptero" module (Settings → Pterodactyl; /etc/t3m-mcp/hub.json).
#   5. how to use the shared code maps, when it may use the hub's "codemap"
#      module (the dashboard's Code maps page).
# With ptero it also installs the "ptero-servers" skill (share/skills/) for
# every agent, and removes it again when ptero is turned off.
# It also installs the global skills edited in the dashboard (Skills), which
# the dashboard writes to /etc/t3m-agent/skills/<generation>/, and removes the
# ones that were deleted there. A skill whose SKILL.md has t3m-scope tags
# (listed in <generation>/.scopes) is installed only where this environment
# has one of them (/etc/t3m-agent/scope: env:, owner:, role:, feature:).
# Runs as dev on every start, and again when the dashboard saves new
# instructions. Anything outside the markers is the user's and is kept.
set -euo pipefail

# The entrypoint and the dashboard (after each save) can run this at the same
# time; the temp files below have fixed names, so take the lock the other
# agent config scripts use.
mkdir -p "$HOME/.config/t3m"
exec 9>"$HOME/.config/t3m/agent-config.lock"
flock 9

tools="${T3M_TOOLS_FILE:-/usr/local/share/t3m/TOOLS.md}"
instructions="${T3M_INSTRUCTIONS_FILE:-/etc/t3m-agent/instructions.md}"
tools_begin='<!-- >>> t3-manager tools (managed: rewritten on every start) -->'
tools_end='<!-- <<< t3-manager tools -->'
instr_begin='<!-- >>> t3-manager instructions (managed: edit in the dashboard, Settings → Agent instructions) -->'
instr_end='<!-- <<< t3-manager instructions -->'
sandbox_guide="${T3M_SANDBOX_GUIDE:-/usr/local/share/t3m/SANDBOX.md}"
sandbox_begin='<!-- >>> t3-manager sandbox (managed: Settings → Cloud sandboxes in the dashboard) -->'
sandbox_end='<!-- <<< t3-manager sandbox -->'
legacy_begin='<!-- >>> t3-manager daytona (managed: Settings → Daytona in the dashboard) -->'
legacy_end='<!-- <<< t3-manager daytona -->'
ptero_guide="${T3M_PTERO_GUIDE:-/usr/local/share/t3m/PTERO.md}"
hub_cfg="${T3M_HUB_CONFIG:-/etc/t3m-mcp/hub.json}"
ptero_begin='<!-- >>> t3-manager ptero (managed: Settings → Pterodactyl in the dashboard) -->'
ptero_end='<!-- <<< t3-manager ptero -->'
codemap_guide="${T3M_CODEMAP_GUIDE:-/usr/local/share/t3m/CODEMAP.md}"
codemap_begin='<!-- >>> t3-manager codemap (managed: Code maps in the dashboard) -->'
codemap_end='<!-- <<< t3-manager codemap -->'
codemap=
if [ -s "$codemap_guide" ] && [ -r "$hub_cfg" ] &&
  jq -e '((.token // "") | length > 0) and ((.modules // []) | index("codemap") != null)' "$hub_cfg" >/dev/null 2>&1; then
  codemap=1
fi
ptero=
if [ -s "$ptero_guide" ] && [ -r "$hub_cfg" ] &&
  jq -e '((.token // "") | length > 0) and ((.modules // []) | index("ptero") != null)' "$hub_cfg" >/dev/null 2>&1; then
  ptero=1
fi
sandbox=
if [ -s "$sandbox_guide" ] && [ -r "$hub_cfg" ] &&
  jq -e '((.token // "") | length > 0) and ((.modules // []) | index("sandbox") != null)' "$hub_cfg" >/dev/null 2>&1; then
  sandbox=1
fi

# cat, keeping the end marker that follows on its own line even when the file
# has no trailing newline (else the next run can't find it and drops the rest).
cat_block() {
  cat "$1"
  [ -z "$(tail -c 1 "$1")" ] || echo
}

for file in "$HOME/.claude/CLAUDE.md" "$HOME/.codex/AGENTS.md" "$HOME/.gemini/GEMINI.md"; do
  mkdir -p "$(dirname "$file")"
  touch "$file"
  user_part=$(awk -v b1="$tools_begin" -v e1="$tools_end" -v b2="$instr_begin" -v e2="$instr_end" \
    -v b3="$sandbox_begin" -v e3="$sandbox_end" -v b4="$legacy_begin" -v e4="$legacy_end" \
    -v b5="$ptero_begin" -v e5="$ptero_end" -v b6="$codemap_begin" -v e6="$codemap_end" '
    $0 == b1 || $0 == b2 || $0 == b3 || $0 == b4 || $0 == b5 || $0 == b6 {skip = 1; next}
    $0 == e1 || $0 == e2 || $0 == e3 || $0 == e4 || $0 == e5 || $0 == e6 {skip = 0; next}
    !skip' "$file")
  {
    wrote=
    if [ -s "$tools" ]; then
      echo "$tools_begin"
      cat_block "$tools"
      echo "$tools_end"
      wrote=1
    fi
    if [ -r "$instructions" ] && grep -q '[^[:space:]]' "$instructions"; then
      [ -n "$wrote" ] && echo
      echo "$instr_begin"
      cat_block "$instructions"
      echo "$instr_end"
      wrote=1
    fi
    if [ -n "$sandbox" ]; then
      [ -n "$wrote" ] && echo
      echo "$sandbox_begin"
      cat_block "$sandbox_guide"
      echo "$sandbox_end"
      wrote=1
    fi
    if [ -n "$codemap" ]; then
      [ -n "$wrote" ] && echo
      echo "$codemap_begin"
      cat_block "$codemap_guide"
      echo "$codemap_end"
      wrote=1
    fi
    if [ -n "$ptero" ]; then
      [ -n "$wrote" ] && echo
      echo "$ptero_begin"
      cat_block "$ptero_guide"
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

# Skills (~/.claude/skills, ~/.codex/skills and ~/.gemini/skills, the user
# skill folders of Claude Code, Codex and Gemini CLI): "ptero-servers", the deploy runbook for the ptero
# tools, while this environment may use them. Folders this script installs
# carry a .t3m-managed marker; a folder of the same name without it is the
# user's own and is left alone.
skills_src="${T3M_SKILLS_DIR:-/usr/local/share/t3m/skills}"
skill_roots=("$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.gemini/skills")
sync_skill() { # name enabled
  local name="$1" on="$2" root dest
  for root in "${skill_roots[@]}"; do
    dest="$root/$name"
    if [ -e "$dest" ] && [ ! -e "$dest/.t3m-managed" ]; then
      echo "t3-env: $dest exists and isn't managed by T3 Manager; leaving it as it is"
      continue
    fi
    if [ -n "$on" ] && [ -s "$skills_src/$name/SKILL.md" ]; then
      mkdir -p "$root"
      rm -rf "$dest.tmp"
      cp -R "$skills_src/$name" "$dest.tmp"
      echo "Installed by T3 Manager (Settings in the dashboard); rewritten on every start." >"$dest.tmp/.t3m-managed"
      rm -rf "$dest"
      mv "$dest.tmp" "$dest"
    else
      rm -rf "$dest"
    fi
  done
}
sync_skill ptero-servers "$ptero"

# Global skills (the dashboard's Skills page): /etc/t3m-agent/skills/current
# names the generation folder that holds every skill. Their marker starts with
# "global:", so skills deleted in the dashboard can be told apart from the
# built-in ones above and from the user's own, and removed.
global_root="${T3M_GLOBAL_SKILLS:-/etc/t3m-agent/skills}"
global_src=
if [ -r "$global_root/current" ]; then
  gen="$(tr -dc 'a-zA-Z0-9' <"$global_root/current")"
  [ -n "$gen" ] && [ -d "$global_root/$gen" ] && global_src="$global_root/$gen"
fi
scope_file="${T3M_SCOPE_FILE:-/etc/t3m-agent/scope}"
env_tags=
[ -r "$scope_file" ] && env_tags="$(tr -d '\r' <"$scope_file")"
wanted() { # name: is this skill for this environment?
  local line tags tag
  [ -n "$global_src" ] && [ -r "$global_src/.scopes" ] || return 0
  line="$(awk -F '\t' -v n="$1" '$1 == n { print $2; exit }' "$global_src/.scopes")"
  [ -n "$line" ] || return 0
  IFS=, read -r -a tags <<<"$line"
  for tag in "${tags[@]}"; do
    [ -n "$tag" ] && printf '%s\n' "$env_tags" | grep -Fxq -- "$tag" && return 0
  done
  return 1
}
is_global() { # dir: installed here as a global skill?
  local first=
  [ -f "$1/.t3m-managed" ] || return 1
  IFS= read -r first <"$1/.t3m-managed" || true
  [ "${first#global:}" != "$first" ]
}
global_marker="global: Installed by T3 Manager (Skills in the dashboard); rewritten on every start and when skills change there."
for root in "${skill_roots[@]}"; do
  if [ -d "$root" ]; then
    for dest in "$root"/*/; do
      dest="${dest%/}"
      is_global "$dest" || continue
      name="$(basename "$dest")"
      if [ -z "$global_src" ] || [ ! -s "$global_src/$name/SKILL.md" ] || ! wanted "$name"; then
        rm -rf "$dest"
      fi
    done
  fi
  [ -n "$global_src" ] || continue
  for src in "$global_src"/*/; do
    [ -s "${src}SKILL.md" ] || continue
    name="$(basename "$src")"
    wanted "$name" || continue
    dest="$root/$name"
    if [ -e "$dest" ] && ! is_global "$dest"; then
      echo "t3-env: $dest exists and isn't a global skill from T3 Manager; leaving it as it is"
      continue
    fi
    mkdir -p "$root"
    rm -rf "$dest.tmp"
    cp -R "${src%/}" "$dest.tmp"
    echo "$global_marker" >"$dest.tmp/.t3m-managed"
    rm -rf "$dest"
    mv "$dest.tmp" "$dest"
  done
done
