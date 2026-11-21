import { DEFAULT_GIT_ACCESS, type GitAccess } from "./git.js";
import { isDeepStrictEqual } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, readFileSync, renameSync } from "node:fs";
import { db, type Db, type Queryable } from "./db.js";
import { HttpError } from "./httperror.js";
import { Keyring, loadKeyring } from "./secrets/keyring.js";
import { getSecret, protect, putSecret, reveal, useKeyring } from "./secrets/store.js";
import path from "node:path";
import { config } from "./config.js";
import { DEFAULT_SANDBOX, type SandboxSettings, publicSandbox } from "./sandbox.js";
import { DEFAULT_GIT_AUTHOR, type GitAuthorSettings, type GitCredential } from "./git.js";
import type { GiteaServer } from "./gitea.js";
import { mergePricingDefaults } from "./pricing.js";
import { DEFAULT_PTERO, type PteroSettings, publicPtero } from "./ptero.js";
import { loadResources, type ResourceOverride, type ResourceSettings } from "./resources.js";
import { loadSkillsGit, type SkillsGitSettings } from "./skillsgit.js";
import type { ApiKeyRecord } from "./apikeys.js";
import { loadCodemaps, type CodemapSettings } from "./codemaps.js";
import { loadReviewBot, type ReviewBotSettings } from "./reviewbot.js";
import { loadSmallModel, type SmallModelSettings } from "./smallmodel.js";
import type { LockCatalog, PriceRule, SettingLock, Settings } from "./shared/types.js";

export interface EnvRecord {
  /** Raw proxy client key for this environment (needed to revoke it later). */
  proxyKey?: string;
  owner?: string;
  createdAt: number;
  /** This environment's MCP hub token (only its hash goes to the hub). */
  mcpToken?: string;
  /** Per-environment opt-ins on top of the global switches. */
  features?: { ptero?: boolean; sandbox?: boolean };
  /** This environment's own Pterodactyl access; undefined: the admin's server list as is. */
  pteroAccess?: PteroAccess;
  /** This environment's own resource limits; a field left out uses the default. */
  resources?: ResourceOverride;
  /** Never stopped for being idle. */
  keepAwake?: boolean;
  /** Set when the dashboard stopped it for being idle (ms); cleared when it starts. */
  idleStoppedAt?: number;
  /** "worker": no owner, for the review bot and code maps (workers.ts). */
  role?: "worker";
  /** The developer API's MCP client session in this environment's T3 Code. */
  apiSession?: ApiSessionRecord;
}

/**
 * One environment's Pterodactyl access. `base` applies to every listed server
 * ("inherit": the server's own mode); `servers` overrides single servers and
 * may grant more than the base.
 */
export interface PteroAccess {
  base: "inherit" | "read-only" | "hidden";
  servers: Record<string, "hidden" | "read-only" | "full">;
}

export interface ApiSessionRecord {
  token: string;
  /** ms since epoch */
  expiresAt: number;
  issuedAt: number;
}

export interface StoredSettings {
  tsAuthKey: string;
  hostnamePrefix: string;
  image: string;
  pricing: PriceRule[];
  /** Default price batches already merged into a saved `pricing` table (PRICING_MERGES). */
  pricingMerges: string[];
  sessionSecret: string;
  envs: Record<string, EnvRecord>;
  /** Tokens never leave the server: public() only exposes hosts. */
  gitCredentials: GitCredential[];
  gitAuthor: GitAuthorSettings;
  gitAccess: GitAccess;
  /** Gitea servers gt is logged in to. Tokens never leave the server either. */
  giteaServers: GiteaServer[];
  /** Global agent instructions (markdown) pushed into every environment. */
  agentInstructions: string;
  /** Cloud sandboxes (boat.dev) for the agents. The API key never leaves the server. */
  sandbox: SandboxSettings;
  /** Pterodactyl tools (via the MCP hub). The API key never leaves the server and the hub. */
  ptero: PteroSettings;
  /** Developer API keys. Only their sha256 is stored. */
  apiKeys: ApiKeyRecord[];
  settingLocks: SettingLock[];
  lockOrganization: string;
  lockCatalog: LockCatalog | null;
  /** Code maps: tracked repos, their map state and the mapping runner's settings. */
  codemaps: CodemapSettings;
  /** The review bot that audits board cards' pull requests (boardreview.ts). */
  reviewBot: ReviewBotSettings;
  /** The fast, cheap model for the dashboard's quick jobs, like refining card descriptions (smallmodel.ts). */
  smallModel: SmallModelSettings;
  /** Default container limits and the idle stop (resources.ts). */
  resources: ResourceSettings;
  /** Global skills synced from a Git repository (skillsgit.ts). */
  skillsGit: SkillsGitSettings;
  audit: { retentionDays: number };
}

function defaults(stored: Partial<StoredSettings> & { daytona?: unknown } = {}): StoredSettings {
  // The Daytona integration was replaced by cloud sandboxes (boat.dev). Its
  // key doesn't work there, so it isn't carried over; the next save drops it,
  // and the next sync removes it from the environments.
  if (stored.daytona) console.warn("Dropped the old Daytona settings: set up Settings → Cloud sandboxes with a boat.dev API key.");
  // Saved first at startup (below), so each batch is merged exactly once.
  const prices = mergePricingDefaults(stored.pricing, stored.pricingMerges);
  return {
    tsAuthKey: stored.tsAuthKey ?? config.seedTsAuthKey,
    hostnamePrefix: stored.hostnamePrefix ?? config.hostnamePrefix,
    image: stored.image ?? config.defaultImage,
    pricing: prices.pricing,
    pricingMerges: prices.applied,
    sessionSecret: stored.sessionSecret ?? randomBytes(32).toString("hex"),
    envs: stored.envs ?? {},
    gitCredentials: stored.gitCredentials ?? [],
    gitAccess: stored.gitAccess ?? structuredClone(DEFAULT_GIT_ACCESS),
    gitAuthor: { ...DEFAULT_GIT_AUTHOR, ...stored.gitAuthor },
    giteaServers: stored.giteaServers ?? [],
    agentInstructions: stored.agentInstructions ?? "",
    sandbox: { ...DEFAULT_SANDBOX, ...stored.sandbox },
    ptero: { ...DEFAULT_PTERO, ...stored.ptero },
    apiKeys: stored.apiKeys ?? [],
    settingLocks: stored.settingLocks ?? [],
    lockOrganization: stored.lockOrganization ?? "T3 Manager",
    lockCatalog: stored.lockCatalog ?? null,
    codemaps: loadCodemaps(stored.codemaps),
    reviewBot: loadReviewBot(stored.reviewBot),
    smallModel: loadSmallModel(stored.smallModel),
    resources: loadResources(stored.resources),
    skillsGit: loadSkillsGit(stored.skillsGit),
    audit: { retentionDays: 365, ...stored.audit },
  };
}

// Constructing defaults is pure: importing the server must never open files or a database.
let current = defaults();
let loaded = false;
let loadError = "Settings have not been loaded";
let versions: Record<string, number> = {};
let envKeyHashes: {env:string;keyHash:string}[]=[];
let connection: Db | undefined;
let writes: Promise<unknown> = Promise.resolve();
const domains = {
  core: ["tsAuthKey", "hostnamePrefix", "sessionSecret"], image: ["image"], pricing: ["pricing", "pricingMerges"],
  gitAccess: ["gitAccess"], git: ["gitCredentials", "gitAuthor"], gitea: ["giteaServers"], agents: ["agentInstructions"],
  sandbox: ["sandbox"], ptero: ["ptero"], locks: ["settingLocks", "lockOrganization", "lockCatalog"],
  codemaps: ["codemaps"], reviewBot: ["reviewBot"], smallModel: ["smallModel"], resources: ["resources"],
  skillsGit: ["skillsGit"], audit: ["audit"],
} as const;
export type SettingsDomain = keyof typeof domains;
const unwrapped = new Set<SettingsDomain>(["sandbox","ptero","codemaps","reviewBot","smallModel","resources","skillsGit","audit","gitAccess"]);
export interface WriteOptions { expectVersion?: number; actor?: string | null }
export const settingsWriteContext = new AsyncLocalStorage<WriteOptions>();
type Patch = Partial<Omit<StoredSettings, "envs" | "sessionSecret">>;
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const result = writes.then(fn);
  writes = result.catch(() => undefined);
  return result;
}
function store(): Db {
  if (!connection || !loaded) throw new HttpError(503, loadError);
  return connection;
}
async function readSnapshot(q: Queryable): Promise<void> {
  const next: Record<string, unknown> = {};
  const nextVersions: Record<string, number> = {};
  for (const row of await q.query<{domain: string; value: unknown; version: number}>("SELECT * FROM app_settings WHERE domain <> 'legacy_import'")) {
    const plain=await reveal(row.value,q);
    if (unwrapped.has(row.domain as SettingsDomain)) next[domains[row.domain as SettingsDomain][0]]=plain;
    else Object.assign(next,plain);
    nextVersions[row.domain] = row.version;
  }
  const envs: Record<string, EnvRecord> = {};
  for (const row of await q.query<{name: string; record: unknown; created_at: number; role: string | null; features: EnvRecord["features"]; ptero_access: PteroAccess | null; resources: ResourceOverride | null; keep_awake: boolean; idle_stopped_at: number | null}>("SELECT * FROM environments")) {
    envs[row.name] = { ...(await reveal(row.record, q) as EnvRecord), createdAt: Number(row.created_at),
      ...(row.role ? { role: row.role as "worker" } : {}), features: row.features ?? undefined,
      pteroAccess: row.ptero_access ?? undefined, resources: row.resources ?? undefined,
      keepAwake: row.keep_awake, idleStoppedAt: row.idle_stopped_at === null ? undefined : Number(row.idle_stopped_at) };
  }
  const keys = await q.query<{id: string; hash: string; name: string; hint: string; envs: ApiKeyRecord["envs"]; scopes: ApiKeyRecord["scopes"]; proxy_key_ref: string | null; created_by: string | null; created_at: number; last_used_at: number | null}>("SELECT * FROM management_api_keys");
  next.apiKeys = await Promise.all(keys.map(async (r) => ({ id:r.id, hash:r.hash, name:r.name, hint:r.hint, envs:r.envs, scopes:r.scopes ?? undefined,
    proxyKey:r.proxy_key_ref ? await getSecret(r.proxy_key_ref,q) : undefined, createdBy:r.created_by ?? undefined,
    createdAt:Number(r.created_at), lastUsedAt:r.last_used_at === null ? undefined : Number(r.last_used_at) })));
  const repos = await q.query<{id:string; value:unknown}>("SELECT * FROM codemap_repos ORDER BY id");
  const codemaps = (next.codemaps ?? {}) as CodemapSettings;
  codemaps.repos = await Promise.all(repos.map(async (r) => ({ ...await reveal(r.value,q) as CodemapSettings["repos"][number],
    runs:(await q.query<{value: CodemapSettings["repos"][number]["runs"][number]}>("SELECT value FROM codemap_runs WHERE repo_id=$1 ORDER BY position",[r.id])).map((v)=>v.value) })));
  const [runtime]=await q.query<{value:object}>("SELECT value FROM codemap_state WHERE id=1");
  if (runtime) Object.assign(codemaps,runtime.value);
  next.codemaps = codemaps;
  const [catalog]=await q.query<{value:unknown}>("SELECT value FROM lock_catalog WHERE id=1");
  if (catalog) next.lockCatalog=await reveal(catalog.value,q);
  const [skillsRun] = await q.query<{value:unknown}>("SELECT value FROM skills_git_runs WHERE id=1");
  if (skillsRun) next.skillsGit = { ...next.skillsGit as SkillsGitSettings, ...skillsRun.value as object };
  current = defaults({ ...next, envs } as Partial<StoredSettings>);
  versions = nextVersions;
  envKeyHashes=(await q.query<{name:string;proxy_key_hash:string}>("SELECT name,proxy_key_hash FROM environments WHERE proxy_key_hash IS NOT NULL")).map((r)=>({env:r.name,keyHash:r.proxy_key_hash}));
}
async function writeEnv(q: Queryable, name: string, rec: EnvRecord, patch?: Partial<EnvRecord>): Promise<void> {
  const { features, pteroAccess, resources, keepAwake, idleStoppedAt, role, createdAt, ...record } = rec;
  const secured = await protect(record, `env/${name}`, q);
  if (patch) {
    const fields: Record<string, unknown> = { features, pteroAccess, resources, keepAwake: !!keepAwake, idleStoppedAt, role, createdAt };
    const columns: Record<string,string> = { features:"features",pteroAccess:"ptero_access",resources:"resources",keepAwake:"keep_awake",idleStoppedAt:"idle_stopped_at",role:"role",createdAt:"created_at" };
    const args: unknown[] = [name]; const sets: string[] = [];
    for (const [key,col] of Object.entries(columns)) if (Object.hasOwn(patch,key)) {
      let value = fields[key];
      if (["features","pteroAccess","resources"].includes(key) && value !== undefined) value=JSON.stringify(value);
      args.push(value ?? null); sets.push(`${col}=$${args.length}`);
    }
    // Secret changes are merged into the record rather than replacing unrelated state.
    const recordPatch: Record<string,unknown> = {};
    const removed:string[]=[];
    for (const key of Object.keys(patch)) if (!columns[key]) {
      if (patch[key as keyof EnvRecord] === undefined) removed.push(key);
      else recordPatch[key]=(secured as Record<string,unknown>)[key];
    }
    if (Object.keys(recordPatch).length || removed.length) {
      args.push(removed,JSON.stringify(recordPatch));
      sets.push(`record=((record - $${args.length-1}::text[]) || $${args.length}::jsonb)`);
    }
    if (Object.hasOwn(patch,"proxyKey")) { args.push(rec.proxyKey ? createHash("sha256").update(rec.proxyKey).digest("hex") : null); sets.push(`proxy_key_hash=$${args.length}`); }
    if (sets.length) await q.query(`UPDATE environments SET ${sets.join(",")},version=version+1 WHERE name=$1`,args);
  } else await q.query(`INSERT INTO environments(name,created_at,role,proxy_key_hash,features,ptero_access,resources,keep_awake,idle_stopped_at,record)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(name) DO UPDATE SET created_at=EXCLUDED.created_at,role=EXCLUDED.role,
    proxy_key_hash=EXCLUDED.proxy_key_hash,features=EXCLUDED.features,ptero_access=EXCLUDED.ptero_access,resources=EXCLUDED.resources,
    keep_awake=EXCLUDED.keep_awake,idle_stopped_at=EXCLUDED.idle_stopped_at,record=EXCLUDED.record,version=environments.version+1`,
    [name,createdAt,role ?? null,rec.proxyKey ? createHash("sha256").update(rec.proxyKey).digest("hex") : null,
      JSON.stringify(features ?? null),JSON.stringify(pteroAccess ?? null),JSON.stringify(resources ?? null),!!keepAwake,idleStoppedAt ?? null,JSON.stringify(secured)]);
}
async function writeKeys(q: Queryable, keys: ApiKeyRecord[], replace=true): Promise<void> {
  if (replace) await q.query("DELETE FROM management_api_keys WHERE NOT (id = ANY($1::text[]))", [keys.map((k)=>k.id)]);
  for (const k of keys) {
    const ref=k.proxyKey ? await putSecret(`mgmtkey/${k.id}/proxyKey`,k.proxyKey,q) : null;
    await q.query(`INSERT INTO management_api_keys(id,hash,name,hint,envs,scopes,proxy_key_ref,created_by,created_at,last_used_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,envs=EXCLUDED.envs,scopes=EXCLUDED.scopes,proxy_key_ref=EXCLUDED.proxy_key_ref`,
      [k.id,k.hash,k.name,k.hint,JSON.stringify(k.envs),k.scopes ? JSON.stringify(k.scopes) : null,ref,k.createdBy ?? null,k.createdAt,k.lastUsedAt ?? null]);
  }
}
async function writeCodemapRepo(q:Queryable, repo:CodemapSettings["repos"][number]):Promise<void> {
  const {runs,...record}=repo;
  const encoded=JSON.stringify(await protect(record,`settings/codemaps/repos/${repo.id}`,q));
  await q.query(`INSERT INTO codemap_repos(id,value) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET value=EXCLUDED.value,version=codemap_repos.version+1 WHERE codemap_repos.value IS DISTINCT FROM EXCLUDED.value`,[repo.id,encoded]);
  await q.query("DELETE FROM codemap_runs WHERE repo_id=$1 AND position >= $2",[repo.id,runs.length]);
  for (const [position,run] of runs.entries()) await q.query(`INSERT INTO codemap_runs(repo_id,position,value) VALUES($1,$2,$3) ON CONFLICT(repo_id,position) DO UPDATE SET value=EXCLUDED.value WHERE codemap_runs.value IS DISTINCT FROM EXCLUDED.value`,[repo.id,position,JSON.stringify(run)]);
}
async function writeDomain(q: Queryable, domain: SettingsDomain, source: StoredSettings, options: WriteOptions = {}, changed?: string[]): Promise<void> {
  const [row] = await q.query<{version:number; value:unknown}>("SELECT version,value FROM app_settings WHERE domain=$1 FOR UPDATE",[domain]);
  if (options.expectVersion !== undefined && options.expectVersion !== (row?.version ?? 0)) throw new HttpError(409, `Settings ${domain} changed; reload before saving`);
  const value: Record<string,unknown> = {};
  for (const key of domains[domain]) value[key]=source[key];
  if (domain === "codemaps") {
    const {repos,pollError,lastPollAt,...rest}=source.codemaps; value.codemaps=rest;
    const state={pollError,lastPollAt};
    await q.query("INSERT INTO codemap_state(id,value) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET value=EXCLUDED.value",[JSON.stringify(state)]);
    await q.query("DELETE FROM codemap_repos WHERE NOT (id=ANY($1::text[]))",[repos.map((r)=>r.id)]);
    for (const repo of repos) await writeCodemapRepo(q,repo);
  }
  if (domain === "locks") {
    delete value.lockCatalog;
    await q.query("INSERT INTO lock_catalog(id,value) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET value=EXCLUDED.value WHERE lock_catalog.value IS DISTINCT FROM EXCLUDED.value",[JSON.stringify(await protect(source.lockCatalog,"settings/locks/lockCatalog",q))]);
  }
  if (domain === "skillsGit") {
    const {lastSha,lastSyncAt,lastError,...rest}=source.skillsGit; value.skillsGit=rest;
    await q.query("INSERT INTO skills_git_runs(id,value) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET value=EXCLUDED.value",[JSON.stringify({lastSha,lastSyncAt,lastError})]);
  }
  const storedValue=unwrapped.has(domain) ? value[domains[domain][0]] : value;
  const previous=row ? await reveal(row.value,q) : undefined;
  if (row && isDeepStrictEqual(previous, JSON.parse(JSON.stringify(storedValue)))) return;
  const secured=await protect(storedValue,`settings/${domain}`,q);
  await q.query(`INSERT INTO app_settings(domain,value,version,updated_at,updated_by) VALUES($1,$2,1,$3,$4)
    ON CONFLICT(domain) DO UPDATE SET value=EXCLUDED.value,version=app_settings.version+1,updated_at=EXCLUDED.updated_at,updated_by=EXCLUDED.updated_by`,[domain,JSON.stringify(secured),Date.now(),options.actor ?? null]);
  if (changed?.length) await q.query("INSERT INTO audit_log(at,actor,action,target,detail) VALUES($1,$2,$3,$4,$5)",
    [Date.now(),options.actor ?? null,`settings.${domain}`,domain,JSON.stringify({ changedKeys:changed, values:"[redacted]" })]);
}
async function migratePlaintext(q: Queryable): Promise<void> {
  for (const r of await q.query<{id:string; proxy_key:string}>("SELECT id,proxy_key FROM api_keys WHERE proxy_key IS NOT NULL")) {
    const ref=await putSecret(`apikey/${r.id}/proxyKey`,r.proxy_key,q);
    await q.query("UPDATE api_keys SET proxy_key_ref=$2,proxy_key=NULL WHERE id=$1",[r.id,ref]);
  }
  for (const r of await q.query<{user_id:string; proxy_key:string}>("SELECT user_id,proxy_key FROM user_model_keys WHERE proxy_key IS NOT NULL")) {
    const ref=await putSecret(`modelkey/${r.user_id}`,r.proxy_key,q);
    await q.query("UPDATE user_model_keys SET proxy_key_ref=$2,proxy_key=NULL WHERE user_id=$1",[r.user_id,ref]);
  }
}
export async function loadSettings(d: Db = db(), options: { dataDir?:string; keyring?:Keyring } = {}): Promise<void> {
  loaded=false; connection=d; loadError="Settings are loading";
  const dir=options.dataDir ?? config.dataDir;
  try {
    const needed=(await d.query<{key_version:number}>("SELECT DISTINCT key_version FROM secrets")).map((r)=>r.key_version);
    useKeyring(options.keyring ?? loadKeyring(dir,needed));
    let legacy: Partial<StoredSettings> | undefined;
    let fingerprint:string|undefined;
    const file=path.join(dir,"settings.json");
    const [marker]=await d.query<{value:{fingerprint?:string}}>("SELECT value FROM app_settings WHERE domain='legacy_import'");
    if (!marker) {
      try {
        const contents=readFileSync(file,"utf8");
        fingerprint=createHash("sha256").update(contents).digest("hex");
        const parsed: unknown=JSON.parse(contents);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a settings object");
        legacy=parsed as Partial<StoredSettings>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { loadError=`Invalid legacy settings file: ${file}`; return; }
      }
    }
    await d.tx(async(q)=>{
      await q.query("SELECT pg_advisory_xact_lock(731401)");
      const [already]=await q.query("SELECT 1 FROM app_settings WHERE domain='legacy_import'");
      const initial=defaults(legacy);
      for (const domain of Object.keys(domains) as SettingsDomain[]) {
        const [exists]=await q.query("SELECT 1 FROM app_settings WHERE domain=$1",[domain]);
        if (!exists) await writeDomain(q,domain,initial);
      }
      if (!already) {
        if (legacy) {
          for (const [name,rec] of Object.entries(initial.envs)) await writeEnv(q,name,rec);
          await writeKeys(q,initial.apiKeys);
        }
        await q.query("INSERT INTO app_settings(domain,value,updated_at) VALUES('legacy_import',$1,$2)",[JSON.stringify({ imported:!!legacy,fingerprint }),Date.now()]);
      }
      await migratePlaintext(q);
    });
    // The marker commits first: a crash before rename cannot re-import or overwrite newer settings.
    const [imported]=await d.query<{value:{fingerprint?:string}}>("SELECT value FROM app_settings WHERE domain='legacy_import'");
    if (imported?.value.fingerprint) {
      try {
        const contents=readFileSync(file,"utf8");
        if (createHash("sha256").update(contents).digest("hex") === imported.value.fingerprint) {
          chmodSync(file,0o600); renameSync(file,`${file}.migrated.${Date.now()}`);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    await readSnapshot(d);
    loaded=true; loadError="";
  } catch (error) { loadError=(error as Error).message; }
}
export const settings = {
  get raw(): Readonly<StoredSettings> { return current; },
  readiness(): true | string { return loaded ? true : loadError; },
  version(domain: SettingsDomain): number { return versions[domain] ?? 0; },
  versions(): Record<SettingsDomain,number> { return Object.fromEntries((Object.keys(domains) as SettingsDomain[]).map((domain)=>[domain,this.version(domain)])) as Record<SettingsDomain,number>; },
  update(domain: SettingsDomain | Patch, patchOrOptions: Patch | WriteOptions | Record<string,unknown> = {}, options: WriteOptions = {}): Promise<void> {
    const input=patchOrOptions as Record<string,unknown>;
    const domainPatch=typeof domain === "string" && unwrapped.has(domain) && !Object.hasOwn(input,domains[domain][0]);
    const patch:Patch=typeof domain === "string" ? (domainPatch ? {[domains[domain][0]]:input} as Patch : input as Patch) : domain;
    const opts={...settingsWriteContext.getStore(),...(typeof domain === "string" ? options : patchOrOptions as WriteOptions)};
    return serial(async()=>{
      const d=store();
      const touched=typeof domain === "string" ? [domain] : (Object.keys(domains) as SettingsDomain[]).filter((key)=>domains[key].some((field)=>Object.hasOwn(patch,field)));
      await d.tx(async(q)=>{
        await q.query("SELECT pg_advisory_xact_lock(731401)");
        // Merge against the latest committed state while holding the writer lock.
        await readSnapshot(q);
        const next={...current,...patch};
        if (domainPatch && typeof domain === "string") {
          const field=domains[domain][0];
          Object.assign(next,{[field]:{...current[field] as object,...input}});
        }
        for (const key of touched) {
          const changed=domains[key].flatMap((field)=>{
            if (isDeepStrictEqual(current[field],next[field])) return [];
            if (!unwrapped.has(key)) return [field];
            const before=current[field] as unknown as Record<string,unknown>;
            const after=next[field] as unknown as Record<string,unknown>;
            return [...new Set([...Object.keys(before),...Object.keys(after)])].filter((name)=>!isDeepStrictEqual(before[name],after[name]));
          });
          if (changed.length || opts.expectVersion !== undefined) await writeDomain(q,key,next,opts,changed);
        }
        if (patch.apiKeys) await writeKeys(q,patch.apiKeys);
      });
      await readSnapshot(d);
    });
  },
  envKeys(): {env:string;keyHash:string}[] { return loaded ? envKeyHashes : []; },
  env(name: string): EnvRecord | undefined { return current.envs[name]; },
  setEnv(name: string, rec: EnvRecord): Promise<void> {
    return serial(async()=>{ const d=store(); await d.tx((q)=>writeEnv(q,name,rec)); await readSnapshot(d); });
  },
  patchEnv(name: string, patch: Partial<EnvRecord>): Promise<EnvRecord> {
    return serial(async()=>{
      const d=store();
      await d.tx(async(q)=>{
        const [exists]=await q.query("SELECT name FROM environments WHERE name=$1 FOR UPDATE",[name]);
        await readSnapshot(q);
        const rec={...(current.envs[name] ?? {createdAt:Date.now()}),...patch};
        await writeEnv(q,name,rec,exists ? patch : undefined);
      });
      await readSnapshot(d); return current.envs[name]!;
    });
  },
  deleteEnv(name: string): Promise<void> {
    return serial(async()=>{ const d=store(); await d.tx(async(q)=>{
      await q.query("DELETE FROM environments WHERE name=$1",[name]);
      await q.query("DELETE FROM secrets WHERE ref=ANY($1::text[])",[[`env/${name}/proxyKey`,`env/${name}/mcpToken`,`env/${name}/apiSession`]]);
    }); await readSnapshot(d); });
  },
  patchCodemapRepo(id:string,change:(repo:CodemapSettings["repos"][number])=>CodemapSettings["repos"][number]):Promise<CodemapSettings["repos"][number]|undefined> {
    return serial(async()=>{
      const d=store();
      const result=await d.tx(async(q)=>{
        await q.query("SELECT pg_advisory_xact_lock(731401)");
        await readSnapshot(q);
        const repo=current.codemaps.repos.find((r)=>r.id===id);
        if (!repo) return undefined;
        const next=change(repo); await writeCodemapRepo(q,next); return next;
      });
      await readSnapshot(d); return result;
    });
  },
  patchCodemapState(patch:Pick<Partial<CodemapSettings>,"pollError"|"lastPollAt">):Promise<void> {
    return serial(async()=>{
      const d=store();
      await d.tx(async(q)=>{
        const [row]=await q.query<{value:object}>("SELECT value FROM codemap_state WHERE id=1 FOR UPDATE");
        await q.query("INSERT INTO codemap_state(id,value) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET value=EXCLUDED.value",[JSON.stringify({...row?.value,...patch})]);
      });
      await readSnapshot(d);
    });
  },
  saveManagementKey(rec:ApiKeyRecord):Promise<void> {
    return serial(async()=>{
      const d=store();
      await d.tx(async(q)=>{
        await q.query("SELECT pg_advisory_xact_lock(731401)");
        const [existing]=await q.query("SELECT 1 FROM management_api_keys WHERE id=$1",[rec.id]);
        const [{count}]=await q.query<{count:number}>("SELECT count(*)::int AS count FROM management_api_keys");
        if (!existing && count>=50) throw new HttpError(409,"You can have at most 50 keys. Revoke one first.");
        await writeKeys(q,[rec],false);
      });
      await readSnapshot(d);
    });
  },
  editManagementKey(id:string,change:(current:ApiKeyRecord)=>ApiKeyRecord|string):Promise<ApiKeyRecord|string|undefined> {
    return serial(async()=>{
      const d=store();
      const result=await d.tx(async(q)=>{
        await q.query("SELECT pg_advisory_xact_lock(731401)");
        await readSnapshot(q);
        const rec=current.apiKeys.find((k)=>k.id===id);
        if (!rec) return undefined;
        const next=change(rec);
        if (typeof next !== "string") await writeKeys(q,[next],false);
        return next;
      });
      await readSnapshot(d); return result;
    });
  },
  removeManagementKey(id:string):Promise<void> {
    return serial(async()=>{const d=store();await d.tx(async(q)=>{await q.query("SELECT pg_advisory_xact_lock(731401)");await q.query("DELETE FROM management_api_keys WHERE id=$1",[id]);await q.query("DELETE FROM secrets WHERE ref=$1",[`mgmtkey/${id}/proxyKey`]);});await readSnapshot(d);});
  },
  async touchManagementKey(id:string,at:number): Promise<void> {
    const d=store(); await d.query("UPDATE management_api_keys SET last_used_at=$2 WHERE id=$1",[id,at]);
    current={...current,apiKeys:current.apiKeys.map((k)=>k.id===id ? {...k,lastUsedAt:at}:k)};
  },
  public(): Settings {
    const key = current.tsAuthKey;
    return {
      tsAuthKeySet: key !== "",
      tsAuthKeyHint: key ? `${key.slice(0, 14)}…${key.slice(-4)}` : undefined,
      hostnamePrefix: current.hostnamePrefix,
      image: current.image,
      pricing: current.pricing,
      proxyUrl: config.proxyUrl,
      authRequired: true,
      gitCredentials: current.gitCredentials
        .map((g) => ({ host: g.host, kind: g.kind ?? "token", ...(g.kind === "github-app" ? {appId: g.appId, installationId: g.installationId, hint: "RSA private key set"} : {}), customUsername: !!g.username, allowHttp: !!g.allowHttp, updatedAt: g.updatedAt }))
        .sort((a, b) => a.host.localeCompare(b.host)),
      gitAuthor: current.gitAuthor,
      giteaServers: current.giteaServers
        .map((g) => ({ url: g.url, isDefault: !!g.isDefault, updatedAt: g.updatedAt }))
        .sort((a, b) => a.url.localeCompare(b.url)),
      agentInstructions: current.agentInstructions,
      sandbox: publicSandbox(current.sandbox),
      ptero: publicPtero(current.ptero),
      mcpHubConfigured: config.mcpHubManagementKey !== "",
      resources: current.resources,
      smallModel: { model: current.smallModel.model },
    };
  },
};
