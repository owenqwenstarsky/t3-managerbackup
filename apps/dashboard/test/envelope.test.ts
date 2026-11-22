import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decrypt, encrypt, rewrap } from "../server/secrets/envelope.js";
import { Keyring, loadKeyring } from "../server/secrets/keyring.js";

describe("envelope encryption",()=>{
  const old=randomBytes(32); const key=randomBytes(32);
  const one=new Keyring(1,new Map([[1,old]]));
  const two=new Keyring(2,new Map([[1,old],[2,key]]));
  it("round trips with an independent DEK and nonces",()=>{
    const a=encrypt("env/dev/proxyKey","a secret",one);
    const b=encrypt("env/dev/proxyKey","a secret",one);
    expect(decrypt(a,one)).toBe("a secret");
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(a.wrapped_dek).not.toBe(b.wrapped_dek);
  });
  it("rejects a different ref, a tampered tag or missing key",()=>{
    const value=encrypt("settings/ptero/apiKey","secret",one);
    expect(()=>decrypt({...value,ref:"settings/sandbox/apiKey"},one)).toThrow();
    expect(()=>decrypt({...value,auth_tag:Buffer.alloc(16).toString("base64")},one)).toThrow();
    expect(()=>decrypt(value,new Keyring(2,new Map([[2,key]])))).toThrow("Missing master key 1");
  });
  it("rotates only the DEK wrapping, then decrypts without the old key",()=>{
    const value=encrypt("modelkey/person","secret",one);
    expect(decrypt(value,two)).toBe("secret");
    const rotated=rewrap(value,two);
    expect(rotated.ciphertext).toBe(value.ciphertext);
    expect(rotated.key_version).toBe(2);
    expect(decrypt(rotated,new Keyring(2,new Map([[2,key]])))).toBe("secret");
  });
});
it("creates a private fallback once, refuses to create it with existing secrets, and never replaces it",()=>{
  const dir=mkdtempSync(path.join(tmpdir(),"t3m-keyring-"));
  try {
    expect(()=>loadKeyring(dir,[1],{})).toThrow("master.key is missing");
    const one=loadKeyring(dir,[],{});
    const file=path.join(dir,"master.key"); const before=readFileSync(file,"utf8");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadKeyring(dir,[1],{}).key(1)).toEqual(one.key(1));
    expect(readFileSync(file,"utf8")).toBe(before);
    writeFileSync(file,"broken"); expect(()=>loadKeyring(dir,[],{})).toThrow("base64");
    expect(readFileSync(file,"utf8")).toBe("broken");
  } finally {rmSync(dir,{recursive:true,force:true});}
});
it("loads configured current and old keys and validates key ids",()=>{
  const key=randomBytes(32).toString("base64");
  const ring=loadKeyring("/nonexistent",[1,2],{T3M_MASTER_KEY:key,T3M_MASTER_KEY_ID:"2",T3M_MASTER_KEYS_OLD:`1:${key}`});
  expect(ring.currentId).toBe(2);
  expect(()=>loadKeyring("/nonexistent",[],{T3M_MASTER_KEY:key,T3M_MASTER_KEY_ID:"0"})).toThrow("Invalid");
});
