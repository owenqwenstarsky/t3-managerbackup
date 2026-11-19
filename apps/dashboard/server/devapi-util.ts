/** Small helpers shared by the developer API's routers (devapi.ts, devapi-admin.ts). */
import type { Context } from "hono";
import { z } from "zod";
import type { ApiPrincipal } from "./apikeys.js";
import { HttpError } from "./httperror.js";
import { hasScope, type Scope } from "./shared/scopes.js";

export type DevEnv = { Variables: { apiKey: ApiPrincipal } };

/** Parses and validates a JSON body; the error names the field. `allowEmpty`: no body counts as {}. */
export async function jsonBody<T>(c: Context, schema: z.ZodType<T>, opts: { allowEmpty?: boolean } = {}): Promise<T> {
  let raw: unknown;
  try {
    const text = await c.req.text();
    raw = text === "" && opts.allowEmpty ? {} : JSON.parse(text);
  } catch {
    throw new HttpError(400, "Send a JSON body");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "));
  return parsed.data;
}

export function intQuery(c: Context, name: string, min: number, max: number): number | undefined {
  const raw = c.req.query(name);
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be an integer from ${min} to ${max}`);
  return n;
}

/** Throws 403 unless the calling key has `scope` (or one that implies it). */
export function need(c: Context<DevEnv>, scope: Scope): ApiPrincipal {
  const p = c.get("apiKey");
  if (!hasScope(p.scopes, scope)) throw new HttpError(403, `This key doesn't have the ${scope} scope`);
  return p;
}
