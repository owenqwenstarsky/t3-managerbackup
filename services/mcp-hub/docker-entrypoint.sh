#!/bin/sh
# Joins the MCP hub to the tailnet (userspace mode, outbound only) so it can
# reach a Pterodactyl panel and Wings nodes that are only on the tailnet, then
# starts the hub (at most 45 s later, inside the dashboard's minute of state-push
# retries). tailscaled exposes a local HTTP proxy, and Node sends its
# outbound fetch and WebSocket traffic through it (NODE_USE_ENV_PROXY). The
# proxy dials tailnet addresses and MagicDNS names over the tailnet and
# everything else over the host's normal network.
#
# The node runs with --shields-up: nothing on the tailnet can connect to the
# hub. Environments still reach it only on t3-net.
#
# Set MCP_HUB_TAILSCALE=false to skip Tailscale.
set -eu

SOCK=/var/run/tailscale/tailscaled.sock
TS_HOSTNAME="${MCP_HUB_HOSTNAME:-t3-mcp-hub}"
PROXY_ADDR=127.0.0.1:1055
ts_authkey="${TS_AUTHKEY:-}"
unset TS_AUTHKEY
log() { echo "[mcp-hub] $*" >&2; }

ts_state() {
  tailscale --socket="$SOCK" status --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { process.stdout.write(JSON.parse(s).BackendState || ""); } catch { }
    });' || true
}

if [ "${MCP_HUB_TAILSCALE:-true}" != "false" ]; then
  tailscaled --tun=userspace-networking --statedir=/var/lib/tailscale --socket="$SOCK" --port=0 \
    --outbound-http-proxy-listen="$PROXY_ADDR" >/var/lib/tailscale/tailscaled.log 2>&1 &
  i=0
  while [ ! -S "$SOCK" ] && [ $i -lt 50 ]; do sleep 0.2; i=$((i + 1)); done

  if [ "$(ts_state)" != "Running" ]; then
    if [ -n "$ts_authkey" ]; then
      keyfile=
      case "$ts_authkey" in
        file:*) keyarg="$ts_authkey" ;;
        *)
          keyfile="$(mktemp)"
          trap 'rm -f -- "$keyfile"' EXIT
          printf '%s\n' "$ts_authkey" >"$keyfile"
          keyarg="file:$keyfile"
          ;;
      esac
      tailscale --socket="$SOCK" up --hostname="$TS_HOSTNAME" --shields-up --accept-dns=true \
        --auth-key="$keyarg" --timeout=45s \
        || log "tailscale up failed; see /var/lib/tailscale/tailscaled.log"
      if [ -n "$keyfile" ]; then
        rm -f -- "$keyfile"
        trap - EXIT
      fi
    else
      log "TS_AUTHKEY not set; log the hub in to Tailscale with the URL below, then restart it."
      tailscale --socket="$SOCK" up --hostname="$TS_HOSTNAME" --shields-up --accept-dns=true &
    fi
  else
    # Already logged in (state kept in the volume): make sure the settings hold.
    tailscale --socket="$SOCK" set --shields-up --accept-dns=true --hostname="$TS_HOSTNAME" || true
  fi

  if [ "$(ts_state)" = "Running" ]; then
    proxy="http://$PROXY_ADDR"
    export HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" http_proxy="$proxy" https_proxy="$proxy"
    # Local and t3-net names never go through the tailnet proxy.
    no_proxy="localhost,127.0.0.1,::1,mcp-hub,dashboard,proxy${MCP_HUB_NO_PROXY:+,$MCP_HUB_NO_PROXY}"
    export NO_PROXY="$no_proxy" no_proxy="$no_proxy"
    export NODE_USE_ENV_PROXY=1
    log "on the tailnet as $TS_HOSTNAME; outbound traffic goes through Tailscale"
  else
    log "not on the tailnet; outbound traffic uses the host's network only"
  fi
fi

exec node /app/server.mjs
