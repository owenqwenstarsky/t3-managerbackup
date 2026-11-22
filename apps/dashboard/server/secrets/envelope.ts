import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Queryable } from "../db.js";
import { Keyring } from "./keyring.js";

export interface Envelope {
  ref: string;
  key_version: number;
  wrapped_dek: string;
  dek_nonce: string;
  dek_tag: string;
  nonce: string;
  ciphertext: string;
  auth_tag: string;
  updated_at: number;
}
const b64 = (b: Buffer) => b.toString("base64");
function seal(key: Buffer, plaintext: Buffer, ref: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(ref));
  return { nonce: b64(nonce), ciphertext: b64(Buffer.concat([cipher.update(plaintext), cipher.final()])), tag: b64(cipher.getAuthTag()) };
}
function open(key: Buffer, nonce: string, ciphertext: string, tag: string, ref: string): Buffer {
  const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64"));
  cipher.setAAD(Buffer.from(ref));
  cipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([cipher.update(Buffer.from(ciphertext, "base64")), cipher.final()]);
}
export function encrypt(ref: string, plaintext: string, ring: Keyring): Envelope {
  const dek = randomBytes(32);
  const value = seal(dek, Buffer.from(plaintext), ref);
  const wrapped = seal(ring.key(ring.currentId), dek, ref);
  return { ref, key_version: ring.currentId, wrapped_dek: wrapped.ciphertext, dek_nonce: wrapped.nonce, dek_tag: wrapped.tag,
    nonce: value.nonce, ciphertext: value.ciphertext, auth_tag: value.tag, updated_at: Date.now() };
}
export function decrypt(value: Envelope, ring: Keyring): string {
  const dek = open(ring.key(value.key_version), value.dek_nonce, value.wrapped_dek, value.dek_tag, value.ref);
  return open(dek, value.nonce, value.ciphertext, value.auth_tag, value.ref).toString("utf8");
}
export function rewrap(value: Envelope, ring: Keyring): Envelope {
  const dek = open(ring.key(value.key_version), value.dek_nonce, value.wrapped_dek, value.dek_tag, value.ref);
  const wrapped = seal(ring.key(ring.currentId), dek, value.ref);
  return { ...value, key_version: ring.currentId, wrapped_dek: wrapped.ciphertext, dek_nonce: wrapped.nonce, dek_tag: wrapped.tag, updated_at: Date.now() };
}
export async function writeEnvelope(q: Queryable, value: Envelope): Promise<void> {
  await q.query(`INSERT INTO secrets (ref,key_version,wrapped_dek,dek_nonce,dek_tag,nonce,ciphertext,auth_tag,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (ref) DO UPDATE SET
    key_version=EXCLUDED.key_version, wrapped_dek=EXCLUDED.wrapped_dek, dek_nonce=EXCLUDED.dek_nonce, dek_tag=EXCLUDED.dek_tag,
    nonce=EXCLUDED.nonce, ciphertext=EXCLUDED.ciphertext, auth_tag=EXCLUDED.auth_tag, updated_at=EXCLUDED.updated_at`,
    [value.ref,value.key_version,value.wrapped_dek,value.dek_nonce,value.dek_tag,value.nonce,value.ciphertext,value.auth_tag,value.updated_at]);
}
export async function rotateSecrets(q: Queryable, ring: Keyring): Promise<number> {
  const rows = await q.query<Envelope>("SELECT * FROM secrets FOR UPDATE");
  for (const row of rows) await writeEnvelope(q, rewrap(row, ring));
  return rows.length;
}
