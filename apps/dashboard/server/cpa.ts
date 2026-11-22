/**
 * The developer API's model endpoints: `/api/v1/cpa/openai/*` and
 * `/api/v1/cpa/anthropic/*` forward to the model proxy (CLIProxyAPI) under
 * `/v1/*`, and `/api/v1/cpa/google/*` (the Gemini API, served by the pool's
 * Antigravity accounts) under `/v1beta/*`, with the calling API key's own
 * proxy client key. The proxy then
 * meters, limits and blocks it like any other client key (see meter.ts).
 *
 * Only model-serving routes are allowed through, and the caller's own
 * credentials never reach the proxy. Bodies stream both ways, so SSE works
 * token by token.
 */
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { HttpError } from "./httperror.js";

export const CPA_PROVIDERS = ["openai", "anthropic", "google"] as const;
export type CpaProvider = (typeof CPA_PROVIDERS)[number];

/** Largest request body (images and long contexts). */
export const CPA_MAX_BODY = 32 * 1024 * 1024;

const MODEL_DETAIL = /^models\/[^/]+(\/[^/]+)*$/;
const ROUTES: Record<CpaProvider, { GET: (RegExp | string)[]; POST: (RegExp | string)[] }> = {
  openai: {
    GET: ["models", MODEL_DETAIL],
    POST: ["chat/completions", "completions", "responses", "responses/compact", "images/generations", "images/edits", "audio/speech"],
  },
  anthropic: {
    GET: ["models", MODEL_DETAIL],
    POST: ["messages", "messages/count_tokens"],
  },
  google: {
    GET: ["models", /^models\/[A-Za-z0-9._-]+$/],
    POST: [/^models\/[A-Za-z0-9._-]+:(generateContent|streamGenerateContent|countTokens|embedContent|batchEmbedContents)$/],
  },
};

/** The proxy's API version prefix per provider. */
const PREFIX: Record<CpaProvider, string> = { openai: "v1", anthropic: "v1", google: "v1beta" };

/**
 * The proxy path for a request under `/cpa/<provider>/<rest>`, or null when
 * it isn't an allowed model route. A leading `v1/` is optional.
 */
export function cpaUpstreamPath(provider: string, rest: string, method: string): string | null {
  if (!(CPA_PROVIDERS as readonly string[]).includes(provider)) return null;
  // Encoded separators and dot segments could escape the allowlist after decoding upstream.
  if (/%2f|%5c|%2e|\\|(^|\/)\.\.?(\/|$)|\/\//i.test(rest)) return null;
  const prefix = PREFIX[provider as CpaProvider];
  let path = rest.replace(/^\/+/, "").replace(/\/+$/, "");
  if (path === prefix) path = "";
  else if (path.startsWith(`${prefix}/`)) path = path.slice(prefix.length + 1);
  const routes = ROUTES[provider as CpaProvider];
  const allowed = method === "GET" ? routes.GET : method === "POST" ? routes.POST : [];
  const ok = allowed.some((r) => (typeof r === "string" ? r === path : r.test(path)));
  return ok ? `/${prefix}/${path}` : null;
}

/** Request headers that never go upstream. */
const DROP_REQUEST = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  "expect",
]);
/** Query parameters the proxy reads credentials from. */
const DROP_QUERY = ["key", "auth_token"];
/** Response headers that don't survive re-framing (the body arrives decoded). */
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "trailer", "upgrade", "content-encoding", "content-length", "set-cookie"]);

export function upstreamHeaders(incoming: Headers, proxyKey: string, provider: CpaProvider, upstreamPath: string): Headers {
  const out = new Headers();
  incoming.forEach((value, name) => {
    if (!DROP_REQUEST.has(name.toLowerCase())) out.set(name, value);
  });
  out.set("authorization", `Bearer ${proxyKey}`);
  // Gemini clients send their key this way; the proxy reads either.
  if (provider === "google") out.set("x-goog-api-key", proxyKey);
  // CPA answers /v1/models in Claude's shape only when it sees this header.
  if (provider === "anthropic" && upstreamPath.startsWith("/v1/models") && !out.has("anthropic-version")) out.set("anthropic-version", "2023-06-01");
  return out;
}

export function downstreamHeaders(upstream: Headers): Headers {
  const out = new Headers();
  upstream.forEach((value, name) => {
    if (!DROP_RESPONSE.has(name.toLowerCase())) out.append(name, value);
  });
  out.set("x-accel-buffering", "no");
  return out;
}

/** How long a model request waits for a restarting proxy before it fails with 502. */
export const CPA_PROXY_WAIT_MS = 60_000;

/** Connect errors that mean nothing listens yet: the proxy is stopping, being recreated or starting. */
const NOT_LISTENING = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"]);

function tcpConnect(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => socket.destroy(Object.assign(new Error("connect timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

/**
 * Waits until something accepts connections at `url`, for up to `waitMs`, so
 * a request sent while the proxy is being updated waits instead of failing.
 * Resolves early on other errors and leaves them to the request itself.
 */
export async function waitForUpstream(url: URL, waitMs: number, signal: AbortSignal): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const until = Date.now() + waitMs;
  let delay = 100;
  for (;;) {
    try { return await tcpConnect(host, port, Math.max(1, Math.min(3_000, until - Date.now()))); }
    catch (error) {
      if (!NOT_LISTENING.has((error as NodeJS.ErrnoException).code ?? "") || Date.now() + delay >= until) return;
      await sleep(delay, undefined, { signal });
      delay = Math.min(delay * 2, 1_000);
    }
  }
}

/**
 * Waits for a restarting proxy (see waitForUpstream), turning the caller
 * leaving into a 499. Call it before anything talks to the proxy: the key
 * registration as well as the request.
 */
export async function awaitProxy(proxyUrl: string, waitMs: number, signal: AbortSignal): Promise<void> {
  if (waitMs <= 0) return;
  try { await waitForUpstream(new URL(proxyUrl), waitMs, signal); }
  catch (e) {
    if (signal.aborted) throw new HttpError(499, "The client closed the request");
    throw e;
  }
}

export interface ForwardInput {
  proxyUrl: string;
  proxyKey: string;
  provider: CpaProvider;
  upstreamPath: string;
  req: Request;
  fetch?: typeof fetch;
  /** How long to wait for a proxy that isn't accepting connections (default CPA_PROXY_WAIT_MS; 0 doesn't wait). */
  waitMs?: number;
}

/** Sends the request to the proxy and streams its answer back, status and body unchanged. */
export async function forwardToProxy(input: ForwardInput): Promise<Response> {
  const { req } = input;
  const src = new URL(req.url);
  const url = new URL(input.upstreamPath, input.proxyUrl);
  src.searchParams.forEach((v, k) => {
    if (!DROP_QUERY.includes(k)) url.searchParams.append(k, v);
  });
  const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== null;
  // The body can only be sent once, so wait for the proxy before fetch starts reading it.
  await awaitProxy(input.proxyUrl, input.waitMs ?? CPA_PROXY_WAIT_MS, req.signal);
  let res: Response;
  try {
    res = await (input.fetch ?? fetch)(url, {
      method: req.method,
      headers: upstreamHeaders(req.headers, input.proxyKey, input.provider, input.upstreamPath),
      body: hasBody ? req.body : undefined,
      signal: req.signal,
      redirect: "manual",
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (e) {
    if (req.signal.aborted) throw new HttpError(499, "The client closed the request");
    throw new HttpError(502, `The model proxy couldn't be reached: ${(e as Error).message}`);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: downstreamHeaders(res.headers) });
}

/**
 * Registers proxy client keys with the proxy once per process. Concurrent
 * callers share one registration; a failed one is retried next time.
 */
export class ProxyKeyRegistry {
  private done = new Map<string, Promise<void>>();
  constructor(private readonly register: (key: string, label: string) => Promise<void>) {}

  ensure(key: string, label: string): Promise<void> {
    let p = this.done.get(key);
    if (!p) {
      p = this.register(key, label).catch((e) => {
        this.done.delete(key);
        throw new HttpError(502, `The model proxy didn't accept the key: ${(e as Error).message}`);
      });
      this.done.set(key, p);
    }
    return p;
  }

  forget(key: string): void {
    this.done.delete(key);
  }
}
