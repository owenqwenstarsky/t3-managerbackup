#!/bin/bash
# T3 environment entrypoint (runs as root under tini).
#
# 1. Starts tailscaled in userspace mode (no /dev/net/tun or NET_ADMIN needed).
# 2. Joins the tailnet with /etc/t3m/ts_authkey if present (deleted once joined),
#    otherwise waits for an interactive login whose URL the dashboard shows.
# 3. Publishes T3 over Tailscale Serve HTTPS once logged in, and turns on
#    Tailscale SSH so T3's "Open in VS Code" has an SSH route (the tailnet
#    policy's ssh rules decide who may use it).
# 4. Points Claude Code and Codex at the model proxy, tells them which tools
#    are installed (/usr/local/share/t3m/TOOLS.md) and registers the MCP
#    servers enabled in the dashboard (cloud sandboxes).
# 5. Runs `t3 serve` as the dev user on loopback.
set -euo pipefail

log() { echo "t3-env: $*"; }

TS_SOCKET=/var/run/tailscale/tailscaled.sock
TS_HOSTNAME="${TS_HOSTNAME:-$(hostname)}"
T3_PORT="${T3_PORT:-3773}"
DEV_HOME=/home/dev

mkdir -p /var/lib/tailscale /var/run/tailscale
# T3 starts in ~/workspace (below); recreate it if someone deleted it, or the
# `cd` under `set -e` would stop the container on every start.
mkdir -p "$DEV_HOME/workspace"
chown dev:dev "$DEV_HOME" "$DEV_HOME/workspace" 2>/dev/null || true

# --- Tailscale -------------------------------------------------------------
tailscaled --tun=userspace-networking --statedir=/var/lib/tailscale \
  --socket="$TS_SOCKET" --port=0 >/var/log/tailscaled.log 2>&1 &

for _ in $(seq 1 50); do
  tailscale --socket="$TS_SOCKET" status --json >/dev/null 2>&1 && break
  # status exits non-zero while logged out but still answers; check the socket
  [ -S "$TS_SOCKET" ] && tailscale --socket="$TS_SOCKET" version >/dev/null 2>&1 && break
  sleep 0.2
done

backend_state() {
  # Never fail: this runs in command substitutions under `set -e`. One line
  # only: with pipefail, a non-zero `status` after jq printed the state would
  # otherwise append a second "Unknown" line and never compare equal.
  local s
  s="$(tailscale --socket="$TS_SOCKET" status --json 2>/dev/null | jq -r '.BackendState // empty' 2>/dev/null)" || true
  echo "${s:-Unknown}"
}

up_args=(--socket="$TS_SOCKET" up --hostname="$TS_HOSTNAME" --accept-dns=false)
[ -n "${TS_EXTRA_ARGS:-}" ] && read -r -a extra <<<"$TS_EXTRA_ARGS" && up_args+=("${extra[@]}")

state="$(backend_state)"
if [ "$state" != "Running" ]; then
  if [ -s /etc/t3m/ts_authkey ]; then
    log "joining tailnet as ${TS_HOSTNAME}"
    if tailscale "${up_args[@]}" --auth-key="file:/etc/t3m/ts_authkey" --timeout=90s; then
      log "joined tailnet"
    else
      log "tailscale up with the auth key failed; falling back to interactive login"
      tailscale "${up_args[@]}" >/var/log/tailscale-up.log 2>&1 &
    fi
  else
    log "no auth key; waiting for interactive tailnet login (see the dashboard)"
    tailscale "${up_args[@]}" >/var/log/tailscale-up.log 2>&1 &
  fi
fi
# Publish T3 over HTTPS as soon as the node is running.
(
  for _ in $(seq 1 1800); do
    if [ "$(backend_state)" = "Running" ]; then
      # The key is only needed to join; node state persists in /var/lib/tailscale.
      # Kept until the join succeeds so a transient failure can retry on restart.
      rm -f /etc/t3m/ts_authkey
      if tailscale --socket="$TS_SOCKET" serve --bg --https=443 "http://127.0.0.1:${T3_PORT}" >/var/log/tailscale-serve.log 2>&1; then
        log "serving https://$(tailscale --socket="$TS_SOCKET" status --json 2>/dev/null | jq -r '.Self.DNSName' | sed 's/\.$//' || true)/"
      else
        log "tailscale serve failed (is HTTPS enabled for the tailnet?): $(tail -n 3 /var/log/tailscale-serve.log)"
      fi
      # Tailscale SSH: T3 Code only offers "Open in VS Code" (a vscode-remote
      # ssh link to this node's MagicDNS name) when RunSSH is on. `set`, not
      # `up --ssh`: existing nodes skip `up` because their state persists.
      if tailscale --socket="$TS_SOCKET" set --ssh >/var/log/tailscale-ssh.log 2>&1; then
        log "Tailscale SSH on (Open in VS Code connects as dev over the tailnet)"
      else
        log "couldn't turn on Tailscale SSH: $(tail -n 3 /var/log/tailscale-ssh.log)"
      fi
      exit 0
    fi
    sleep 2
  done
) &

# --- Agents ------------------------------------------------------------------
PROXY_KEY=""
[ -s /etc/t3m/proxy_key ] && PROXY_KEY="$(cat /etc/t3m/proxy_key)"
if [ -n "${PROXY_URL:-}" ] && [ -n "$PROXY_KEY" ]; then
  HOME="$DEV_HOME" PROXY_URL="$PROXY_URL" PROXY_KEY="$PROXY_KEY" \
    T3M_DASHBOARD_URL="${T3M_DASHBOARD_URL:-}" T3CODE_HOME="$T3CODE_HOME" \
    setpriv --reuid=dev --regid=dev --init-groups \
    /usr/local/lib/t3m/configure-agents.sh || log "couldn't point the agents at the proxy"
else
  log "no proxy configured; Claude Code, Codex and Gemini CLI need their own login"
fi
# Global skills: the dashboard writes a new generation per change (it can't
# delete files in a stopped container); keep only the current one.
skills_dir=/etc/t3m-agent/skills
if [ -r "$skills_dir/current" ]; then
  gen="$(tr -dc 'a-zA-Z0-9' <"$skills_dir/current")"
  if [ -n "$gen" ]; then
    find "$skills_dir" -mindepth 1 -maxdepth 1 -type d ! -name "$gen" -exec rm -rf {} + || true
  fi
fi
setpriv --reuid=dev --regid=dev --init-groups env HOME="$DEV_HOME" \
  /usr/local/lib/t3m/agent-guidance.sh || log "couldn't write the tools list for the agents"
# MCP servers (Settings → Cloud sandboxes, and the MCP hub's modules such as
# Settings → Pterodactyl). After configure-agents.sh, which rewrites
# ~/.codex/config.toml.
setpriv --reuid=dev --regid=dev --init-groups env HOME="$DEV_HOME" \
  /usr/local/lib/t3m/configure-mcp.sh || log "couldn't register the MCP servers for the agents"

# --- Gitea CLI ---------------------------------------------------------------
# The dashboard writes the Gitea servers and a login script (Settings > Gitea
# CLI); log gt in to them. Retried a few times in case the network is slow to
# come up. Output, without tokens, goes to /var/log/t3m-gitea.log.
if [ -r /etc/t3m-gitea/sync ]; then
  (
    for attempt in 1 2 3; do
      status=0
      out="$(setpriv --reuid=dev --regid=dev --init-groups env HOME="$DEV_HOME" sh /etc/t3m-gitea/sync 2>&1)" || status=$?
      printf '%s attempt %s (exit %s)\n%s\n' "$(date -Is)" "$attempt" "$status" "$out" >>/var/log/t3m-gitea.log
      if [ "$status" -eq 0 ] && ! grep -q '^fail ' <<<"$out"; then exit 0; fi
      if [ "$attempt" -lt 3 ]; then sleep 20; fi
    done
    log "gt couldn't log in to every Gitea server; see /var/log/t3m-gitea.log"
  ) &
fi

# --- T3 Code -----------------------------------------------------------------
log "starting T3 Code on 127.0.0.1:${T3_PORT}"
cd "$DEV_HOME/workspace"
# PATH comes from the image: dev's own installs, then mise shims (Node,
# Python, Java, Go, Ruby, ...), rustup, then the system. T3, claude, codex and
# gemini are wrappers in /usr/local/bin that run on their own pinned Node.
# Gemini CLI (T3 Code's "Gemini" provider) uses the proxy through the Gemini
# API variables; without a proxy it keeps whatever login the user set up.
gemini_env=()
if [ -n "${PROXY_URL:-}" ] && [ -n "$PROXY_KEY" ]; then
  gemini_env=(GEMINI_API_KEY="$PROXY_KEY" GOOGLE_GEMINI_BASE_URL="${PROXY_URL%/}")
fi
T3PROXY_API_KEY="$PROXY_KEY" exec setpriv --reuid=dev --regid=dev --init-groups env \
  HOME="$DEV_HOME" USER=dev LOGNAME=dev SHELL=/bin/bash \
  PATH="$PATH" "${gemini_env[@]}" \
  T3CODE_HOME="$T3CODE_HOME" T3CODE_NO_BROWSER=1 \
  t3 serve --host 127.0.0.1 --port "$T3_PORT" --no-browser
