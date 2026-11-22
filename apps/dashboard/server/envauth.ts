/** Environment APIs authenticate only with the environment's proxy key. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

export type EnvAuth = { Variables: { env: string } };
export interface EnvKeyDeps { envKeys(): { env: string; key?: string; keyHash?: string }[] }

function sameKey(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function envKeyAuth(deps: EnvKeyDeps): MiddlewareHandler<EnvAuth> {
  return async (c, next) => {
    const token = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("authorization") ?? "")?.[1];
    const hash=token ? createHash("sha256").update(token).digest("hex") : undefined;
    const match = token ? deps.envKeys().find((e) => e.keyHash ? sameKey(e.keyHash,hash!) : e.key && sameKey(e.key, token)) : undefined;
    if (!match) {
      c.header("WWW-Authenticate", 'Bearer realm="t3-manager"');
      return c.json({ error: "Send this environment's proxy key: Authorization: Bearer t3m-…" }, 401);
    }
    c.set("env", match.env);
    await next();
  };
}
