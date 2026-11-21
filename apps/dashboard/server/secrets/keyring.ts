import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export class Keyring {
  constructor(readonly currentId: number, readonly keys: ReadonlyMap<number, Buffer>) {
    if (!Number.isSafeInteger(currentId) || currentId < 1) throw new Error("Invalid T3M_MASTER_KEY_ID");
    for (const [id, key] of keys) if (!Number.isSafeInteger(id) || id < 1 || key.length !== 32) throw new Error("Master keys must be 32 bytes with a positive integer id");
    this.key(currentId);
  }
  key(id: number): Buffer {
    const key = this.keys.get(id);
    if (!key) throw new Error(`Missing master key ${id}; restore T3M_MASTER_KEY / T3M_MASTER_KEYS_OLD or the original master.key`);
    return key;
  }
}
function decode(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error("T3M_MASTER_KEY must be base64 encoding of exactly 32 bytes");
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error("Master keys must be 32 bytes");
  return key;
}
export function loadKeyring(dataDir: string, needed: number[] = [], env: NodeJS.ProcessEnv = process.env): Keyring {
  const id = Number(env.T3M_MASTER_KEY_ID ?? 1);
  const keys = new Map<number, Buffer>();
  for (const item of (env.T3M_MASTER_KEYS_OLD ?? "").split(",").filter(Boolean)) {
    const split = item.indexOf(":");
    if (split < 1) throw new Error("T3M_MASTER_KEYS_OLD must be id:base64 pairs");
    const oldId = Number(item.slice(0, split));
    if (keys.has(oldId) || oldId === id) throw new Error("Duplicate master key id");
    keys.set(oldId, decode(item.slice(split + 1)));
  }
  if (env.T3M_MASTER_KEY) keys.set(id, decode(env.T3M_MASTER_KEY));
  else {
    const file = path.join(dataDir, "master.key");
    let value: string;
    try { value = readFileSync(file, "utf8").trim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (needed.length) throw new Error("Encrypted secrets exist but master.key is missing; restore the original master key");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      value = randomBytes(32).toString("base64");
      try { writeFileSync(file, value + "\n", { mode: 0o600, flag: "wx" }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        value = readFileSync(file, "utf8").trim();
      }
      console.warn("WARNING: no T3M_MASTER_KEY configured. Using DATA_DIR/master.key; back it up with the database or encrypted secrets will be lost.");
    }
    chmodSync(file, 0o600);
    keys.set(id, decode(value));
  }
  const ring = new Keyring(id, keys);
  for (const version of needed) ring.key(version);
  return ring;
}
