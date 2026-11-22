import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import { sendJson } from "../transfers.js";
import { forward, requestUrl, stripHopHeaders } from "./http.js";

export interface GatewayOptions {
  kind: "proxy" | "dashboard";
  upstream: string;
  log?: (message: string) => void;
}

export function createGateway(opts: GatewayOptions): Server {
  const base = new URL(opts.upstream);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) throw new Error("invalid gateway upstream");
  const allowed = (pathname: string) => opts.kind === "dashboard" ? pathname.startsWith("/api/env/") :
    ["/v1/", "/v1beta/", "/backend-api/codex/", "/openai/v1/"].some((prefix) => pathname.startsWith(prefix));
  function target(req: IncomingMessage): URL | undefined {
    try {
      const url = requestUrl(req);
      return allowed(url.pathname) ? new URL(url.pathname + url.search, base.origin) : undefined;
    } catch { return undefined; }
  }
  function headers(req: IncomingMessage) {
    const out = stripHopHeaders(req.headers);
    out.host = base.host;
    // Incoming XFF is untrusted on these environment-facing listeners.
    out["x-forwarded-for"] = req.socket.remoteAddress ?? "";
    return out;
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = target(req);
    if (!url) {
      req.resume();
      return sendJson(res, opts.kind === "proxy" ? 403 : 404, { error: "not available from environments" });
    }
    void forward(req, res, url, headers(req)).catch(() => {
      req.resume();
      opts.log?.("gateway upstream request failed");
      if (!res.headersSent) sendJson(res, 502, { error: "upstream unavailable" });
      else res.destroy();
    });
  });
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("upgrade", (req, socket, head) => {
    const url = target(req);
    if (!url || opts.kind !== "proxy") {
      socket.end(`HTTP/1.1 ${opts.kind === "proxy" ? "403 Forbidden" : "404 Not Found"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const out = headers(req);
    out.connection = "Upgrade";
    out.upgrade = req.headers.upgrade;
    const upstream = (url.protocol === "https:" ? https : http).request(url, { method: req.method, headers: out });
    upstream.on("upgrade", (reply, peer, upstreamHead) => {
      const responseHeaders = stripHopHeaders(reply.headers);
      responseHeaders.connection = "Upgrade";
      responseHeaders.upgrade = reply.headers.upgrade;
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(responseHeaders).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) peer.write(head);
      peer.on("error", () => socket.destroy());
      socket.on("error", () => peer.destroy());
      socket.on("close", () => peer.destroy());
      peer.on("close", () => socket.destroy());
      peer.pipe(socket).pipe(peer);
    });
    upstream.on("response", (reply) => { reply.resume(); socket.end(`HTTP/1.1 ${reply.statusCode ?? 502} Upstream Response\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.end();
  });
  // server.closeAllConnections excludes upgraded connections.
  const closeAll = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => { closeAll(); for (const socket of sockets) socket.destroy(); };
  server.requestTimeout = 0;
  return server;
}

export async function startGateways(env: NodeJS.ProcessEnv, host: string, log: (message: string) => void): Promise<Server[]> {
  const servers: Server[] = [];
  try {
    for (const [kind, prefix, port, upstream] of [
      ["proxy", "GATEWAY_PROXY", 8317, "http://proxy-control:8317"],
      ["dashboard", "GATEWAY_DASHBOARD", 8080, "http://dashboard-control:8081"],
    ] as const) {
      const selected = Number(env[`${prefix}_PORT`]?.trim() || port);
      if (selected === 0) continue;
      if (!Number.isInteger(selected) || selected < 1 || selected > 65535) throw new Error(`invalid ${prefix}_PORT`);
      const server = createGateway({ kind, upstream: env[`${prefix}_UPSTREAM`]?.trim() || upstream, log });
      servers.push(server);
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(selected, host, resolve); });
      log(`${kind} gateway listening on ${host}:${selected}`);
    }
    return servers;
  } catch (error) {
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    throw error;
  }
}
