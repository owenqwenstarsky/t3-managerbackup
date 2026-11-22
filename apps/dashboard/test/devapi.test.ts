import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { StreamRegistry } from "../server/threadstream";
import type { ApiThread, ApiThreadPage, EnvSummary } from "../server/shared/types";
import type { DevApiDeps } from "../server/devapi";
import type { AdminDeps } from "../server/devapi-admin";
import type { ApiPrincipal } from "../server/apikeys";
import { PRESETS, scopesFor, type Scope } from "../server/shared/scopes";

// Keep developer API runtime data outside the checkout.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-devapi-"));
let createDevApi: typeof import("../server/devapi").createDevApi;
let HttpError: typeof import("../server/envs").HttpError;
beforeAll(async () => {
  ({ createDevApi } = await import("../server/devapi"));
  ({ HttpError } = await import("../server/envs"));
});

const KEY_ALL = "t3mk_all";
const KEY_DEV = "t3mk_dev";
const KEY_USER = "t3mk_user";
const KEY_MODELS = "t3mk_models";
const KEY_READONLY_ADMIN = "t3mk_monitor";
const KEY_SCOPED_ADMIN = "t3mk_scoped_admin";
const KEY_DISABLED = "t3mk_disabled";
const ALICE = "11111111-1111-4111-8111-111111111111";
const preset = (kind: "user" | "management", id: string): Scope[] => PRESETS[kind].find((p) => p.id === id)!.scopes;
const PRINCIPALS: Record<string, ApiPrincipal> = {
  [KEY_ALL]: { kind: "management", id: "all", name: "all", envs: "*", scopes: scopesFor("management"), createdBy: "admin-1" },
  [KEY_DEV]: { kind: "management", id: "dev", name: "dev", envs: ["dev"], scopes: preset("management", "threads") },
  [KEY_READONLY_ADMIN]: { kind: "management", id: "mon", name: "mon", envs: "*", scopes: preset("management", "monitor") },
  [KEY_SCOPED_ADMIN]: { kind: "management", id: "sc", name: "sc", envs: ["dev"], scopes: preset("management", "ops") },
  [KEY_USER]: { kind: "user", id: "ukey", name: "laptop", envs: "*", scopes: scopesFor("user"), userId: ALICE },
  [KEY_MODELS]: { kind: "user", id: "mkey", name: "models", envs: "*", scopes: preset("user", "models"), userId: ALICE },
};
const FAST = { activeMs: 5, idleMs: 5, maxBackoffMs: 20, maxFailures: 3, lingerMs: 10 };

const thread = (over: Partial<ApiThread> = {}): ApiThread => ({
  id: "t1", projectId: "p1", title: "T", status: "running", provider: null, model: null, runtimeMode: null, interactionMode: null, branch: null, worktreePath: null,
  latestRunId: "r1", activeRunId: "r1", pendingRequestCount: 0, itemCount: 2, settled: false, archived: false, createdAt: "", updatedAt: "", ...over,
});
const page = (after: number): ApiThreadPage => ({
  thread: thread(),
  runs: [],
  items: [0, 1].filter((p) => p > after).map((p) => ({ position: p, id: `i${p}`, runId: "r1", type: "assistant_message", status: "completed", title: null, text: `m${p}`, textTruncated: false, updatedAt: "u" })),
  nextPosition: null,
  hasMore: false,
});

function setup(over: Partial<DevApiDeps["threads"]> = {}, perKey = 5, extra: Partial<DevApiDeps> = {}) {
  const revoked = new Set<string>();
  const calls: { op: string; env: string; args: unknown }[] = [];
  const owners: Record<string, string> = { dev: ALICE };
  const streams = new StreamRegistry({ perKey, total: 10 }, FAST);
  const rec =
    (op: string, ret: unknown = undefined) =>
    async (...args: unknown[]) => (calls.push({ op, env: "", args }), ret);
  const admin = {
    envs: { create: rec("admin.envs.create", { name: "new" }), remove: rec("admin.envs.remove"), setOwner: rec("admin.envs.setOwner", { name: "dev" }), setFeatures: rec("admin.envs.setFeatures", {}) },
    users: {
      list: rec("admin.users.list", []),
      get: rec("admin.users.get", { id: ALICE }),
      create: rec("admin.users.create", { user: { id: "u" }, temporaryPassword: "x" }),
      update: rec("admin.users.update", { id: ALICE }),
      resetPassword: rec("admin.users.resetPassword", { user: { id: ALICE }, temporaryPassword: "y" }),
      remove: rec("admin.users.remove"),
    },
    limits: { policy: rec("admin.limits.policy", { enabled: false }), setPolicy: rec("admin.limits.setPolicy", { enabled: true }), usage: rec("admin.limits.usage", [{ userId: ALICE }]), reset: rec("admin.limits.reset", { userId: ALICE }) },
    proxy: {
      accounts: rec("admin.proxy.accounts", []),
      limits: rec("admin.proxy.limits", { accounts: [] }),
      setDisabled: rec("admin.proxy.setDisabled"),
      refresh: rec("admin.proxy.refresh"),
      verify: rec("admin.proxy.verify", { ok: true }),
      remove: rec("admin.proxy.remove"),
      resetCooldown: rec("admin.proxy.resetCooldown"),
      resetAllCooldowns: rec("admin.proxy.resetAllCooldowns", { reset: 1 }),
      resetCredit: rec("admin.proxy.resetCredit", {}),
      routing: rec("admin.proxy.routing", { strategy: "round-robin" }),
      setRouting: rec("admin.proxy.setRouting"),
      usage: rec("admin.proxy.usage", { totals: {} }),
    },
  } as unknown as AdminDeps;
  const deps: DevApiDeps = {
    keyActive: (id) => !revoked.has(id),
    authenticate: (k) => (k === KEY_DISABLED ? { ok: false, error: "This T3 Manager account is disabled" } : PRINCIPALS[k] ? { ok: true, principal: PRINCIPALS[k] } : undefined),
    ownerOf: (env) => owners[env],
    userInfo: (id) => (id === ALICE ? { id, username: "alice", displayName: "Alice" } : undefined),
    listEnvs: async () => [
      { name: "dev", phase: "ready", dockerState: "running", tailnet: { backendState: "Running", ips: [], url: "https://t3-dev.ts.net/" } } as EnvSummary,
      { name: "prod", phase: "stopped", dockerState: "exited" } as EnvSummary,
    ],
    envs: {
      get: async (env) => (calls.push({ op: "envs.get", env, args: null }), { name: env } as EnvSummary),
      logs: async (env, tail) => (calls.push({ op: "envs.logs", env, args: tail }), "log line\n"),
      action: async (env, action) => void calls.push({ op: "envs.action", env, args: action }),
      update: async (env) => (calls.push({ op: "envs.update", env, args: null }), { name: env } as EnvSummary),
    },
    threads: {
      projects: async (env) => (calls.push({ op: "projects", env, args: null }), [{ id: "p1", title: "P", workspaceRoot: "/w" }]),
      list: async (env, args) => (calls.push({ op: "list", env, args }), { threads: [thread()], nextCursor: null }),
      create: async (env, args) => (calls.push({ op: "create", env, args }), { threadId: "t9", projectId: "p1", runId: "r1" }),
      read: async (env, id, opts) => {
        calls.push({ op: "read", env, args: { id, ...opts, signal: undefined } });
        if (id === "missing") throw new HttpError(404, "Thread missing is no longer available.");
        return page(opts.after ?? -1);
      },
      send: async (env, id, args) => (calls.push({ op: "send", env, args: { id, ...args } }), { runId: "r2", delivery: "queued" }),
      ...over,
    },
    usage: async (userId) => (calls.push({ op: "usage", env: "", args: userId }), { userId } as never),
    admin,
    streams,
    pingMs: 50,
    ...extra,
  };
  const app = createDevApi(deps);
  const req = (p: string, init: RequestInit & { key?: string | null } = {}) => {
    const headers = new Headers(init.headers);
    if (init.key !== null) headers.set("authorization", `Bearer ${init.key ?? KEY_ALL}`);
    if (init.body) headers.set("content-type", "application/json");
    return app.request(p, { ...init, headers });
  };
  return { app, req, calls, streams, revoked, owners };
}

describe("developer API auth", () => {
  it("requires a valid key", async () => {
    const { req } = setup();
    const none = await req("/envs", { key: null });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/Bearer/);
    expect((await req("/envs", { key: "t3mk_wrong" })).status).toBe(401);
    expect((await req("/me")).status).toBe(200);
  });

  it("hides environments outside the key's scope", async () => {
    const { req, calls } = setup();
    expect(await (await req("/envs", { key: KEY_DEV })).json()).toEqual({ envs: [{ name: "dev", phase: "ready", running: true, url: "https://t3-dev.ts.net/" }] });
    const r = await req("/envs/prod/threads", { key: KEY_DEV });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "No environment named prod" });
    expect(calls).toEqual([]);
    expect((await req("/envs/..%2Fx/threads")).status).toBe(404);
  });

  it("answers unknown paths with JSON 404", async () => {
    const { req } = setup();
    const r = await req("/nope");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "Not found" });
  });
});

describe("developer API threads", () => {
  it("lists projects and threads with filters", async () => {
    const { req, calls } = setup();
    expect(await (await req("/envs/dev/projects")).json()).toEqual({ projects: [{ id: "p1", title: "P", workspaceRoot: "/w" }] });
    const r = await req("/envs/dev/threads?status=running,completed&limit=10&projectId=p1");
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "list", env: "dev", args: { projectId: "p1", statuses: ["running", "completed"], cursor: undefined, limit: 10 } });
    expect((await req("/envs/dev/threads?status=bogus")).status).toBe(400);
    expect((await req("/envs/dev/threads?limit=0")).status).toBe(400);
  });

  it("creates threads, validating the body", async () => {
    const { req, calls } = setup();
    const ok = await req("/envs/dev/threads", { method: "POST", body: JSON.stringify({ projectId: "p1", message: "Fix it", runtimeMode: "auto" }) });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ threadId: "t9", projectId: "p1", runId: "r1" });
    expect(calls.at(-1)).toMatchObject({ op: "create", env: "dev", args: { projectId: "p1", message: "Fix it", runtimeMode: "auto" } });

    const both = await req("/envs/dev/threads", { method: "POST", body: JSON.stringify({ projectId: "p1", scratch: true, message: "x" }) });
    expect(both.status).toBe(400);
    expect((await both.json()).error).toMatch(/projectId or scratch/);
    expect((await req("/envs/dev/threads", { method: "POST", body: JSON.stringify({ projectId: "p1", message: "  " }) })).status).toBe(400);
    expect((await req("/envs/dev/threads", { method: "POST", body: JSON.stringify({ projectId: "p1", message: "x", runtimeMode: "yolo" }) })).status).toBe(400);
    expect((await req("/envs/dev/threads", { method: "POST", body: "not json" })).status).toBe(400);
  });

  it("rejects oversized bodies before parsing them", async () => {
    const { req, calls } = setup();
    const before = calls.length;
    const huge = await req("/envs/dev/threads", { method: "POST", body: JSON.stringify({ projectId: "p1", message: "x".repeat(2_000_000) }) });
    expect(huge.status).toBe(413);
    expect(calls.length).toBe(before);
    // The largest valid message still fits, even when every character is escaped.
    const escaped = await req("/envs/dev/threads", { method: "POST", body: JSON.stringify({ projectId: "p1", message: "\u0001".repeat(120_000) }) });
    expect(escaped.status).toBe(201);
  });

  it("reads a thread and sends messages", async () => {
    const { req, calls } = setup();
    const r = await req("/envs/dev/threads/t1?view=activity&after=0&limit=5&fullText=1");
    expect(r.status).toBe(200);
    expect((await r.json()).items.map((i: { position: number }) => i.position)).toEqual([1]);
    expect(calls.at(-1)).toMatchObject({ op: "read", args: { id: "t1", view: "activity", after: 0, limit: 5, fullText: true } });
    expect((await req("/envs/dev/threads/t1?view=bogus")).status).toBe(400);
    expect((await req("/envs/dev/threads/missing")).status).toBe(404);

    const s = await req("/envs/dev/threads/t1/messages", { method: "POST", body: JSON.stringify({ message: "and tests", mode: "steer" }) });
    expect(s.status).toBe(202);
    expect(await s.json()).toEqual({ runId: "r2", delivery: "queued" });
    expect(calls.at(-1)).toMatchObject({ op: "send", args: { id: "t1", message: "and tests", mode: "steer" } });
  });
});

/** Reads SSE frames until `stop` returns true, then cancels the stream. */
async function readSse(res: Response, stop: (frames: string[]) => boolean): Promise<string[]> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const frames: string[] = [];
  const deadline = Date.now() + 3000;
  while (!stop(frames)) {
    if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(frames)}`);
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      frames.push(buf.slice(0, i));
      buf = buf.slice(i + 2);
    }
  }
  await reader.cancel();
  return frames;
}

describe("developer API events (SSE)", () => {
  it("streams a snapshot and the items after the start position, with ids", async () => {
    const { req } = setup();
    const res = await req("/envs/dev/threads/t1/events?replay=all");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const frames = await readSse(res, (f) => f.filter((x) => x.includes("item.added")).length === 2);
    expect(frames[0]).toMatch(/^event: thread\ndata: \{.*"id":"t1"/);
    expect(frames[1]).toBe(`event: item.added\ndata: ${JSON.stringify(page(-1).items[0])}\nid: 0`);
    expect(frames[2]).toMatch(/^event: item.added\n.*\nid: 1$/);
  });

  it("resumes after Last-Event-ID, and by default starts at the end", async () => {
    const { req } = setup();
    const resumed = await readSse(await req("/envs/dev/threads/t1/events", { headers: { "last-event-id": "0" } }), (f) => f.some((x) => x.includes("item.added")));
    expect(resumed.filter((x) => x.includes("item.added"))).toEqual([expect.stringMatching(/id: 1$/)]);
    const fresh = await readSse(await req("/envs/dev/threads/t1/events"), (f) => f.some((x) => x.startsWith(": ping")));
    expect(fresh.some((x) => x.includes("item.added"))).toBe(false);
    expect(fresh[0]).toMatch(/^event: thread/);
  });

  it("closes open streams when their key is revoked", async () => {
    const { req, revoked } = setup();
    const res = await req("/envs/dev/threads/t1/events");
    revoked.add("all");
    const frames = await readSse(res, (f) => f.some((x) => x.includes("event: error")));
    expect(frames.find((x) => x.includes("event: error"))).toContain("The API key was revoked");
  });

  it("closes a user key's stream when its user no longer owns the environment", async () => {
    const { req, owners } = setup();
    const res = await req("/envs/dev/threads/t1/events", { key: KEY_USER });
    expect(res.status).toBe(200);
    owners.dev = "someone-else";
    const frames = await readSse(res, (f) => f.some((x) => x.includes("event: error")));
    expect(frames.find((x) => x.includes("event: error"))).toContain("no longer covers this environment");
  });

  it("closes a stream when an edit takes away its environment or threads:read", async () => {
    for (const edit of [{ envs: ["other"] }, { scopes: ["models"] as Scope[] }]) {
      let now: ApiPrincipal | undefined = PRINCIPALS[KEY_ALL];
      const { req } = setup({}, 5, { current: () => now });
      const res = await req("/envs/dev/threads/t1/events");
      expect(res.status).toBe(200);
      now = { ...PRINCIPALS[KEY_ALL], ...edit };
      const frames = await readSse(res, (f) => f.some((x) => x.includes("event: error")));
      expect(frames.find((x) => x.includes("event: error"))).toMatch(/no longer covers this environment|no longer has the threads:read scope/);
    }
  });

  it("checks the thread first, and limits open streams per key", async () => {
    const { req } = setup({}, 1);
    expect((await req("/envs/dev/threads/missing/events")).status).toBe(404);
    const first = await req("/envs/dev/threads/t1/events");
    const second = await req("/envs/dev/threads/t1/events");
    expect(second.status).toBe(429);
    await readSse(first, (f) => f.length > 0);
    // Closing the first stream frees its slot.
    for (let i = 0; i < 50; i++) {
      const again = await req("/envs/dev/threads/t1/events");
      if (again.status === 200) {
        await again.body!.cancel();
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("stream slot was not released");
  });
});

describe("developer API scopes", () => {
  it("answers 403 naming the missing scope", async () => {
    const { req, calls } = setup();
    const r = await req("/envs/dev/threads", { key: KEY_MODELS });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "This key doesn't have the threads:read scope" });
    expect((await req("/envs", { key: KEY_MODELS })).status).toBe(403);
    expect((await req("/envs/dev/start", { method: "POST", key: KEY_DEV })).status).toBe(403);
    expect((await req("/envs/dev/threads", { method: "POST", key: KEY_READONLY_ADMIN, body: JSON.stringify({ projectId: "p1", message: "x" }) })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("reports the key's kind, scopes and user on /me", async () => {
    const { req } = setup();
    expect(await (await req("/me", { key: KEY_MODELS })).json()).toEqual({
      id: "mkey",
      name: "models",
      kind: "user",
      envs: "*",
      scopes: ["models", "usage:read"],
      user: { id: ALICE, username: "alice", displayName: "Alice" },
    });
    expect((await (await req("/me")).json()).kind).toBe("management");
  });

  it("refuses keys of disabled users with the reason", async () => {
    const { req } = setup();
    const r = await req("/me", { key: KEY_DISABLED });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: "This T3 Manager account is disabled" });
  });

  it("limits user keys to environments their user owns right now", async () => {
    const { req, owners, calls } = setup();
    expect((await (await req("/envs", { key: KEY_USER })).json()).envs.map((e: { name: string }) => e.name)).toEqual(["dev"]);
    expect((await req("/envs/prod/threads", { key: KEY_USER })).status).toBe(404);
    expect((await req("/envs/dev/threads", { key: KEY_USER })).status).toBe(200);
    // Giving the environment to someone else cuts the key off at once.
    owners.dev = "someone-else";
    expect((await req("/envs/dev/threads", { key: KEY_USER })).status).toBe(404);
    expect((await (await req("/envs", { key: KEY_USER })).json()).envs).toEqual([]);
    expect(calls.filter((c) => c.op === "list")).toHaveLength(1);
  });

  it("controls environments with envs:read and envs:control", async () => {
    const { req, calls } = setup();
    expect((await req("/envs/dev", { key: KEY_USER })).status).toBe(200);
    expect(await (await req("/envs/dev/logs?tail=20", { key: KEY_USER })).text()).toBe("log line\n");
    expect((await req("/envs/dev/logs?tail=0", { key: KEY_USER })).status).toBe(400);
    expect((await req("/envs/dev/restart", { method: "POST", key: KEY_USER })).status).toBe(200);
    expect((await req("/envs/dev/update", { method: "POST", key: KEY_USER })).status).toBe(200);
    expect(calls).toEqual([
      { op: "envs.get", env: "dev", args: null },
      { op: "envs.logs", env: "dev", args: 20 },
      { op: "envs.action", env: "dev", args: "restart" },
      { op: "envs.update", env: "dev", args: null },
    ]);
  });

  it("returns a user key's own usage, and refuses it for management keys", async () => {
    const { req } = setup();
    expect(await (await req("/usage", { key: KEY_USER })).json()).toEqual({ userId: ALICE });
    expect((await req("/usage", { key: KEY_ALL })).status).toBe(403);
  });
});

describe("developer API admin routes (management keys)", () => {
  it("are refused to user keys and to keys without the scope", async () => {
    const { req, calls } = setup();
    expect((await req("/users", { key: KEY_USER })).status).toBe(403);
    expect((await req("/accounts", { key: KEY_DEV })).status).toBe(403);
    expect((await req("/users/" + ALICE, { method: "DELETE", key: KEY_READONLY_ADMIN })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("manage environments, with environment scope", async () => {
    const { req, calls } = setup();
    const created = await req("/envs", { method: "POST", body: JSON.stringify({ name: "new", ownerId: ALICE }) });
    expect(created.status).toBe(201);
    expect(calls.at(-1)).toEqual({ op: "admin.envs.create", env: "", args: [{ name: "new", ownerId: ALICE }, "admin-1"] });
    // A key limited to some environments can't create one, nor touch others.
    expect((await req("/envs", { method: "POST", key: KEY_SCOPED_ADMIN, body: JSON.stringify({ name: "x" }) })).status).toBe(403);
    expect((await req("/envs/prod", { method: "DELETE", key: KEY_SCOPED_ADMIN })).status).toBe(404);
    expect((await req("/envs/dev?purge=1", { method: "DELETE", key: KEY_SCOPED_ADMIN })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.envs.remove", env: "", args: ["dev", true] });
    expect((await req("/envs/dev/owner", { method: "PUT", body: JSON.stringify({ userId: null }) })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.envs.setOwner", env: "", args: ["dev", null, "admin-1"] });
    expect((await req("/envs/dev/features", { method: "PUT", body: JSON.stringify({ ptero: true }) })).status).toBe(200);
  });

  it("manage users and limits", async () => {
    const { req, calls } = setup();
    expect(await (await req("/users")).json()).toEqual({ users: [] });
    expect((await req("/users", { method: "POST", body: JSON.stringify({ username: "bob", displayName: "Bob", role: "user" }) })).status).toBe(201);
    expect((await req(`/users/${ALICE}`, { method: "PATCH", body: JSON.stringify({ disabled: true }) })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.users.update", env: "", args: [ALICE, { disabled: true }, "admin-1"] });
    expect((await req(`/users/${ALICE}/password`, { method: "POST" })).status).toBe(200);
    expect((await req(`/users/${ALICE}`, { method: "DELETE" })).status).toBe(200);
    expect((await req("/users/not-a-uuid")).status).toBe(404);
    expect(await (await req("/users/usage", { key: KEY_READONLY_ADMIN })).json()).toEqual({ users: [{ userId: ALICE }], policy: { enabled: false } });
    expect((await req(`/users/${ALICE}/usage`, { key: KEY_READONLY_ADMIN })).status).toBe(200);
    expect((await req(`/users/${ALICE}/reset`, { method: "POST", body: JSON.stringify({ windows: ["5h"] }) })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.limits.reset", env: "", args: [ALICE, ["5h"], "admin-1"] });
    expect((await req("/limits", { method: "PUT", body: JSON.stringify({ enabled: true, fiveHourMicros: 5_000_000, weeklyMicros: null }) })).status).toBe(200);
    expect((await req("/limits", { method: "PUT", key: KEY_READONLY_ADMIN, body: JSON.stringify({ enabled: true, fiveHourMicros: 1, weeklyMicros: null }) })).status).toBe(403);
  });

  it("administer the model proxy", async () => {
    const { req, calls } = setup();
    expect((await req("/accounts", { key: KEY_READONLY_ADMIN })).status).toBe(200);
    expect((await req("/accounts/limits?id=a1", { key: KEY_READONLY_ADMIN })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.proxy.limits", env: "", args: [{ id: "a1" }] });
    expect((await req("/accounts/limits/refresh", { method: "POST" })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.proxy.limits", env: "", args: [{ refresh: true, id: undefined }] });
    expect((await req("/accounts/claude-a.json/disabled", { method: "POST", body: JSON.stringify({ disabled: true }) })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.proxy.setDisabled", env: "", args: ["claude-a.json", true] });
    expect((await req("/accounts/claude-a.json/cooldown/reset", { method: "POST" })).status).toBe(200);
    expect((await req("/accounts/cooldowns/reset", { method: "POST" })).status).toBe(200);
    expect((await req("/accounts/claude-a.json", { method: "DELETE", key: KEY_READONLY_ADMIN })).status).toBe(403);
    expect((await req("/routing", { method: "PUT", body: JSON.stringify({ strategy: "fill-first" }) })).status).toBe(200);
    expect((await req("/usage/summary?from=1&to=2", { key: KEY_READONLY_ADMIN })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "admin.proxy.usage", env: "", args: ["summary", { from: "1", to: "2" }] });
  });
});

describe("developer API model endpoints", () => {
  type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
  function withCpa(reply: (seen: Seen) => Response = () => Response.json({ ok: true }), enabled = true) {
    const seen: Seen[] = [];
    const upstream: string[] = [];
    const fakeFetch = (async (url: URL, init: RequestInit) => {
      const body = init.body ? await new Response(init.body).text() : "";
      const s = { url: String(url), method: String(init.method), headers: Object.fromEntries(new Headers(init.headers).entries()), body };
      seen.push(s);
      return reply(s);
    }) as unknown as typeof fetch;
    const t = setup({}, 5, {
      cpa: {
        enabled: () => enabled,
        proxyUrl: "http://proxy:8317",
        // The fetch is faked: never probe a real host named "proxy".
        waitMs: 0,
        upstreamKey: async (p) => (upstream.push(p.id), `t3m-api-${p.id}`),
        fetch: fakeFetch,
      },
    });
    return { ...t, seen, upstream };
  }

  it("forwards OpenAI routes with the key's own proxy key and no caller credentials", async () => {
    const { req, seen, upstream } = withCpa();
    const r = await req("/cpa/openai/chat/completions?key=stolen&x=1", {
      method: "POST",
      key: KEY_USER,
      headers: { "x-api-key": "t3mk_other", cookie: "s=1", "openai-beta": "assistants=v2" },
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(upstream).toEqual(["ukey"]);
    expect(seen[0]).toMatchObject({ url: "http://proxy:8317/v1/chat/completions?x=1", method: "POST", body: JSON.stringify({ model: "gpt-5", messages: [] }) });
    expect(seen[0].headers.authorization).toBe("Bearer t3m-api-ukey");
    expect(seen[0].headers["x-api-key"]).toBeUndefined();
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers["openai-beta"]).toBe("assistants=v2");
    // A leading v1/ works too.
    expect((await req("/cpa/openai/v1/models", { key: KEY_USER })).status).toBe(200);
    expect(seen[1].url).toBe("http://proxy:8317/v1/models");
  });

  it("accepts x-api-key on the model endpoints only, and adds anthropic-version to model lists", async () => {
    const { req, seen } = withCpa();
    const r = await req("/cpa/anthropic/v1/messages", { method: "POST", key: null, headers: { "x-api-key": KEY_MODELS, "anthropic-version": "2023-06-01" }, body: "{}" });
    expect(r.status).toBe(200);
    expect(seen[0].url).toBe("http://proxy:8317/v1/messages");
    expect(seen[0].headers.authorization).toBe("Bearer t3m-api-mkey");
    await req("/cpa/anthropic/v1/models", { key: KEY_MODELS });
    expect(seen[1].headers["anthropic-version"]).toBe("2023-06-01");
    expect((await req("/me", { key: null, headers: { "x-api-key": KEY_MODELS } })).status).toBe(401);
  });

  it("forwards Gemini routes, taking the key from x-goog-api-key or ?key= and never passing it on", async () => {
    const { req, seen } = withCpa();
    const r = await req("/cpa/google/v1beta/models/gemini-3.8-flash:generateContent", { method: "POST", key: null, headers: { "x-goog-api-key": KEY_MODELS }, body: "{}" });
    expect(r.status).toBe(200);
    expect(seen[0].url).toBe("http://proxy:8317/v1beta/models/gemini-3.8-flash:generateContent");
    expect(seen[0].headers["x-goog-api-key"]).toBe("t3m-api-mkey");
    expect(seen[0].headers.authorization).toBe("Bearer t3m-api-mkey");
    expect((await req(`/cpa/google/models?key=${KEY_MODELS}`, { key: null })).status).toBe(200);
    expect(seen[1].url).toBe("http://proxy:8317/v1beta/models");
    expect((await req(`/me?key=${KEY_MODELS}`, { key: null })).status).toBe(401);
  });

  it("needs the models scope and an allowed route", async () => {
    const { req, seen } = withCpa();
    expect((await req("/cpa/openai/chat/completions", { method: "POST", key: KEY_DEV, body: "{}" })).status).toBe(403);
    expect((await req("/cpa/openai/messages", { method: "POST", key: KEY_USER, body: "{}" })).status).toBe(404);
    expect((await req("/cpa/anthropic/chat/completions", { method: "POST", key: KEY_USER, body: "{}" })).status).toBe(404);
    expect((await req("/cpa/openai/models", { method: "DELETE", key: KEY_USER })).status).toBe(404);
    expect((await req("/cpa/gemini/models", { key: KEY_USER })).status).toBe(404);
    expect((await req("/cpa/openai/..%2F..%2Fv0/management/config", { key: KEY_USER })).status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("passes upstream errors through, and streams", async () => {
    const limited = withCpa(() => Response.json({ error: { message: "T3 Manager usage limit reached (5-hour)." } }, { status: 429, headers: { "retry-after": "60" } }));
    const r = await limited.req("/cpa/openai/responses", { method: "POST", key: KEY_USER, body: "{}" });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    expect((await r.json()).error.message).toMatch(/usage limit/);

    const sse = withCpa(
      () =>
        new Response(
          new ReadableStream({
            start(ctl) {
              ctl.enqueue(new TextEncoder().encode("data: {\"a\":1}\n\n"));
              ctl.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              ctl.close();
            },
          }),
          { headers: { "content-type": "text/event-stream", "content-encoding": "gzip" } },
        ),
    );
    const s = await sse.req("/cpa/openai/chat/completions", { method: "POST", key: KEY_USER, body: "{}" });
    expect(s.headers.get("content-type")).toBe("text/event-stream");
    expect(s.headers.get("content-encoding")).toBeNull();
    expect(s.headers.get("x-accel-buffering")).toBe("no");
    expect(await s.text()).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
  });

  it("registers the key again after the proxy refuses it", async () => {
    const rejected: string[] = [];
    const t = setup({}, 5, {
      cpa: {
        enabled: () => true,
        proxyUrl: "http://proxy:8317",
        // The fetch is faked: never probe a real host named "proxy".
        waitMs: 0,
        upstreamKey: async (p) => `t3m-api-${p.id}`,
        rejected: (k) => void rejected.push(k),
        fetch: (async () => Response.json({ error: { message: "Invalid API key" } }, { status: 401 })) as unknown as typeof fetch,
      },
    });
    expect((await t.req("/cpa/openai/models", { key: KEY_USER })).status).toBe(401);
    expect(rejected).toEqual(["t3m-api-ukey"]);
  });

  it("answers 503 when the proxy isn't set up, and 502 when it's down", async () => {
    const off = withCpa(undefined, false);
    expect((await off.req("/cpa/openai/models", { key: KEY_USER })).status).toBe(503);
    const down = withCpa(() => {
      throw new Error("ECONNREFUSED");
    });
    const r = await down.req("/cpa/openai/models", { key: KEY_USER });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toMatch(/couldn't be reached/);
  });

  it("waits for a restarting proxy before registering the key", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const proxy = createServer((_req, res) => res.end());
    let upWhenRegistered: boolean | undefined;
    const t = setup({}, 5, {
      cpa: {
        enabled: () => true,
        proxyUrl: `http://127.0.0.1:${port}`,
        waitMs: 10_000,
        upstreamKey: async (p) => { upWhenRegistered = proxy.listening; return `t3m-api-${p.id}`; },
        fetch: (async () => Response.json({ ok: true })) as unknown as typeof fetch,
      },
    });
    try {
      const pending = t.req("/cpa/openai/models", { key: KEY_USER });
      await new Promise((r) => setTimeout(r, 300));
      expect(upWhenRegistered).toBeUndefined();
      await new Promise<void>((r) => proxy.listen(port, "127.0.0.1", r));
      expect((await pending).status).toBe(200);
      expect(upWhenRegistered).toBe(true);
    } finally { await new Promise((r) => proxy.close(r)); }
  });

  it("allows bodies above the JSON limit on model routes", async () => {
    const { req, seen } = withCpa();
    const big = JSON.stringify({ model: "m", input: "x".repeat(3_000_000) });
    expect((await req("/cpa/openai/responses", { method: "POST", key: KEY_USER, body: big })).status).toBe(200);
    expect(seen[0].body.length).toBe(big.length);
  });
});

describe("boards and code maps", () => {
  function withBoards() {
    const calls: { op: string; args: unknown[] }[] = [];
    const board = {
      key: "T3M",
      statuses: [
        { id: "s-todo", name: "Todo", category: "todo" },
        { id: "s-review", name: "In review", category: "review" },
      ],
      items: [],
    };
    const t = setup({}, 5, {
      boards: {
        list: async () => [{ key: "T3M", title: "T3 Manager" }] as never,
        get: async (key) => {
          if (key !== "T3M") throw new HttpError(404, "No board");
          return board as never;
        },
        idOf: async (ref) => {
          if (ref.toUpperCase() !== "T3M-1") throw new HttpError(404, `No card ${ref}`);
          return "item-1";
        },
        item: async (id) => ({ id, ref: "T3M-1", contentVersion: 4 }) as never,
        create: async (...args) => (calls.push({ op: "create", args }), { id: "item-2", ref: "T3M-2" } as never),
        update: async (...args) => (calls.push({ op: "update", args }), { id: "item-1" } as never),
        comment: async (...args) => (calls.push({ op: "comment", args }), { id: "item-1" } as never),
      },
      codemaps: {
        list: async () => [{ id: "core", title: "Core", cloneUrl: "https://g/core", status: "current" }],
        get: async (id, part) => ({ repo: { id, title: "Core", cloneUrl: "https://g/core", status: "current" }, commit: "abc", revision: 3, parts: ["web"], text: part ? "# web" : "# Core" }),
      },
    });
    return { ...t, boardCalls: calls };
  }

  it("lists boards and reads cards with boards:read", async () => {
    const { req } = withBoards();
    expect(await (await req("/boards", { key: KEY_USER })).json()).toEqual({ boards: [{ key: "T3M", title: "T3 Manager" }] });
    expect((await req("/boards/t3m", { key: KEY_USER })).status).toBe(200);
    expect(await (await req("/boards/items/t3m-1", { key: KEY_USER })).json()).toMatchObject({ ref: "T3M-1" });
    expect((await req("/boards/items/T3M-99", { key: KEY_USER })).status).toBe(404);
    expect((await req("/boards", { key: KEY_MODELS })).status).toBe(403);
  });

  it("creates, edits and comments on cards as the key's user, with boards:write", async () => {
    const { req, boardCalls } = withBoards();
    const created = await req("/boards/T3M/items", { method: "POST", key: KEY_USER, body: JSON.stringify({ title: "From CI", body: "Build broke", status: "todo", labels: ["ci"] }) });
    expect(created.status).toBe(201);
    expect(boardCalls[0]?.args).toEqual(["T3M", { title: "From CI", body: "Build broke", statusId: "s-todo", priority: undefined, labels: ["ci"], repo: undefined }, { kind: "user", userId: ALICE }]);
    expect((await req("/boards/T3M/items", { method: "POST", key: KEY_USER, body: JSON.stringify({ title: "x", status: "Nope" }) })).status).toBe(400);

    await req("/boards/items/T3M-1", { method: "PATCH", key: KEY_USER, body: JSON.stringify({ title: "Renamed", status: "In review" }) });
    expect(boardCalls.at(-1)?.args).toEqual(["item-1", { contentVersion: 4, title: "Renamed", body: undefined, repo: undefined, statusId: "s-review", priority: undefined, labels: undefined }, { kind: "user", userId: ALICE }]);
    await req("/boards/items/T3M-1", { method: "PATCH", key: KEY_USER, body: JSON.stringify({ status: "todo" }) });
    expect(boardCalls.at(-1)?.args[1]).not.toHaveProperty("contentVersion");

    expect((await req("/boards/items/T3M-1/comments", { method: "POST", key: KEY_ALL, body: JSON.stringify({ body: "Deployed." }) })).status).toBe(201);
    // A management key acts as the admin who made it.
    expect(boardCalls.at(-1)?.args).toEqual(["item-1", "Deployed.", { kind: "user", userId: "admin-1" }]);
    // The monitoring preset reads but doesn't write.
    expect((await req("/boards/items/T3M-1/comments", { method: "POST", key: KEY_READONLY_ADMIN, body: JSON.stringify({ body: "x" }) })).status).toBe(403);
    expect((await req("/boards", { key: KEY_READONLY_ADMIN })).status).toBe(200);
  });

  it("reads code maps and their parts with codemaps:read", async () => {
    const { req } = withBoards();
    expect(await (await req("/codemaps", { key: KEY_USER })).json()).toMatchObject({ repos: [{ id: "core" }] });
    expect(await (await req("/codemaps/core?part=web", { key: KEY_USER })).json()).toMatchObject({ commit: "abc", parts: ["web"], text: "# web" });
    expect((await req("/codemaps", { key: KEY_MODELS })).status).toBe(403);
  });

  it("answers 503 when boards aren't wired in", async () => {
    const { req } = setup();
    expect((await req("/boards", { key: KEY_USER })).status).toBe(503);
  });
});
