#!/bin/bash
# Points Claude Code, Codex and Gemini CLI at the T3 Manager model proxy.
# Runs as the dev user. Inputs: PROXY_URL, PROXY_KEY; optional T3M_DASHBOARD_URL
# and T3CODE_HOME (T3 Code then reads the pool's limits from the dashboard).
# Only the keys this script owns are touched; other user settings are kept.
set -euo pipefail
umask 077

: "${PROXY_URL:?}" "${PROXY_KEY:?}"
PROXY_URL="${PROXY_URL%/}"
# A Gemini model the pool's Google Antigravity accounts serve (the proxy's
# antigravity catalog); people can pick another with /model.
GEMINI_DEFAULT_MODEL="${GEMINI_DEFAULT_MODEL:-gemini-3.8-flash-high}"

mkdir -p "$HOME/.claude" "$HOME/.codex" "$HOME/.gemini" "$HOME/.config/t3m"
exec 9>"$HOME/.config/t3m/agent-config.lock"
flock 9
tmp=
trap '[ -z "$tmp" ] || rm -f -- "$tmp"' EXIT

# Claude Code: settings.json "env" is read by Claude Code and by T3 Code's
# provider check, which then reports a custom endpoint instead of "log in".
settings="$HOME/.claude/settings.json"
[ -s "$settings" ] || echo '{}' > "$settings"
tmp="$(mktemp "$settings.XXXXXX")"
if PROXY_KEY="$PROXY_KEY" jq --arg url "$PROXY_URL" '
  .env = ((.env // {}) + {
    ANTHROPIC_BASE_URL: $url,
    ANTHROPIC_AUTH_TOKEN: env.PROXY_KEY,
    DISABLE_AUTOUPDATER: "1"
  }) | del(.env.ANTHROPIC_API_KEY)
' "$settings" > "$tmp"; then
  mv "$tmp" "$settings"
else
  rm -f "$tmp"
fi

# Skip the interactive first-run screens when someone runs `claude` by hand.
state="$HOME/.claude.json"
[ -s "$state" ] || echo '{}' > "$state"
tmp="$(mktemp "$state.XXXXXX")"
if jq '.hasCompletedOnboarding = true' "$state" > "$tmp"; then
  mv "$tmp" "$state"
else
  rm -f "$tmp"
fi

# Codex: a custom model provider without OpenAI auth, so T3 Code treats Codex
# as ready. TOML puts every key after a [table] header into that table, so the
# top-level key goes first and the provider table goes last.
config="$HOME/.codex/config.toml"
touch "$config"
user_part="$(awk '
  /^# >>> t3-manager/ { managed = 1; next }
  /^# <<< t3-manager/ { managed = 0; next }
  managed { next }
  /^[[:space:]]*\[.*\][[:space:]]*(#.*)?$/ { in_table = 1 }
  !in_table && /^[[:space:]]*(model_provider|"model_provider"|\047model_provider\047)[[:space:]]*=/ { next }
  { print }
' "$config")"
tmp="$(mktemp "$config.XXXXXX")"
base_url="$(jq -nc --arg url "${PROXY_URL}/v1" '$url')"
{
  echo '# >>> t3-manager head (managed)'
  echo 'model_provider = "t3proxy"'
  echo '# <<< t3-manager head'
  [ -n "$user_part" ] && printf '%s\n' "$user_part"
  echo '# >>> t3-manager provider (managed)'
  echo '[model_providers.t3proxy]'
  echo 'name = "T3 Manager proxy"'
  printf 'base_url = %s\n' "$base_url"
  echo 'wire_api = "responses"'
  echo 'env_key = "T3PROXY_API_KEY"'
  echo 'requires_openai_auth = false'
  echo '# <<< t3-manager provider'
} > "$tmp"
mv "$tmp" "$config"

# Gemini CLI: the Gemini API with the proxy's key (GEMINI_API_KEY and
# GOOGLE_GEMINI_BASE_URL, from the env file below and from T3 Code's
# environment), so the pool's Google Antigravity accounts serve it. The model
# is pinned to one those accounts serve: unpinned, Gemini CLI routes between
# models of its own choosing (gemini-3.1-pro-preview-customtools, ...) that
# they don't. Folder trust would stop headless and T3 Code runs in a new
# folder. The user's own model, trust and statistics choices are kept.
gsettings="$HOME/.gemini/settings.json"
[ -s "$gsettings" ] || echo '{}' > "$gsettings"
tmp="$(mktemp "$gsettings.XXXXXX")"
if jq --arg model "$GEMINI_DEFAULT_MODEL" '
  .security.auth.selectedType = "gemini-api-key"
  | .security.folderTrust.enabled //= false
  | .general.disableAutoUpdate = true
  | .privacy.usageStatisticsEnabled //= false
  | .model.name //= $model
' "$gsettings" > "$tmp" 2>/dev/null; then
  mv "$tmp" "$gsettings"
else
  rm -f "$tmp"
  echo "t3-env: $gsettings is not valid JSON; Gemini CLI keeps its own settings" >&2
fi
chmod 600 "$gsettings"

# Interactive shells (T3 terminals) get the key for Codex and Gemini CLI too.
envfile="$HOME/.config/t3m/env"
tmp="$(mktemp "$envfile.XXXXXX")"
{
  printf 'export T3PROXY_API_KEY=%q\n' "$PROXY_KEY"
  printf 'export GEMINI_API_KEY=%q\n' "$PROXY_KEY"
  printf 'export GOOGLE_GEMINI_BASE_URL=%q\n' "$PROXY_URL"
} > "$tmp"
mv "$tmp" "$envfile"
chmod 600 "$settings"
if ! grep -q '.config/t3m/env' "$HOME/.bashrc" 2>/dev/null; then
  # shellcheck disable=SC2016 # $HOME must stay literal in .bashrc
  printf '\n[ -f "$HOME/.config/t3m/env" ] && . "$HOME/.config/t3m/env"\n' >> "$HOME/.bashrc"
fi
# T3 Code: Usage -> Limits reads the proxy pool's accounts from the dashboard,
# which answers as a CLIProxyAPI hub (apps/dashboard/server/envlimits.ts).
# T3 Code moves the key into its secret store when it loads settings.json, so
# it is written again on every start; a policy lock can't carry a credential.
# It also gets a "Gemini" provider: the installed Gemini CLI as a local ACP
# agent (no ACP registry download), which reads the key and URL from T3
# Code's environment (entrypoint.sh). It is added once, so people can change
# or turn it off.
if [ -n "${T3M_DASHBOARD_URL:-}" ] && [ -n "${T3CODE_HOME:-}" ]; then
  t3settings="$T3CODE_HOME/userdata/settings.json"
  mkdir -p "$(dirname "$t3settings")"
  [ -s "$t3settings" ] || echo '{}' > "$t3settings"
  tmp="$(mktemp "$t3settings.XXXXXX")"
  if PROXY_KEY="$PROXY_KEY" jq --arg url "${T3M_DASHBOARD_URL%/}/api/env/cliproxy/" '
    .usageLimitSources = ((.usageLimitSources // {}) + {
      t3manager: { kind: "cliproxy", label: "T3 Manager pool", url: $url, managementKey: env.PROXY_KEY, enabled: true }
    })
    | .providerInstances.gemini //= {
      driver: "acpRegistry",
      displayName: "Gemini",
      enabled: true,
      config: { source: "local", commandPath: "/usr/local/bin/gemini", commandArgs: ["--acp"], authMethodId: "gemini-api-key" }
    }
  ' "$t3settings" > "$tmp" 2>/dev/null; then
    mv "$tmp" "$t3settings"
  else
    # Left as is: replacing it would drop the user's settings. T3 Code can't
    # save settings until it's fixed, so say so in the container log.
    rm -f "$tmp"
    echo "t3-env: $t3settings is not valid JSON; T3 Code can't save settings until it's repaired" >&2
  fi
  chmod 600 "$t3settings"
fi
echo "t3-env: agents configured for ${PROXY_URL}"
