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
#
# Its model list (T3 Code's model picker over ACP, and /model) is its own
# built-in one (auto, gemini-2.5-pro, ...), which the pool doesn't serve. With
# dynamic model configuration it lists modelConfigs.modelDefinitions instead,
# merged over the built-ins key by key: so the built-ins are hidden and the
# pool's Gemini models, read from the proxy on every start because Google adds
# models, are shown. A pool model's definition has no tier, family or features
# of its own, so Gemini CLI treats it as before. This script owns
# modelDefinitions and modelIdResolutions; when the proxy can't be reached
# the last list stays.
# The built-ins are Gemini CLI's own definitions with isVisible false; the
# image's smoke test fails when a new Gemini CLI shows one not hidden here.
gemini_builtin_models='{
  "auto": {"displayName": "Auto", "tier": "auto", "isPreview": false, "features": {"thinking": true, "multimodalToolUse": false}},
  "gemini-3.1-pro-preview": {"tier": "pro", "family": "gemini-3", "isPreview": true, "features": {"thinking": true, "multimodalToolUse": true}},
  "gemini-3-pro-preview": {"tier": "pro", "family": "gemini-3", "isPreview": true, "features": {"thinking": true, "multimodalToolUse": true}},
  "gemini-3-flash-preview": {"tier": "flash", "family": "gemini-3", "isPreview": true, "features": {"thinking": false, "multimodalToolUse": true}},
  "gemini-3.8-flash": {"tier": "flash", "family": "gemini-3", "isPreview": false, "features": {"thinking": false, "multimodalToolUse": true}},
  "gemini-3.5-flash": {"tier": "flash", "family": "gemini-3", "isPreview": false, "features": {"thinking": false, "multimodalToolUse": true}},
  "gemini-3.5-flash-lite": {"tier": "flash-lite", "family": "gemini-3", "isPreview": false, "features": {"thinking": false, "multimodalToolUse": true}},
  "gemini-3.1-flash-lite": {"tier": "flash-lite", "family": "gemini-3", "isPreview": false, "features": {"thinking": false, "multimodalToolUse": true}},
  "gemini-2.5-pro": {"tier": "pro", "family": "gemini-2.5", "isPreview": false, "features": {"thinking": false, "multimodalToolUse": false}},
  "gemini-2.5-flash": {"tier": "flash", "family": "gemini-2.5", "isPreview": false, "features": {"thinking": false, "multimodalToolUse": false}},
  "gemini-2.5-flash-lite": {"tier": "flash-lite", "family": "gemini-2.5", "isPreview": false, "features": {"thinking": false, "multimodalToolUse": false}},
  "gemma-4-31b-it": {"displayName": "gemma-4-31b-it", "tier": "custom", "family": "gemma-4", "isPreview": false, "features": {"thinking": true, "multimodalToolUse": false}},
  "gemma-4-26b-a4b-it": {"displayName": "gemma-4-26b-a4b-it", "tier": "custom", "family": "gemma-4", "isPreview": false, "features": {"thinking": true, "multimodalToolUse": false}}
}'
# Gemini CLI always sends these as another model with Gemini API keys
# (getBackendModelMappings: gemini-3-flash goes out as gemini-3.8-flash), so
# picking one would get a different model or one the pool doesn't serve.
gemini_rewritten_models='["gemini-3-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite"]'
# The proxy's Gemini API lists every model the pool serves; the Gemini chat
# models are the gemini-* ones without image generation. The key goes in a
# header read from a file descriptor, not on the command line.
if ! gemini_pool_models="$(
  curl -fsS --connect-timeout 3 --max-time 10 --retry 2 --retry-connrefused \
    -H @<(printf 'x-goog-api-key: %s\n' "$PROXY_KEY") "$PROXY_URL/v1beta/models" 2>/dev/null |
    jq -ce --argjson rewritten "$gemini_rewritten_models" '
      [.models[]? | ((.name // "") | ltrimstr("models/")) as $id
        | select(($id | startswith("gemini-")) and ($id | test("-image($|-)") | not))
        | select($rewritten | index($id) | not)
        | {id: $id, name: (.displayName // "" | if . == "" then $id else . end)}]
      | reduce .[] as $m ([]; if any(.[]; .id == $m.id) then . else . + [$m] end)
      | if length == 0 then error("no Gemini models") else . end' 2>/dev/null
)"; then
  gemini_pool_models=null
  echo "t3-env: couldn't read the pool's Gemini models from the proxy; Gemini CLI keeps its last model list" >&2
fi
gsettings="$HOME/.gemini/settings.json"
[ -s "$gsettings" ] || echo '{}' > "$gsettings"
tmp="$(mktemp "$gsettings.XXXXXX")"
if jq --arg model "$GEMINI_DEFAULT_MODEL" --argjson builtins "$gemini_builtin_models" \
  --argjson pool "$gemini_pool_models" '
  def definitions($models):
    ($builtins | map_values(. + {isVisible: false}))
    + ($models | map({key: .id, value: (($builtins[.id] // {}) + {displayName: .name, isPreview: false, isVisible: true})})
      | from_entries);
  # A pool model is sent as itself: Gemini CLI would otherwise swap some for
  # its newest one (gemini-3.1-flash-lite becomes gemini-3.5-flash-lite).
  # Settings are deep-merged over the built-ins, so the empty contexts list
  # has to be spelled out to replace theirs.
  def resolutions($models): $models | map({key: .id, value: {default: .id, contexts: []}}) | from_entries;
  def models($models):
    .modelConfigs.modelDefinitions = definitions($models)
    | .modelConfigs.modelIdResolutions = resolutions($models);
  .security.auth.selectedType = "gemini-api-key"
  | .security.folderTrust.enabled //= false
  | .general.disableAutoUpdate = true
  | .privacy.usageStatisticsEnabled //= false
  | .model.name //= $model
  | .experimental.dynamicModelConfiguration = true
  # Without the proxy: the models listed last time (or, on a first start or
  # with definitions this script did not write, the pinned model), still with
  # the built-ins hidden.
  | ([.modelConfigs.modelDefinitions // {} | to_entries[] | select(.value.isVisible == true)
      | {id: .key, name: (.value.displayName // .key)}]) as $last
  | models($pool // (if $last == [] then [{id: .model.name, name: .model.name}] else $last end))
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
