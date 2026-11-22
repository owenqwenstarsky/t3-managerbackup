#!/bin/bash
# Smoke test for the t3-env image. Runs as dev, without starting T3:
#   docker run --rm --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add FSETID --cap-add KILL --cap-add SETGID --cap-add SETUID --cap-add SETPCAP --cap-add NET_BIND_SERVICE --cap-add AUDIT_WRITE --user dev --entrypoint /usr/local/lib/t3m/smoke.sh t3-env:latest
# SMOKE_NETWORK=1 also checks on-demand installs (needs internet access).
set -uo pipefail

fails=0
pass() { printf '  ok    %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; fails=$((fails + 1)); }
# check "label" command...: passes when the command exits 0.
check() {
  local label=$1 out
  shift
  if out=$("$@" 2>&1); then pass "$label: $(printf '%s' "$out" | head -n 1)"; else fail "$label: $(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"; fi
}
# expect "label" "substring" command...: passes when the output contains the substring.
expect() {
  local label=$1 want=$2 out
  shift 2
  out=$("$@" 2>&1)
  if [[ $out == *"$want"* ]]; then pass "$label"; else fail "$label: wanted '$want', got '$(printf '%s' "$out" | tail -n 2 | tr '\n' ' ')'"; fi
}

work=$(mktemp -d)
cd "$work" || exit 1
json=/usr/local/share/t3m/toolchains.json

echo "== Container capabilities"
check "sudo works with ENV_CAPS" sudo -n true
check "setpriv switches root to dev" sudo -n setpriv --reuid=dev --regid=dev --init-groups id -u
# Userspace tailscaled needs no NET_ADMIN or NET_RAW. It must stay up until timeout.

# shellcheck disable=SC2016 # expanded by the inner shell
check "userspace tailscaled starts with ENV_CAPS" bash -c '
  sudo -n timeout 3 tailscaled --tun=userspace-networking --state=mem: --socket=/tmp/t3m-smoke-tailscaled.sock >/tmp/t3m-smoke-tailscaled.log 2>&1
  code=$?
  [ "$code" = 124 ] || { cat /tmp/t3m-smoke-tailscaled.log; exit 1; }
'
echo "== T3 and agents"
for c in t3 claude codex gemini; do check "$c" "$c" --version; done
n=/opt/t3m/node
check "dev can update claude/codex/gemini in place" test -w $n/bin -a -w $n/lib/node_modules/@anthropic-ai -a -w $n/lib/node_modules/@openai -a -w $n/lib/node_modules/@google
expect "t3 is the patched build from t3code/" '"upstreamCommit"' cat /opt/t3m/t3code/t3m-build.json
# shellcheck disable=SC2016 # expanded by the inner shell
check "t3 doesn't download a runtime" bash -c '! test -e "${T3CODE_HOME:-$HOME/.t3}/runtime"'

echo "== Sandbox MCP server"
mcp_server=/opt/t3m/sandbox-mcp/server.mjs
mcp_list() {
  printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}' \
    '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_list","arguments":{}}}' |
    T3M_HUB_CONFIG=/nonexistent timeout 20 /opt/t3m/node/bin/node "$mcp_server" 2>&1
}
mcp_out=$(mcp_list)
for t in sandbox_create sandbox_list sandbox_upload_repo sandbox_exec sandbox_download sandbox_delete; do
  if [[ $mcp_out == *"\"$t\""* ]]; then pass "mcp tool $t"; else fail "mcp tool $t missing: $(printf '%s' "$mcp_out" | tail -c 300)"; fi
done
if [[ $mcp_out == *"Settings → Cloud sandboxes"* ]]; then pass "mcp without the hub explains how to enable it"; else fail "mcp not-configured message"; fi
check "the image marks sandboxes as served through the hub" test -f /usr/local/share/t3m/features/sandbox-hub
if [[ ${mcp_out,,} != *boat* && ${mcp_out,,} != *daytona* ]]; then pass "mcp tools don't name the provider"; else fail "mcp tools name the provider"; fi
# Sandboxes are on when hub.json lists the hub's sandbox module.
mkdir mcphome && echo '{"url":"http://mcp-hub:8318","token":"smoke-token","modules":["sandbox"]}' >mcp.json
# An environment that had the Daytona integration: its entry must go.
echo '{"mcpServers":{"daytona":{"type":"stdio","command":"x","args":[],"env":{}}}}' >mcphome/.claude.json
# configure-agents.sh turns Gemini CLI's folder trust off; untrusted, it lists servers as disabled.
mkdir -p mcphome/.gemini && echo '{"security":{"folderTrust":{"enabled":false}}}' >mcphome/.gemini/settings.json
# shellcheck disable=SC2016 # expanded by the inner shell
expect "configure-mcp registers with Claude Code" '"sandbox"' bash -c \
  'HOME=$PWD/mcphome T3M_HUB_CONFIG=$PWD/mcp.json /usr/local/lib/t3m/configure-mcp.sh >/dev/null && jq -c .mcpServers mcphome/.claude.json'
expect "configure-mcp removes the old daytona entry" 'false' jq '.mcpServers | has("daytona")' mcphome/.claude.json
expect "configure-mcp registers with Codex" '[mcp_servers.sandbox]' cat mcphome/.codex/config.toml
# shellcheck disable=SC2016 # expanded by the inner shell
expect "codex mcp list has it enabled" 'enabled' bash -c 'HOME=$PWD/mcphome timeout 60 codex mcp list 2>/dev/null | grep "^sandbox "'
# shellcheck disable=SC2016 # expanded by the inner shell
expect "claude mcp list connects to it" 'sandbox: ' bash -c 'cd mcphome && HOME=$PWD timeout 60 claude mcp list 2>&1 | grep Connected'
expect "configure-mcp registers with Gemini CLI" '"sandbox"' jq -c '.mcpServers | keys' mcphome/.gemini/settings.json
# shellcheck disable=SC2016 # expanded by the inner shell
expect "gemini mcp list connects to it" 'sandbox: ' bash -c 'cd mcphome && HOME=$PWD timeout 60 gemini mcp list 2>&1 | grep Connected'

echo "== Gemini CLI models"
# configure-agents.sh hides Gemini CLI's own models (the pool serves none of
# them) and lists the pool's. With no proxy only the pinned model is left; any
# other is one a newer Gemini CLI added: hide it in configure-agents.sh too.
mkdir -p gemhome/proj
# shellcheck disable=SC2016 # expanded by the inner shell
expect "Gemini CLI lists no models of its own" '["gemini-3.8-flash-high"]' bash -c '
  export HOME=$PWD/gemhome GEMINI_API_KEY=smoke GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:9
  env -u T3M_DASHBOARD_URL -u T3CODE_HOME PROXY_URL=$GOOGLE_GEMINI_BASE_URL PROXY_KEY=smoke \
    /usr/local/lib/t3m/configure-agents.sh >/dev/null 2>&1
  cd gemhome/proj && timeout 60 gemini --list-models --output-format json |
    jq -c "[.. | objects | select(has(\"modelId\")) | .modelId]"'

echo "== MCP hub modules (ptero)"
echo '{"url":"http://mcp-hub:8318","token":"smoke-token","modules":["ptero","sandbox"]}' >hub.json
# shellcheck disable=SC2016 # expanded by the inner shell
expect "configure-mcp registers ptero with Claude Code" 'http://mcp-hub:8318/mcp/ptero' bash -c \
  'HOME=$PWD/mcphome T3M_HUB_CONFIG=$PWD/hub.json /usr/local/lib/t3m/configure-mcp.sh >/dev/null && jq -r .mcpServers.ptero.url mcphome/.claude.json'
expect "sandbox stays registered next to ptero" '"sandbox"' jq -c '.mcpServers | keys' mcphome/.claude.json
expect "configure-mcp registers ptero with Codex" '[mcp_servers.ptero]' cat mcphome/.codex/config.toml
expect "configure-mcp registers ptero with Gemini CLI" 'http://mcp-hub:8318/mcp/ptero' jq -r .mcpServers.ptero.httpUrl mcphome/.gemini/settings.json
# shellcheck disable=SC2016 # expanded by the inner shell
expect "codex mcp list has ptero enabled" 'enabled' bash -c 'HOME=$PWD/mcphome timeout 60 codex mcp list 2>/dev/null | grep "^ptero "'
echo '{"url":"http://mcp-hub:8318","token":"smoke-token","modules":["sandbox"]}' >hub.json
# shellcheck disable=SC2016 # expanded by the inner shell
expect "ptero is removed when the environment is opted out" '["sandbox"]' bash -c \
  'HOME=$PWD/mcphome T3M_HUB_CONFIG=$PWD/hub.json /usr/local/lib/t3m/configure-mcp.sh >/dev/null && jq -c ".mcpServers | keys" mcphome/.claude.json'
check "PTERO.md is installed" test -s /usr/local/share/t3m/PTERO.md
check "CODEMAP.md is installed" test -s /usr/local/share/t3m/CODEMAP.md
check "the ptero-servers skill is installed in the image" test -s /usr/local/share/t3m/skills/ptero-servers/SKILL.md
skillhome="$PWD/skillhome"
mkdir -p "$skillhome"
guidance() { HOME="$skillhome" T3M_HUB_CONFIG="$PWD/hub.json" /usr/local/lib/t3m/agent-guidance.sh >/dev/null; }
echo '{"url":"http://mcp-hub:8318","token":"smoke-token","modules":["ptero"]}' >hub.json
guidance
check "ptero skill installed for Claude Code" test -s "$skillhome/.claude/skills/ptero-servers/SKILL.md"
check "ptero skill installed for Codex" test -s "$skillhome/.codex/skills/ptero-servers/SKILL.md"
check "ptero skill installed for Gemini CLI" test -s "$skillhome/.gemini/skills/ptero-servers/SKILL.md"
check "GEMINI.md gets the managed blocks" grep -q '^<!-- >>> t3-manager tools' "$skillhome/.gemini/GEMINI.md"
check "ptero skill has its references" test -s "$skillhome/.codex/skills/ptero-servers/reference/tools.md"
echo '{"url":"http://mcp-hub:8318","token":"smoke-token","modules":[]}' >hub.json
guidance
check "ptero skill removed when opted out" test ! -e "$skillhome/.claude/skills/ptero-servers"
mkdir -p "$skillhome/.codex/skills/ptero-servers" && echo mine >"$skillhome/.codex/skills/ptero-servers/SKILL.md"
guidance
expect "a user's own skill folder is kept" 'mine' cat "$skillhome/.codex/skills/ptero-servers/SKILL.md"

echo "== CLIs"
for c in git git-lfs gh glab gt lazygit delta jq yq rg fd fzf bat eza tree http tmux direnv \
  watchexec entr hyperfine just task protoc buf shellcheck shfmt hadolint actionlint taplo \
  yamllint prettier eslint tsc tsx sqlite3 psql mariadb redis-cli mongosh nvim cmake ninja \
  meson ccache mold gdb lldb valgrind clang clangd clang-format clang-tidy gcc make composer \
  uv pipx poetry pdm hatch ruff black pre-commit ipython pnpm yarn bun deno mvn gradle kotlinc \
  gopls goimports dlv golangci-lint staticcheck air cargo-nextest cargo-binstall sccache chromium; do
  if command -v "$c" >/dev/null; then pass "$c"; else fail "$c not found"; fi
done
check "docker is absent" bash -c '! command -v docker'

echo "== Every preinstalled version is selectable"
while read -r v; do
  expect "node $v" "v$v" mise exec "node@$v" -- node --version
done < <(jq -r '.languages[] | select(.name == "Node.js") | .versions[]' "$json")
while read -r v; do
  minor=$(echo "$v" | cut -d. -f1-2)
  expect "python$minor" "Python $v" "python$minor" --version
done < <(jq -r '.languages[] | select(.name == "Python") | .versions[]' "$json")
while read -r v; do
  check "java $v" mise exec "java@$v" -- java -version
done < <(jq -r '.languages[] | select(.name | startswith("Java")) | .versions[]' "$json")
while read -r v; do
  expect "go $v" "go$v" mise exec "go@$v" -- go version
done < <(jq -r '.languages[] | select(.name == "Go") | .versions[]' "$json")
while read -r v; do
  expect "ruby $v" "ruby $v" mise exec "ruby@$v" -- ruby --version
done < <(jq -r '.languages[] | select(.name == "Ruby") | .versions[]' "$json")
while read -r t _; do
  check "rust $t" rustup run "$t" rustc --version
done < <(jq -r '.languages[] | select(.name == "Rust") | .versions[]' "$json")
while read -r v; do
  expect "php$v" "PHP $v" "php$v" --version
done < <(jq -r '.languages[] | select(.name == "PHP") | .versions[]' "$json")

echo "== Version files switch versions"
node_alt=$(jq -r '.languages[] | select(.name == "Node.js") | .versions[1] // .versions[0]' "$json")
mkdir nvmrc && echo "$node_alt" >nvmrc/.nvmrc
expect ".nvmrc -> node $node_alt" "v$node_alt" bash -c 'cd nvmrc && node --version'
py_alt=$(jq -r '.languages[] | select(.name == "Python") | .versions[1] // .versions[0]' "$json")
mkdir pyver && echo "$py_alt" | cut -d. -f1-2 >pyver/.python-version
expect ".python-version -> python $py_alt" "Python $py_alt" bash -c 'cd pyver && python --version'
check "switched node keeps t3 working" bash -c 'cd nvmrc && t3 --version'
check "switched node keeps claude working" bash -c 'cd nvmrc && claude --version'
check "switched node keeps gemini working" bash -c 'cd nvmrc && gemini --version'

echo "== Hello world builds"
cat >hello.c <<'C'
#include <stdio.h>
int main(void) { puts("hello"); return 0; }
C
expect "gcc" hello bash -c 'gcc hello.c -o hello-gcc && ./hello-gcc'
expect "clang" hello bash -c 'clang hello.c -o hello-clang && ./hello-clang'
expect "node" hello node -e 'console.log("hello")'
expect "typescript" hello bash -c 'echo "const s: string = \"hello\"; console.log(s)" > h.ts && tsx h.ts'
expect "python venv + pip" hello bash -c 'python -m venv venv && venv/bin/python -c "print(\"hello\")"'
expect "uv" hello bash -c 'uv run --no-project python -c "print(\"hello\")"'
mkdir -p java && cat >java/Hello.java <<'J'
public class Hello { public static void main(String[] a) { System.out.println("hello"); } }
J
expect "javac" hello bash -c 'cd java && javac Hello.java && java Hello'
mkdir -p gohello && cat >gohello/main.go <<'G'
package main

import "fmt"

func main() { fmt.Println("hello") }
G
expect "go build" hello bash -c 'cd gohello && go mod init example.com/hello >/dev/null 2>&1 && go build -o h . && ./h'
expect "cargo build" "Hello, world!" bash -c 'cargo new --quiet rusthello && cd rusthello && cargo run --quiet --offline'
toolchains=$(rustup toolchain list)
if [[ $toolchains == *nightly* ]]; then
  expect "cargo +nightly" "nightly" bash -c 'cd rusthello && cargo +nightly --version'
fi
expect "ruby" hello ruby -e 'puts "hello"'
expect "php" hello php -r 'echo "hello\n";'
expect "bun" hello bun -e 'console.log("hello")'
expect "deno" hello deno eval 'console.log("hello")'
# shellcheck disable=SC2016 # expanded by the inner shell
check "global npm install works (dev owns the toolchain)" bash -c 'touch "$(npm root -g)/.t3m-write-test" && rm "$(npm root -g)/.t3m-write-test"'

if [ "${SMOKE_NETWORK:-0}" = 1 ]; then
  echo "== On-demand installs (network)"
  expect "mise use node@20 installs into ~/" "v20." bash -c 'mkdir od && cd od && mise use node@20 >/dev/null 2>&1 && node --version'
  check "it lives in the home volume" test -d "$HOME/.local/share/mise/installs/node"
  expect "npm install" "added" bash -c 'mkdir npmp && cd npmp && npm init -y >/dev/null && npm install --no-fund --no-audit left-pad'
  expect "pip install" "Successfully installed" bash -c 'venv/bin/pip install six'
fi

rm -rf "$work"
echo
if [ "$fails" -gt 0 ]; then
  echo "$fails check(s) failed"
  exit 1
fi
echo "all checks passed"
