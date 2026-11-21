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

/** Environment auth accepts Bearer, Gitea's token scheme, or a Git Basic password. */
export function authenticate(state: HubState, header: string | string[] | undefined): EnvEntry | undefined {
  const h = Array.isArray(header) ? header[0] : header;
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(h ?? "");
  const decoded = basic ? Buffer.from(basic[1]!, "base64").toString("utf8") : "";
  const token = bearer(header) ?? /^token\s+(\S+)\s*$/i.exec(h ?? "")?.[1] ??
    (decoded.includes(":") ? decoded.slice(decoded.indexOf(":") + 1) : undefined);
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
