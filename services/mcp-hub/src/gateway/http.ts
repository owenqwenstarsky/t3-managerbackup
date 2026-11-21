import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

export function stripHopHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const blocked = new Set([...HOP, ...(headers.connection ?? "").toLowerCase().split(",").map((x) => x.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !blocked.has(k.toLowerCase())));
}

/** Reject ambiguous paths before URL normalization or an upstream's second decoding. */
export function requestUrl(req: IncomingMessage): URL {
  const raw = req.url ?? "/";
  if (!raw.startsWith("/") || raw.startsWith("//")) throw new Error("invalid path");
  for (const segment of raw.split("?")[0]!.split("/")) {
    const decoded = decodeURIComponent(segment);
    if (decoded === "." || decoded === ".." || /[\\/\x00-\x20%?#]/.test(decoded)) throw new Error("invalid path");
  }
  return new URL(raw, "http://hub");
}

/** No redirect following: credentials are only ever sent to the configured origin. */
export function forward(req: IncomingMessage, res: ServerResponse, target: URL, headers: OutgoingHttpHeaders, body: Readable = req): Promise<number> {
  return new Promise((resolve, reject) => {
    const upstream = (target.protocol === "https:" ? https : http).request(target, { method: req.method, headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, stripHopHeaders(reply.headers));
      reply.on("error", (error) => { res.destroy(); reject(error); });
      reply.pipe(res);
      res.once("finish", () => resolve(reply.statusCode ?? 502));
    });
    upstream.once("error", reject);
    body.once("error", (error) => upstream.destroy(error));
    req.once("aborted", () => upstream.destroy(new Error("client aborted")));
    res.once("close", () => {
      if (!res.writableFinished) { upstream.destroy(); reject(new Error("client disconnected")); }
    });
    body.pipe(upstream);
  });
}
