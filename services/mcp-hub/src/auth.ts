/** Environment tokens: the hub only ever stores their sha256. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { EnvEntry, HubState } from "./state.js";

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function bearer(header: string | string[] | undefined): string | undefined {
  const h = Array.isArray(header) ? header[0] : header;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h ?? "");
  return m?.[1];
}

/** The environment a request's bearer token belongs to, if any. */
export function authenticate(state: HubState, header: string | string[] | undefined): EnvEntry | undefined {
  const token = bearer(header);
  if (!token) return undefined;
  const hash = Buffer.from(hashToken(token), "hex");
  for (const env of state.envs) {
    const want = Buffer.from(env.tokenHash, "hex");
    if (want.length === hash.length && timingSafeEqual(want, hash)) return env;
  }
  return undefined;
}

/** Constant-time check of the management secret. An empty secret never matches. */
export function checkSecret(secret: string, header: string | string[] | undefined): boolean {
  const token = bearer(header);
  if (!secret || !token) return false;
  const a = createHash("sha256").update(secret).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}
