import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrate, pgliteDb, useDb, type Db } from "../server/db.js";
import { loadSettings, settings } from "../server/settings.js";
import { Keyring } from "../server/secrets/keyring.js";
import { getSecret } from "../server/secrets/store.js";
import { testKeyring } from "./helpers/settings.js";

let database:Db; let dataDir:string;
beforeEach(async()=>{
  dataDir=mkdtempSync(path.join(tmpdir(),"t3m-import-"));
  database=await pgliteDb(); await migrate(database); useDb(database);
});
afterEach(async()=>{await database.close();rmSync(dataDir,{recursive:true,force:true});});
const load=()=>loadSettings(database,{dataDir,keyring:testKeyring()});
it.each(['{"tsAuthKey":"secret"',"null","[]"])("keeps corrupt legacy JSON and reports unready without crashing",async(contents)=>{
  writeFileSync(path.join(dataDir,"settings.json"),contents);
  await expect(load()).resolves.toBeUndefined();
  expect(settings.readiness()).toContain("Invalid legacy settings file");
  expect(readFileSync(path.join(dataDir,"settings.json"),"utf8")).toBe(contents);
  expect(await database.query("SELECT * FROM app_settings")).toHaveLength(0);
});
it("imports all legacy fields atomically, encrypts every credential, and is idempotent",async()=>{
  // The legacy fixture includes every domain, nested runtime state and synthetic credentials.
  await load();
  const owner=randomUUID();
  await database.query("INSERT INTO users(id,username,display_name,password_hash,role,created_at) VALUES($1,'root','Root','unused','admin',1)",[owner]);
  await database.query("INSERT INTO environments(name,owner_id,created_at) VALUES('dev',$1,0)",[owner]);
  await database.query("DELETE FROM app_settings");
  const fixture=JSON.parse(readFileSync(new URL("./fixtures/settings-legacy.json",import.meta.url),"utf8"));
  fixture.audit.retentionDays=123;
  const id=randomUUID();
  await database.query("INSERT INTO api_keys(id,user_id,name,hash,hint,envs,scopes,proxy_key,created_at) VALUES($1,$2,'old','oldhash','xxxx','\"*\"','[]','secret-userkey',1)",[id,owner]);
  await database.query("INSERT INTO user_model_keys(user_id,proxy_key,created_at) VALUES($1,'secret-model',1)",[owner]);
  writeFileSync(path.join(dataDir,"settings.json"),JSON.stringify(fixture));
  await load(); expect(settings.readiness()).toBe(true);
  expect(settings.raw.image).toBe(fixture.image); expect(settings.raw.agentInstructions).toBe(fixture.agentInstructions);
  expect(settings.raw.gitCredentials).toEqual(fixture.gitCredentials);
  expect(settings.raw.giteaServers).toEqual(fixture.giteaServers);
  expect(settings.env("dev")).toMatchObject(fixture.envs.dev);
  expect(settings.raw.apiKeys).toMatchObject(fixture.apiKeys);
  expect(settings.raw.codemaps.repos).toEqual(fixture.codemaps.repos);
  expect(settings.raw.skillsGit).toEqual(fixture.skillsGit);
  for (const key of ["hostnamePrefix","gitAuthor","sandbox","ptero","settingLocks","lockOrganization","lockCatalog","reviewBot","smallModel","resources"] as const) expect(settings.raw[key],key).toEqual(fixture[key]);
  expect(settings.raw.audit).toEqual({retentionDays:123});
  expect(await getSecret(`apikey/${id}/proxyKey`,database)).toBe("secret-userkey");
  expect(await getSecret(`modelkey/${owner}`,database)).toBe("secret-model");
  expect(await getSecret("env/dev/apiSession",database)).toBe("secret-api");
  expect((await database.query<{user_id:string}>("SELECT * FROM env_owners"))[0].user_id).toBe(owner);
  await expect(database.query("DELETE FROM env_owners")).rejects.toThrow();
  const renamed=readdirSync(dataDir).find((f)=>f.startsWith("settings.json.migrated."))!;
  expect(renamed).toBeTruthy(); expect(statSync(path.join(dataDir,renamed)).mode&0o777).toBe(0o600);
  const tables=["app_settings","environments","management_api_keys","api_keys","user_model_keys","codemap_repos","codemap_runs","skills_git_runs","secrets","audit_log"];
  for (const table of tables) expect(JSON.stringify(await database.query(`SELECT * FROM ${table}`)),table).not.toContain("secret-");
  await settings.update({image:"newer"});
  writeFileSync(path.join(dataDir,"settings.json"),JSON.stringify(fixture));
  await load(); expect(settings.raw.image).toBe("newer");
  expect(await database.query("SELECT * FROM management_api_keys")).toHaveLength(1);
});
it("checks versions inside the transaction and leaves the snapshot unchanged on conflict",async()=>{
  await load(); const version=settings.version("image");
  await settings.update("image",{image:"first"},{expectVersion:version});
  await expect(settings.update("image",{image:"stale"},{expectVersion:version})).rejects.toMatchObject({status:409});
  expect(settings.raw.image).toBe("first");
  expect((await database.query<{value:{image:string}}>("SELECT value FROM app_settings WHERE domain='image'"))[0].value.image).toBe("first");
  expect((await database.query("SELECT * FROM audit_log WHERE action='settings.image'"))).toHaveLength(1);
});
it("writes redacted settings audit details and persists no JSON settings file",async()=>{
  await load(); await settings.update({tsAuthKey:"private-ts-key"});
  await settings.update("sandbox",{apiKey:"private-sandbox-key"});
  expect(readdirSync(dataDir)).toEqual([]);
  const entries=await database.query("SELECT * FROM audit_log WHERE action='settings.core'");
  expect(JSON.stringify(entries)).not.toContain("private-ts-key");
  expect(JSON.stringify(entries)).toContain("tsAuthKey");
  const [sandbox]=await database.query<{detail:{changedKeys:string[]}}>("SELECT detail FROM audit_log WHERE action='settings.sandbox'");
  expect(sandbox.detail.changedKeys).toEqual(["apiKey"]);
});
it("preserves targeted environment state and uses the proxy-key hash",async()=>{
  await load(); await settings.setEnv("dev",{createdAt:1,proxyKey:"private-env",mcpToken:"private-mcp",features:{sandbox:true}});
  await settings.patchEnv("dev",{idleStoppedAt:44});
  await settings.patchEnv("dev",{apiSession:{token:"private-session",expiresAt:10,issuedAt:2}});
  await settings.patchEnv("dev",{idleStoppedAt:undefined});
  expect(settings.env("dev")).toMatchObject({proxyKey:"private-env",features:{sandbox:true},apiSession:{token:"private-session"}});
  expect(settings.env("dev")?.idleStoppedAt).toBeUndefined();
  const [row]=await database.query<{proxy_key_hash:string;record:unknown}>("SELECT * FROM environments WHERE name='dev'");
  expect(row.proxy_key_hash).toMatch(/^[0-9a-f]{64}$/); expect(JSON.stringify(row)).not.toContain("private-");
});
it("reports missing keys in readiness without generating or overwriting a key file",async()=>{
  await load();
  await loadSettings(database,{dataDir,keyring:new Keyring(2,new Map([[2,Buffer.alloc(32,2)]]))});
  expect(settings.readiness()).toContain("Missing master key 1");
  expect(readdirSync(dataDir)).toEqual([]);
});
it("module import does not create a settings or master key file",async()=>{
  vi.resetModules(); vi.stubEnv("DATA_DIR",dataDir);
  await import("../server/settings.js");
  expect(readdirSync(dataDir)).toEqual([]);
  vi.unstubAllEnvs();
});
it("preserves configuration versions when only run state or the catalog changes",async()=>{
  await load();
  const codemapsVersion=settings.version("codemaps"); const skillsVersion=settings.version("skillsGit"); const lockVersion=settings.version("locks");
  await settings.update("codemaps",{lastPollAt:123,pollError:"offline"});
  await settings.update("skillsGit",{lastSha:"abcdef",lastSyncAt:456});
  await settings.update({lockCatalog:{t3codeVersion:"1.0",reportedAt:1,entries:[]}});
  expect(settings.version("codemaps")).toBe(codemapsVersion);
  expect(settings.version("skillsGit")).toBe(skillsVersion);
  expect(settings.version("locks")).toBe(lockVersion);
  expect(settings.raw.codemaps.lastPollAt).toBe(123);
  expect(settings.raw.skillsGit.lastSha).toBe("abcdef");
  expect(await database.query("SELECT * FROM audit_log")).toEqual([]);
});
it("merges default pricing once and keeps later removals",async()=>{
  writeFileSync(path.join(dataDir,"settings.json"),JSON.stringify({pricing:[{match:"claude-*",input:1,output:1,cacheRead:0,cacheWrite:0}]}));
  await load();
  expect(settings.raw.pricingMerges).toContain("gemini-2026-11");
  expect(settings.raw.pricing.some((r)=>r.match==="gemini-3-flash*")).toBe(true);
  await settings.update({pricing:[settings.raw.pricing[0]]});
  await load(); expect(settings.raw.pricing).toHaveLength(1);
});
it("rolls back the entire legacy import when any record is invalid",async()=>{
  writeFileSync(path.join(dataDir,"settings.json"),JSON.stringify({tsAuthKey:"rollback-private",apiKeys:[{id:null,name:"broken",hash:"hash",hint:"x",envs:"*",createdAt:1}]}));
  await load(); expect(settings.readiness()).not.toBe(true);
  expect(await database.query("SELECT * FROM app_settings")).toEqual([]);
  expect(await database.query("SELECT * FROM secrets")).toEqual([]);
  expect(readdirSync(dataDir)).toEqual(["settings.json"]);
});
