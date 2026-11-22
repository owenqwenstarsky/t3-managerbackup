# T3 Manager MCP hub. Build context: services/mcp-hub.
FROM tailscale/tailscale:stable AS tailscale

FROM node:24-bookworm-slim AS build
# Broker integration tests run a real local git http-backend.
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run typecheck && npm test && npm run build

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /var/lib/tailscale /var/run/tailscale \
    && chown node:node /data /var/lib/tailscale /var/run/tailscale
# Userspace Tailscale (no TUN, no NET_ADMIN) so the hub can reach tailnet-only
# panels and Wings nodes; see docker-entrypoint.sh.
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscale
COPY --from=tailscale /usr/local/bin/tailscaled /usr/local/bin/tailscaled
COPY --from=build /src/dist/server.mjs /app/server.mjs
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/t3m-mcp-hub-entrypoint
USER node
ENV NODE_ENV=production DATA_DIR=/data AGENT_PORT=8318 ADMIN_PORT=8319
EXPOSE 8080 8317 8318 8319
VOLUME ["/data", "/var/lib/tailscale"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD ["node", "-e", "const port = Number(process.env.AGENT_PORT?.trim() || 8318); fetch(`http://127.0.0.1:${port}/healthz`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/t3m-mcp-hub-entrypoint"]
