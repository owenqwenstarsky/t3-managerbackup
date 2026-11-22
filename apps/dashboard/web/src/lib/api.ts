export class ApiError extends Error {
  /** `data`: the parsed JSON body of the error answer (e.g. a 409's current `item`). */
  constructor(message: string, readonly status: number, readonly code?: string, readonly data?: unknown) {
    super(message);
  }
}

/** Answers that mean the session changed (signed out, setup pending, new password needed): App re-reads it. */
const SESSION_CODES = new Set(["setup_required", "password_change_required", "db_unavailable"]);

export async function api<T>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const headers = { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...init.headers };
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: Object.keys(headers).length ? headers : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: "same-origin",
  });
  const text = await res.text();
  let data: unknown = text;
  // Plain-text answers (container logs) stay text even when they happen to parse as JSON.
  const type = res.headers.get("content-type") ?? "";
  if (!type || /json/i.test(type)) {
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // plain text response
    }
  }
  if (!res.ok) {
    const body = data as { error?: string; code?: string } | undefined;
    if (res.status === 401 || SESSION_CODES.has(body?.code ?? "")) window.dispatchEvent(new Event("t3m:unauthorized"));
    throw new ApiError(body?.error ?? `${res.status} ${res.statusText}`, res.status, body?.code, data);
  }
  return data as T;
}

export function qs(params: Record<string, string | number | undefined | null>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
}
