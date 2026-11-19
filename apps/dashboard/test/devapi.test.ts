import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { StreamRegistry } from "../server/threadstream";
import type { ApiThread, ApiThreadPage, EnvSummary } from "../server/shared/types";
import type { DevApiDeps } from "../server/devapi";

// devapi imports envs → settings, which writes settings.json on import.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-devapi-"));
let createDevApi: typeof import("../server/devapi").createDevApi;
let HttpError: typeof import("../server/envs").HttpError;
beforeAll(async () => {
  ({ createDevApi } = await import("../server/devapi"));
  ({ HttpError } = await import("../server/envs"));
});

const KEY_ALL = "t3mk_all";
const KEY_DEV = "t3mk_dev";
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

function setup(over: Partial<DevApiDeps["threads"]> = {}, perKey = 5) {
  const revoked = new Set<string>();
  const calls: { op: string; env: string; args: unknown }[] = [];
  const streams = new StreamRegistry({ perKey, total: 10 }, FAST);
  const deps: DevApiDeps = {
    keyActive: (id) => !revoked.has(id),
    authenticate: (k) => (k === KEY_ALL ? { id: "all", name: "all", envs: "*" } : k === KEY_DEV ? { id: "dev", name: "dev", envs: ["dev"] } : undefined),
    listEnvs: async () => [
      { name: "dev", phase: "ready", dockerState: "running", tailnet: { backendState: "Running", ips: [], url: "https://t3-dev.ts.net/" } } as EnvSummary,
      { name: "prod", phase: "stopped", dockerState: "exited" } as EnvSummary,
    ],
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
    streams,
    pingMs: 50,
  };
  const app = createDevApi(deps);
  const req = (p: string, init: RequestInit & { key?: string | null } = {}) => {
    const headers = new Headers(init.headers);
    if (init.key !== null) headers.set("authorization", `Bearer ${init.key ?? KEY_ALL}`);
    if (init.body) headers.set("content-type", "application/json");
    return app.request(p, { ...init, headers });
  };
  return { app, req, calls, streams, revoked };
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
