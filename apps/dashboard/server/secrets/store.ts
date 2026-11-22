import { db, type Queryable } from "../db.js";
import { decrypt, encrypt, type Envelope, writeEnvelope } from "./envelope.js";
import { Keyring } from "./keyring.js";

let active: Keyring | undefined;
export function useKeyring(ring: Keyring): void { active = ring; }
export function keyring(): Keyring {
  if (!active) throw new Error("The encryption keyring has not been loaded");
  return active;
}
export async function putSecret(ref: string, value: string, q: Queryable = db()): Promise<string> {
  const [existing] = await q.query<Envelope>("SELECT * FROM secrets WHERE ref=$1", [ref]);
  if (!existing || decrypt(existing,keyring()) !== value) await writeEnvelope(q, encrypt(ref, value, keyring()));
  return ref;
}
export async function getSecret(ref: string, q: Queryable = db()): Promise<string> {
  const [row] = await q.query<Envelope>("SELECT * FROM secrets WHERE ref=$1", [ref]);
  if (!row) throw new Error(`Missing encrypted secret: ${ref}`);
  return decrypt(row, keyring());
}
export async function protect(value: unknown, ref: string, q: Queryable): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map((v, i) => protect(v, `${ref}/${identity(v, i)}`, q)));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (/^(token|apiKey|privateKey|password|sessionSecret|tsAuthKey|webhookSecret|proxyKey|mcpToken)$/i.test(k) && typeof v === "string" && v) {
        const slot = /\/(gitCredentials|giteaServers)\//.test(ref) && k === "token" ? ref.replace(/\/gitCredentials\//, "/host:").replace(/\/giteaServers\//, "/server:") : `${ref}/${k}`.replace(/^(env\/[^/]+\/apiSession)\/token$/, "$1");
        result[k] = { $secret: await putSecret(slot, v, q) };
      } else result[k] = await protect(v, `${ref}/${k}`, q);
    }
    return result;
  }
  return value;
}
function identity(v: unknown, i: number): string {
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.host === "string") return o.host;
    if (typeof o.url === "string") return encodeURIComponent(o.url);
    if (typeof o.id === "string") return o.id;
  }
  return String(i);
}
export async function reveal(value: unknown, q: Queryable): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map((v) => reveal(v, q)));
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$secret === "string") return getSecret(obj.$secret, q);
    return Object.fromEntries(await Promise.all(Object.entries(obj).map(async ([k, v]) => [k, await reveal(v, q)])));
  }
  return value;
}
