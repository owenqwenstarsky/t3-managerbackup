import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settingsDatabase } from "./helpers/settings.js";
import { audit, sessions, users } from "../server/users.js";
import { pruneAudit, readAudit } from "../server/audit.js";
import { settings } from "../server/settings.js";
import type { Hono } from "hono";

let test:Awaited<ReturnType<typeof settingsDatabase>>;
let app:Hono; let admin:string;let person:string;let cookie:string;let userCookie:string;
beforeAll(async()=>{
  test=await settingsDatabase();
  const a=await users.create({username:"root",displayName:"Root",password:"password-1",role:"admin"},null);
  const u=await users.create({username:"alice",displayName:"Alice",password:"password-1",role:"user"},a.id);
  admin=a.id;person=u.id;
  cookie=`t3m_sid=${(await sessions.create(a.id)).token}`;
  userCookie=`t3m_sid=${(await sessions.create(u.id)).token}`;
  app=(await import("../server/app.js")).app as Hono;
});
afterAll(async()=>{vi.restoreAllMocks();await test.close();});
beforeEach(async()=>{await test.db.query("DELETE FROM audit_log");});
const seed=(actor:string|null,action:string,target:string|null,detail:unknown,at:number)=>test.db.query("INSERT INTO audit_log(at,actor,action,target,detail) VALUES($1,$2,$3,$4,$5)",[at,actor,action,target,JSON.stringify(detail)]);
const request=(url:string,method="GET",body?:unknown,auth=cookie)=>app.request(url,{method,headers:{cookie:auth,"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
it("enforces admin access and validates retention settings",async()=>{
  for(const [method,url] of [["GET","/api/audit"],["GET","/api/audit/settings"],["PUT","/api/audit/settings"]]) {
    expect((await request(url,method,undefined,"")).status).toBe(401);
    expect((await request(url,method,undefined,userCookie)).status).toBe(403);
  }
  expect(await (await request("/api/audit/settings")).json()).toEqual({retentionDays:365});
  for(const retentionDays of [-1,3651,1.5]) expect((await request("/api/audit/settings","PUT",{retentionDays})).status).toBe(400);
  expect(await (await request("/api/audit/settings","PUT",{retentionDays:0})).json()).toEqual({retentionDays:0});
  expect((await test.db.query<{value:unknown}>("SELECT value FROM app_settings WHERE domain='audit'"))[0].value).toEqual({retentionDays:0});
});
it("pages by id and combines literal prefix, actor, target and time filters",async()=>{
  await seed(admin,"env.create","Alpha",{safe:true},100);
  await seed(person,"env.stop","beta",null,200);
  await seed(null,"hub.git.push","Alpha/repo",null,300);
  await seed(null,"env.update","Alpha",null,400);
  const first=await (await request("/api/audit?limit=2")).json();
  expect(first.entries.map((e:{action:string})=>e.action)).toEqual(["env.update","hub.git.push"]);
  expect(first.next).toBe(first.entries[1].id);
  const second=await (await request(`/api/audit?limit=2&before=${first.next}`)).json();
  expect(second.entries.map((e:{action:string})=>e.action)).toEqual(["env.stop","env.create"]);
  expect(second.entries[1].actor).toEqual({id:admin,username:"root"});expect(second.next).toBeNull();
  const filters=await readAudit(test.db,{actor:"system",action:"env.",target:"alpha",from:300,to:500});
  expect(filters.entries.map((e)=>e.action)).toEqual(["env.update"]);
  expect((await readAudit(test.db,{actor:person})).entries).toHaveLength(1);
  expect((await readAudit(test.db,{target:"%"})).entries).toEqual([]);
  for(const query of ["limit=201","before=no","actor=invalid","from=500&to=1"]) expect((await request(`/api/audit?${query}`)).status).toBe(400);
});
it("prunes old rows in batches and keeps forever at zero",async()=>{
  const now=1000*86400_000;
  await test.db.query("INSERT INTO audit_log(at,action) SELECT 0,'old' FROM generate_series(1,5001)");
  await seed(null,"new",null,null,now);
  expect(await pruneAudit(test.db,0,now)).toBe(0);
  expect(await pruneAudit(test.db,365,now)).toBe(5001);
  expect((await readAudit(test.db,{})).entries.map((e)=>e.action)).toEqual(["new"]);
});
it("records login success and failure without password data",async()=>{
  const login=await request("/api/login","POST",{username:"root",password:"password-1"},"");
  expect(login.status).toBe(200);
  const failed=await request("/api/login","POST",{username:"root",password:"wrong-secret-password"},"");
  expect(failed.status).toBe(401);
  const rows=await test.db.query<{action:string;detail:unknown}>("SELECT action,detail FROM audit_log ORDER BY id");
  expect(rows.map((r)=>r.action)).toEqual(["auth.login","auth.login_failed"]);
  expect(JSON.stringify(rows)).not.toContain("password");
  expect(rows[1].detail).toMatchObject({username:"root"});
});
it("records settings keys with the request actor and handles stale versions",async()=>{
  const version=settings.version("image");
  const response=await app.request("/api/settings",{method:"PUT",headers:{cookie,"content-type":"application/json","if-match":String(version)},body:JSON.stringify({image:"audited-image"})});
  expect(response.status).toBe(200);
  const stale=await app.request("/api/settings",{method:"PUT",headers:{cookie,"content-type":"application/json","if-match":String(version)},body:JSON.stringify({image:"stale-image"})});
  expect(stale.status).toBe(409);
  const entries=await readAudit(test.db,{action:"settings.image"});
  expect(entries.entries[0]).toMatchObject({actor:{id:admin},detail:{changedKeys:["image"]}});
});
it("records management and user API key creation and revocation",async()=>{
  const management=await (await request("/api/api-keys","POST",{name:"audit-mgmt",envs:"*",scopes:["models"]})).json();
  expect(management.key).toMatch(/^t3mk_/);
  expect((await request(`/api/api-keys/${management.apiKey.id}`,"DELETE")).status).toBe(200);
  const user=await (await request("/api/me/api-keys","POST",{name:"audit-user",envs:"*",scopes:["models"]},userCookie)).json();
  expect(user.key).toMatch(/^t3mk_/);
  expect((await request(`/api/me/api-keys/${user.apiKey.id}`,"DELETE",undefined,userCookie)).status).toBe(200);
  const entries=await readAudit(test.db,{action:"apikey."});
  expect(entries.entries.map((e)=>e.action)).toEqual(["apikey.revoke","apikey.create","apikey.revoke","apikey.create"]);
  expect(entries.entries.map((e)=>e.actor?.id)).toEqual([person,person,admin,admin]);
  expect(JSON.stringify(entries)).not.toContain(management.key);
  expect(JSON.stringify(entries)).not.toContain(user.key);
});
it("records Git and Gitea credential changes without tokens",async()=>{
  const {envs}=await import("../server/envs.js");
  vi.spyOn(envs,"syncGit").mockResolvedValue({synced:0,failed:[],checks:[],unchecked:[]});
  vi.spyOn(envs,"syncGitea").mockResolvedValue({synced:0,failed:[],checks:[],skipped:[],warnings:[],unchecked:[]});
  expect((await request("/api/git/credentials","POST",{host:"git.example.com",token:"private-git-token"})).status).toBe(200);
  expect((await request("/api/git/credentials/git.example.com","PUT",{token:"private-replacement"})).status).toBe(200);
  expect((await request("/api/git/credentials/git.example.com","DELETE")).status).toBe(200);
  expect((await request("/api/gitea/servers","POST",{url:"https://git.example.com",token:"private-gitea-token"})).status).toBe(200);
  expect((await request("/api/gitea/servers?url=https%3A%2F%2Fgit.example.com","DELETE")).status).toBe(200);
  const rows=await readAudit(test.db,{});
  const actions=rows.entries.filter((e)=>!e.action.startsWith("settings.")).map((e)=>e.action);
  expect(actions).toEqual(["gitea.server.remove","gitea.server.set","git.credential.remove","git.credential.set","git.credential.set"]);
  expect(JSON.stringify(rows)).not.toContain("private-");
});
