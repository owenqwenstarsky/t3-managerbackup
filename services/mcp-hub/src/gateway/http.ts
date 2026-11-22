import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import https from "node:https";
import net, { type Socket } from "node:net";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";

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

/**
 * Connect errors that mean nothing is listening yet: the upstream container is
 * stopping, being recreated (its name doesn't resolve) or starting.
 */
const NOT_LISTENING = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"]);
const ATTEMPT_TIMEOUT_MS = 3_000;

function connectOnce(target: URL, timeoutMs: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const secure = target.protocol === "https:";
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const port = Number(target.port || (secure ? 443 : 80));
    const socket: Socket = secure ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host }) : net.connect({ host, port });
    const ready = secure ? "secureConnect" : "connect";
    const settle = (error?: Error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.off("error", settle);
      socket.off(ready, onReady);
      if (!error) return resolve(socket);
      socket.destroy();
      reject(error);
    };
    const onReady = () => settle();
    const onAbort = () => settle(Object.assign(new Error("client aborted"), { code: "ABORT_ERR" }));
    const timer = setTimeout(() => settle(Object.assign(new Error("connect timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    socket.once(ready, onReady);
    socket.once("error", settle);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Opens a connection to `target`, trying again for up to `waitMs` while
 * nothing listens there. Nothing has been sent at that point, so trying again
 * can't repeat a request. Other errors, and the client leaving, end it at once.
 */
export async function connectWithRetry(target: URL, waitMs: number, signal: AbortSignal, onWait?: () => void): Promise<Socket> {
  const until = Date.now() + waitMs;
  let delay = 100;
  for (let attempt = 0; ; attempt++) {
    try {
      return await connectOnce(target, Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, until - Date.now())), signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (signal.aborted || !NOT_LISTENING.has(code) || Date.now() + delay >= until) throw error;
      if (attempt === 0) onWait?.();
      await sleep(delay, undefined, { signal });
      delay = Math.min(delay * 2, 1_000);
    }
  }
}

export interface ForwardOptions {
  /** How long to keep trying to connect while nothing listens upstream (a restart). 0 fails at once. */
  waitMs?: number;
  /** Called once when a request starts waiting for the upstream. */
  onWait?: () => void;
}

/** No redirect following: credentials are only ever sent to the configured origin. */
export async function forward(req: IncomingMessage, res: ServerResponse, target: URL, headers: OutgoingHttpHeaders, body: Readable = req, opts: ForwardOptions = {}): Promise<number> {
  let connected: Socket | undefined;
  if (opts.waitMs) {
    const left = new AbortController();
    const onClose = () => left.abort();
    res.once("close", onClose);
    try { connected = await connectWithRetry(target, opts.waitMs, left.signal, opts.onWait); }
    finally { res.off("close", onClose); }
    if (left.signal.aborted) { connected.destroy(); throw new Error("client disconnected"); }
  }
  return new Promise((resolve, reject) => {
    const options: http.RequestOptions = { method: req.method, headers, ...(connected ? { createConnection: () => connected } : {}) };
    const upstream = (target.protocol === "https:" ? https : http).request(target, options, (reply) => {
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
