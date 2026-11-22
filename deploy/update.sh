#!/usr/bin/env bash
# Updates the T3 Manager stack without taking it down. Run from anywhere, after
# `git pull`:
#
#   deploy/update.sh                      build everything, then swap what changed
#   deploy/update.sh dashboard            only these services
#   deploy/update.sh proxy mcp-hub
#
# Never `docker compose down` to update. That stops the model proxy, the
# environments' gateway (mcp-hub) and the dashboard for the whole build, and
# every environment loses its models. Instead:
#
#  1. Build every image first. The running stack keeps serving while it builds.
#  2. Recreate only the services whose image or config changed, one at a time,
#     waiting for each to be healthy before the next. An unchanged service is
#     left alone.
#
# While the proxy or the dashboard restarts, the gateway holds environments'
# requests (GATEWAY_WAIT_SECONDS, 60 s by default) and /api/v1/cpa holds API
# callers' requests, so they see a pause instead of an error. Model streams
# that are open when the proxy stops are still cut: upstream CLIProxyAPI
# closes them without draining.
set -euo pipefail
cd "$(dirname "$0")"

# Dependencies first. mcp-hub is recreated while the dashboard still runs, so
# the dashboard reattaches it to environment networks within seconds; the
# dashboard is last, and environments don't need it to reach models.
ORDER=(docker-guard postgres proxy mcp-hub dashboard)
WAIT_TIMEOUT="${UPDATE_WAIT_TIMEOUT:-300}"

known() { local s; for s in "${ORDER[@]}" t3-env-image; do [ "$s" = "$1" ] && return 0; done; return 1; }

if [ "$#" -gt 0 ]; then
  for s in "$@"; do known "$s" || { echo "update.sh: unknown service $s (one of: ${ORDER[*]} t3-env-image)" >&2; exit 2; }; done
  selected=("$@")
else
  selected=("${ORDER[@]}" t3-env-image)
fi
wants() { local s; for s in "${selected[@]}"; do [ "$s" = "$1" ] && return 0; done; return 1; }

if ! docker compose version >/dev/null 2>&1; then
  echo "update.sh: needs Docker Compose v2 (docker compose)" >&2
  exit 1
fi

# Images built from this repo (postgres is pulled, not built, and is left
# alone unless its config changed).
build=()
for s in "${selected[@]}"; do [ "$s" != postgres ] && build+=("$s"); done
if [ "${#build[@]}" -gt 0 ]; then
  echo "==> Building ${build[*]} (the running stack keeps serving)"
  docker compose build "${build[@]}"
fi

for s in "${ORDER[@]}"; do
  wants "$s" || continue
  before="$(docker compose ps -q "$s" 2>/dev/null || true)"
  echo "==> $s"
  docker compose up -d --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" "$s"
  after="$(docker compose ps -q "$s" 2>/dev/null || true)"
  if [ "$before" = "$after" ]; then echo "    unchanged"; else echo "    recreated and healthy"; fi
done

docker compose ps
if wants t3-env-image; then
  echo
  echo "If t3-env:latest changed, click Update on each environment (Environments page) to move it onto the new image."
fi
