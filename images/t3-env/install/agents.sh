#!/bin/bash
# Claude Code, Codex and Gemini CLI on their own Node (/opt/t3m/node), so switching the
# project Node version (mise, .nvmrc) can't break them. T3 Code is built from
# source in the Dockerfile's t3code stage.
. "$(dirname "$0")/common.sh"
node_dir=/opt/t3m/node
export PATH="$node_dir/bin:$PATH" npm_config_cache=/tmp/npm-cache
npm install -g --prefix "$node_dir" --no-fund --no-audit \
  "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION:-latest}" \
  "@openai/codex@${CODEX_VERSION:-latest}" \
  "@google/gemini-cli@${GEMINI_CLI_VERSION:-latest}"
rm -rf /tmp/npm-cache
# dev owns it so T3's in-app "update provider" (npm i -g --prefix /opt/t3m/node,
# run as dev) can replace the packages; root-owned it fails with EACCES (243).
give_to_dev "$node_dir"

# /usr/local/bin wrappers that run each CLI with the pinned Node.
for name in claude codex gemini; do
  target=$(readlink -f "$node_dir/bin/$name")
  if head -c 64 "$target" | grep -q '^#!.*node'; then
    printf '#!/bin/sh\nexec %s %s "$@"\n' "$node_dir/bin/node" "$target" > "/usr/local/bin/$name"
    chmod 0755 "/usr/local/bin/$name"
  else
    ln -sf "$target" "/usr/local/bin/$name"
  fi
  "/usr/local/bin/$name" --version
done
