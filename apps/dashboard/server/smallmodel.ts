/**
 * The "small model": one fast, cheap model the admin picks (settings.json →
 * smallModel) for quick jobs the dashboard does itself, like refining a card's
 * description. Calls go through the model proxy's OpenAI-compatible chat
 * endpoint, which serves every pool model (Claude, GPT, Gemini) in one shape.
 *
 * Each call uses the caller's own proxy key (modelkeys.ts), so it's charged to
 * them and refused while they're over a usage limit, like the rest of their use.
 *
 * Kept free of the database and settings imports: settings.ts loads the
 * defaults from here.
 */
import { HttpError } from "./httperror.js";

export interface SmallModelSettings {
  /** Model id as the proxy names it ("" = off). */
  model: string;
}

export const DEFAULT_SMALL_MODEL: SmallModelSettings = { model: "" };

export const SMALL_MODEL_LIMITS = {
  model: 200,
  /** Requests one person may have running at once. */
  inFlight: 1,
  /** Requests one person may start per minute. */
  perMinute: 20,
  timeoutMs: 60_000,
};

/** Fills in defaults for settings saved by an older dashboard. */
export function loadSmallModel(stored: Partial<SmallModelSettings> | undefined): SmallModelSettings {
  return { ...DEFAULT_SMALL_MODEL, model: typeof stored?.model === "string" ? stored.model.trim() : "" };
}

export const SMALL_MODEL_OFF = "No small model is set up. An admin can pick one in Settings → Small model.";

export interface SmallModelDeps {
  /** The configured model ("" = off). */
  model(): string;
  /** The model proxy's base URL ("" = no proxy). */
  proxyUrl(): string;
  /** The caller's own proxy key, registered with the proxy. */
  keyFor(userId: string): Promise<string>;
  /** The proxy refused a key as unknown: forget it, so the next call registers it again. */
  rejected?(key: string): void;
  fetch?: typeof fetch;
  now?(): number;
}

export interface SmallRequest {
  userId: string;
  system: string;
  user: string;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface SmallModel {
  enabled(): boolean;
  complete(req: SmallRequest): Promise<{ text: string; model: string }>;
}

/** The error text in a proxy or provider error body, whatever its shape. */
export function errorText(body: unknown): string | undefined {
  if (typeof body === "string") return body.trim().slice(0, 500) || undefined;
  if (!body || typeof body !== "object") return undefined;
  const e = (body as { error?: unknown; message?: unknown }).error ?? (body as { message?: unknown }).message;
  if (typeof e === "string") return e.slice(0, 500);
  if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") return (e as { message: string }).message.slice(0, 500);
  return undefined;
}

/** The answer's text from a chat completion (content may be a string or a list of parts). */
export function completionText(body: unknown): string {
  const content = (body as { choices?: { message?: { content?: unknown } }[] } | undefined)?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("");
  return "";
}

export function createSmallModel(deps: SmallModelDeps): SmallModel {
  const running = new Map<string, number>();
  const recent = new Map<string, number[]>();
  const now = () => deps.now?.() ?? Date.now();

  function admit(userId: string): () => void {
    const t = now();
    const starts = (recent.get(userId) ?? []).filter((s) => t - s < 60_000);
    if ((running.get(userId) ?? 0) >= SMALL_MODEL_LIMITS.inFlight) throw new HttpError(429, "Your last small-model request is still running. Wait for it to finish.");
    if (starts.length >= SMALL_MODEL_LIMITS.perMinute) throw new HttpError(429, "Too many small-model requests in the last minute. Try again shortly.");
    starts.push(t);
    recent.set(userId, starts);
    running.set(userId, (running.get(userId) ?? 0) + 1);
    return () => {
      const n = (running.get(userId) ?? 1) - 1;
      if (n > 0) running.set(userId, n);
      else running.delete(userId);
    };
  }

  return {
    enabled: () => deps.model().trim() !== "" && deps.proxyUrl() !== "",
    async complete(req) {
      const model = deps.model().trim();
      if (!model) throw new HttpError(503, SMALL_MODEL_OFF);
      if (!deps.proxyUrl()) throw new HttpError(503, "The model proxy isn't set up on this dashboard");
      const done = admit(req.userId);
      try {
        const key = await deps.keyFor(req.userId);
        const signal = req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(SMALL_MODEL_LIMITS.timeoutMs)]) : AbortSignal.timeout(SMALL_MODEL_LIMITS.timeoutMs);
        let res: Response;
        try {
          res = await (deps.fetch ?? fetch)(new URL("/v1/chat/completions", deps.proxyUrl()), {
            method: "POST",
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
            body: JSON.stringify({
              model,
              stream: false,
              max_tokens: req.maxTokens ?? 4096,
              messages: [
                { role: "system", content: req.system },
                { role: "user", content: req.user },
              ],
            }),
            signal,
          });
        } catch (e) {
          if (req.signal?.aborted) throw new HttpError(499, "The request was cancelled");
          if ((e as Error).name === "TimeoutError") throw new HttpError(504, "The small model took too long to answer. Try again.");
          throw new HttpError(502, `The model proxy couldn't be reached: ${(e as Error).message}`);
        }
        const raw = await res.text();
        let body: unknown = raw;
        try {
          body = raw ? JSON.parse(raw) : undefined;
        } catch {
          // Not JSON: keep the text for the error message.
        }
        if (!res.ok) {
          const msg = errorText(body);
          if (res.status === 429) throw new HttpError(429, msg ?? "You're over a usage limit. Try again later.");
          if (res.status === 401) {
            deps.rejected?.(key);
            throw new HttpError(502, "The model proxy didn't accept the dashboard's key. Try again.");
          }
          throw new HttpError(502, `The small model (${model}) failed: ${msg ?? `${res.status} ${res.statusText}`}`);
        }
        const text = completionText(body).trim();
        if (!text) throw new HttpError(502, `The small model (${model}) gave an empty answer. Try again.`);
        return { text, model };
      } finally {
        done();
      }
    },
  };
}
