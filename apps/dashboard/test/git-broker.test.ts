import { generateKeyPairSync } from "node:crypto";
import type { Hono } from "hono";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildHubState, giteaServerId, newMcpToken, tokenHash, mcpHub } from "../server/mcphub.js";
import { DEFAULT_PTERO } from "../server/ptero.js";
import { validRepoGlobs } from "../server/git.js";
import { settings } from "../server/settings.js";
import { envs } from "../server/envs.js";
import { sessions, users, owners, directory } from "../server/users.js";
import { readAudit } from "../server/audit.js";
import { pullHubAudit } from "../server/hubaudit.js";
import { settingsDatabase } from "./helpers/settings.js";

const publicUrl="http://t3m-gateway:8318";
const gitCredentials=[{host:"github.com",token:"upstream-token",updatedAt:0}];
it("builds Git credentials, Gitea IDs, protected branches and owner scopes",()=>{
  const token=newMcpToken();
  const state=buildHubState({publicUrl,ptero:DEFAULT_PTERO,gitCredentials,giteaServers:[{url:"https://git.example.com",token:"gitea-token",updatedAt:0}],
    gitAccess:{defaultAllow:["public/*"],users:{person:["private/repo"]}},owners:{alice:"person",worker:"person"},
    envs:{alice:{createdAt:1,mcpToken:token},worker:{createdAt:1,mcpToken:token,role:"worker"},unowned:{createdAt:1,mcpToken:token}}});
  expect(state.modules.git).toEqual({hosts:[{host:"github.com",scheme:"https",auth:{kind:"token",username:"x-access-token",token:"upstream-token"}},{host:"git.example.com",scheme:"https",auth:{kind:"token",username:"git",token:"gitea-token"}}],gitea:[{id:giteaServerId("https://git.example.com/"),url:"https://git.example.com",token:"gitea-token"}],protectedBranches:["master","main"],defaultAllow:["public/*"]});
  expect(state.envs).toEqual([
    {name:"alice",tokenHash:tokenHash(token),modules:["git"],scopes:{git:{repos:["private/repo"]}}},
    {name:"unowned",tokenHash:tokenHash(token),modules:["git"],scopes:{git:{repos:["public/*"]}}},
    {name:"worker",tokenHash:tokenHash(token),modules:["git"],scopes:{git:{repos:["public/*"]}}},
  ]);
  expect(JSON.stringify(state)).not.toContain(token);
});
it("validates globs and fails closed for invalid saved scope data",()=>{
  expect(validRepoGlobs(["*","bloxblast/*","bloxblast/t3-manager"])).toBe(true);
  for(const globs of [["**"],["*/repo"],["Org/*"],["org/repo/extra"],["../repo"],"*"]) expect(validRepoGlobs(globs)).toBe(false);
  const state=buildHubState({publicUrl,ptero:DEFAULT_PTERO,gitCredentials,gitAccess:{defaultAllow:["**"],users:{alice:["org/**"]}},owners:{dev:"alice"},envs:{dev:{createdAt:1,mcpToken:newMcpToken()},worker:{createdAt:1,mcpToken:newMcpToken(),role:"worker"}}});
  expect(state.modules.git).toMatchObject({defaultAllow:[]});
  expect(state.envs.map((e)=>e.scopes?.git)).toEqual([{repos:[]},{repos:[]}]);
});
it("keeps the Git module off until a host or Gitea server is configured",()=>{
  expect(buildHubState({publicUrl,ptero:DEFAULT_PTERO,envs:{alice:{createdAt:1,mcpToken:newMcpToken()}}})).toMatchObject({modules:{},envs:[]});
});

let test:Awaited<ReturnType<typeof settingsDatabase>>;
let app:Hono;let adminId:string;let userId:string;let cookie:string;let userCookie:string;
const privateKey=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"}).toString().trim();
beforeAll(async()=>{
  test=await settingsDatabase();
  const admin=await users.create({username:"root",displayName:"Root",password:"password-1",role:"admin"},null);
  const user=await users.create({username:"alice",displayName:"Alice",password:"password-1",role:"user"},admin.id);
  adminId=admin.id;userId=user.id;
  cookie=`t3m_sid=${(await sessions.create(admin.id)).token}`;userCookie=`t3m_sid=${(await sessions.create(user.id)).token}`;
  app=(await import("../server/app.js")).app as Hono;
  vi.spyOn(envs,"syncGit").mockResolvedValue({synced:0,checks:[],failed:[],unchecked:[]});
  vi.spyOn(mcpHub,"configured","get").mockReturnValue(true);
  vi.spyOn(mcpHub,"pushState").mockResolvedValue({ok:true,envs:0});
});
afterAll(async()=>{vi.restoreAllMocks();await test.close();});
const request=(url:string,method="GET",body?:unknown,auth=cookie,version?:number)=>app.request(url,{method,headers:{cookie:auth,"content-type":"application/json",...(version===undefined?{}:{"if-match":String(version)})},body:body===undefined?undefined:JSON.stringify(body)});
it("enforces access-route RBAC and audits the committed policy",async()=>{
  for(const method of ["GET","PUT"]) {
    expect((await request("/api/git/access",method,undefined,"")).status).toBe(401);
    expect((await request("/api/git/access",method,undefined,userCookie)).status).toBe(403);
  }
  expect(await (await request("/api/git/access")).json()).toEqual({defaultAllow:["*"],users:{}});
  const policy={defaultAllow:["bloxblast/*"],users:{[userId]:["bloxblast/t3-manager"]}};
  const version=settings.version("gitAccess");
  const response=await request("/api/git/access","PUT",policy,cookie,version);
  expect(response.status).toBe(200);expect(await response.json()).toEqual(policy);
  expect((await test.db.query<{value:unknown}>("SELECT value FROM app_settings WHERE domain='gitAccess'"))[0].value).toEqual(policy);
  expect((await readAudit(test.db,{action:"settings.gitAccess"})).entries[0]).toMatchObject({actor:{id:adminId},detail:{changedKeys:expect.arrayContaining(["defaultAllow","users"])}});
  expect((await request("/api/git/access","PUT",policy,cookie,version)).status).toBe(409);
  for(const value of [{defaultAllow:["**"],users:{}},{defaultAllow:["*"],users:{bad:["*"]}},{defaultAllow:["*"],users:{[userId]:["org/*/repo"]}}]) expect((await request("/api/git/access","PUT",value)).status).toBe(400);
});
it("stores GitHub App PEM only as an encrypted secret and exposes public metadata",async()=>{
  const input={host:"github.com",kind:"github-app",appId:"123",installationId:"456",privateKey};
  expect((await request("/api/git/credentials","POST",input,userCookie)).status).toBe(403);
  const response=await request("/api/git/credentials","POST",input);
  expect(response.status).toBe(200);
  const view=await response.json();
  expect(view.settings.gitCredentials).toEqual([{host:"github.com",kind:"github-app",appId:"123",installationId:"456",hint:"RSA private key set",customUsername:false,allowHttp:false,updatedAt:expect.any(Number)}]);
  expect(JSON.stringify(view)).not.toContain("PRIVATE KEY");
  expect(settings.raw.gitCredentials[0]).toMatchObject({privateKey});
  const state=buildHubState({publicUrl,ptero:DEFAULT_PTERO,gitCredentials:settings.raw.gitCredentials,envs:{}});
  expect(state.modules.git).toMatchObject({hosts:[{host:"github.com",auth:{kind:"github-app",appId:"123",installationId:"456",privateKey}}]});
  const tables=["app_settings","environments","secrets","audit_log"];
  for(const table of tables) expect(JSON.stringify(await test.db.query(`SELECT * FROM ${table}`))).not.toContain("PRIVATE KEY");
  const [row]=await test.db.query<{value:{gitCredentials:{privateKey:unknown}[]}}>("SELECT value FROM app_settings WHERE domain='git'");
  expect(row.value.gitCredentials[0].privateKey).toHaveProperty("$secret");
  expect((await request("/api/git/credentials/github.com","PUT",{installationId:"789"})).status).toBe(200);
  expect(settings.raw.gitCredentials[0]).toMatchObject({privateKey,installationId:"789"});
  for(const patch of [{privateKey:"invalid"},{appId:"wrong"},{apiUrl:"http://api.example.com"}]) expect((await request("/api/git/credentials/github.com","PUT",patch)).status).toBe(400);
  expect((await request("/api/git/credentials/github.com","DELETE")).status).toBe(200);
});
it("issues encrypted per-env hub tokens and applies owner scopes on push",async()=>{
  await settings.update({gitCredentials});
  await settings.setEnv("dev",{createdAt:1});await owners.set("dev",userId,adminId);await directory.refresh();
  await envs.pushHubState();
  expect(settings.env("dev")?.mcpToken).toMatch(/^t3mh_/);
  expect(mcpHub.pushState).toHaveBeenLastCalledWith(expect.objectContaining({envs:[expect.objectContaining({name:"dev",modules:["git"],scopes:{git:{repos:["bloxblast/t3-manager"]}}})]}));
  expect(JSON.stringify(await test.db.query("SELECT * FROM environments"))).not.toContain(settings.env("dev")!.mcpToken!);
});
it("imports Git and Gitea hub audit actions with actor and environment",async()=>{
  await pullHubAudit({db:()=>test.db,configured:()=>true,ownerOf:()=>userId,fetch:async()=>({epoch:"git-audit",head:2,entries:[
    {seq:1,at:1,env:"dev",module:"git",action:"git.push",target:"github.com/org/repo",outcome:"ok",detail:{refs:[]}},
    {seq:2,at:2,env:"dev",module:"git",action:"gitea.POST",target:"/repos/org/repo/pulls",outcome:"ok",detail:{status:201}},
  ]})});
  const entries=(await readAudit(test.db,{action:"hub."})).entries;
  expect(entries.map((e)=>e.action)).toEqual(["hub.gitea.POST","hub.git.push"]);
  for(const entry of entries) expect(entry).toMatchObject({actor:{id:userId},detail:{env:"dev",module:"git"}});
});
