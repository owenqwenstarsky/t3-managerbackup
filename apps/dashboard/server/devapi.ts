/**
 * The developer API (`/api/v1`): threads in environments, for scripts, bots
 * and CI. Authenticated with API keys (Settings → Developer API), never with
 * the dashboard's session cookie, so it isn't exposed to CSRF.
 * See docs/developer-api.md.
 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { bearerToken, keyAllowsEnv, type ApiKeyRecord } from "./apikeys.js";
import { HttpError } from "./envs.js";
import { validateEnvName } from "./logic.js";
import { StreamLimitError, type OutEvent, type StreamRegistry } from "./threadstream.js";
import type { CreateThreadInput, ListThreadsInput } from "./threads.js";
import type { ApiEnv, ApiProject, ApiThread, ApiThreadPage, EnvSummary } from "./shared/types.js";

export interface DevApiDeps {
  authenticate(key: string): Pick<ApiKeyRecord, "id" | "name" | "envs"> | undefined;
  /** False once the key was revoked: open streams close. */
  keyActive(id: string): boolean;
  listEnvs(): Promise<EnvSummary[]>;
  threads: {
    projects(env: string): Promise<ApiProject[]>;
    list(env: string, input: ListThreadsInput): Promise<{ threads: ApiThread[]; nextCursor: number | null }>;
    create(env: string, input: CreateThreadInput): Promise<{ threadId: string; projectId: string; runId: string | null; url?: string }>;
    read(env: string, threadId: string, opts: { view?: "messages" | "activity"; after?: number; limit?: number; fullText?: boolean; runLimit?: number; maxCharsPerItem?: number; signal?: AbortSignal }): Promise<ApiThreadPage>;
    send(env: string, threadId: string, input: { message: string; mode?: "queue" | "auto" | "steer" | "restart"; clientRequestId?: string }): Promise<{ runId: string | null; delivery: string | null }>;
  };
  streams: StreamRegistry;
  /** SSE keep-alive comment interval. */
  pingMs?: number;
}

type Env = { Variables: { apiKey: Pick<ApiKeyRecord, "id" | "name" | "envs"> } };

const THREAD_ID = /^[\w:.-]{1,200}$/;
const STATUSES = ["idle", "preparing", "queued", "starting", "running", "waiting", "completed", "interrupted", "failed", "cancelled", "rolled_back"] as const;
const MAX_MESSAGE = 120_000;
const MAX_BODY = MAX_MESSAGE * 6 + 64 * 1024;

const createSchema = z
  .object({
    projectId: z.string().min(1).max(200).optional(),
    scratch: z.boolean().optional(),
    message: z.string().trim().min(1, "message is required").max(MAX_MESSAGE),
    title: z.string().max(200).optional(),
    model: z.object({ provider: z.string().min(1).max(100), model: z.string().min(1).max(200) }).optional(),
    runtimeMode: z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]).optional(),
    interactionMode: z.enum(["default", "plan"]).optional(),
    worktree: z
      .object({ baseRef: z.string().min(1).max(250), branch: z.string().min(1).max(250).optional(), startFromOrigin: z.boolean().optional() })
      .optional(),
    clientRequestId: z.string().min(1).max(200).optional(),
  })
  .refine((v) => !!v.projectId !== !!v.scratch, { message: "Pass either projectId or scratch: true" })
  .refine((v) => !(v.scratch && v.worktree), { message: "A scratch thread can't use a worktree" });

const sendSchema = z.object({
  message: z.string().trim().min(1, "message is required").max(MAX_MESSAGE),
  mode: z.enum(["queue", "auto", "steer", "restart"]).optional(),
  clientRequestId: z.string().min(1).max(200).optional(),
});

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "Send a JSON body");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "));
  return parsed.data;
}

function intQuery(c: Context, name: string, min: number, max: number): number | undefined {
  const raw = c.req.query(name);
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be an integer from ${min} to ${max}`);
  return n;
}

export function createDevApi(deps: DevApiDeps): Hono<Env> {
  const api = new Hono<Env>();

  api.onError((err, c) => {
    if (err instanceof StreamLimitError) return c.json({ error: err.message }, 429);
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES") && String(err.message).includes(".sock")) {
      return c.json({ error: "The dashboard can't reach Docker right now" }, 503);
    }
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500 && status !== 502 && status !== 503) console.error(err);
    return c.json({ error: status === 500 ? "Internal error" : err.message }, status as 400);
  });
  api.notFound((c) => c.json({ error: "Not found" }, 404));

  api.use("*", async (c, next) => {
    const token = bearerToken(c.req.header("authorization"));
    const key = token ? deps.authenticate(token) : undefined;
    if (!key) {
      c.header("WWW-Authenticate", 'Bearer realm="t3-manager"');
      return c.json({ error: token ? "Invalid API key" : "Send an API key: Authorization: Bearer t3mk_…" }, 401);
    }
    c.set("apiKey", key);
    await next();
  });
  // Stops a large body before it's buffered; the biggest valid one is a message
  // of MAX_MESSAGE characters, which JSON escaping can grow up to 6 bytes each.
  api.use("*", bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: "JSON body is too large" }, 413) }));

  /** The :env param, if this key may use it. Other environments look like they don't exist. */
  const envOf = (c: Context<Env>): string => {
    const env = c.req.param("env") ?? "";
    if (validateEnvName(env) || !keyAllowsEnv(c.get("apiKey"), env)) throw new HttpError(404, `No environment named ${env}`);
    return env;
  };
  const threadOf = (c: Context<Env>): string => {
    const id = c.req.param("id") ?? "";
    if (!THREAD_ID.test(id)) throw new HttpError(400, "Invalid thread id");
    return id;
  };

  api.get("/me", (c) => {
    const k = c.get("apiKey");
    return c.json({ id: k.id, name: k.name, envs: k.envs });
  });

  api.get("/envs", async (c) => {
    const key = c.get("apiKey");
    const list: ApiEnv[] = (await deps.listEnvs())
      .filter((e) => keyAllowsEnv(key, e.name))
      .map((e) => ({ name: e.name, phase: e.phase, running: e.dockerState === "running", url: e.tailnet?.url }));
    return c.json({ envs: list });
  });

  api.get("/envs/:env/projects", async (c) => c.json({ projects: await deps.threads.projects(envOf(c)) }));

  api.get("/envs/:env/threads", async (c) => {
    const env = envOf(c);
    const statuses = (c.req.query("status") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = statuses.find((s) => !(STATUSES as readonly string[]).includes(s));
    if (bad) throw new HttpError(400, `Unknown status ${bad}. Use: ${STATUSES.join(", ")}`);
    const projectId = c.req.query("projectId") || undefined;
    return c.json(
      await deps.threads.list(env, {
        projectId,
        statuses,
        cursor: intQuery(c, "cursor", 0, 1_000_000),
        limit: intQuery(c, "limit", 1, 100),
      }),
    );
  });

  api.post("/envs/:env/threads", async (c) => {
    const env = envOf(c);
    const input = await body(c, createSchema);
    return c.json(await deps.threads.create(env, input), 201);
  });

  api.get("/envs/:env/threads/:id", async (c) => {
    const env = envOf(c);
    const id = threadOf(c);
    const view = c.req.query("view") ?? "messages";
    if (view !== "messages" && view !== "activity") throw new HttpError(400, "view must be messages or activity");
    return c.json(
      await deps.threads.read(env, id, {
        view,
        after: intQuery(c, "after", -1, 10_000_000),
        limit: intQuery(c, "limit", 1, 100),
        fullText: c.req.query("fullText") === "1" || c.req.query("fullText") === "true",
      }),
    );
  });

  api.post("/envs/:env/threads/:id/messages", async (c) => {
    const env = envOf(c);
    const id = threadOf(c);
    const input = await body(c, sendSchema);
    return c.json(await deps.threads.send(env, id, input), 202);
  });

  api.get("/envs/:env/threads/:id/events", async (c) => {
    const env = envOf(c);
    const id = threadOf(c);
    const lastEventId = c.req.header("last-event-id");
    const after = intQuery(c, "after", -1, 10_000_000);
    const replay = c.req.query("replay");
    if (replay !== undefined && replay !== "all") throw new HttpError(400, "replay must be all");
    // Also checks that the thread exists before we open the stream.
    const head = await deps.threads.read(env, id, { view: "activity", limit: 1, runLimit: 1 });
    let start = replay === "all" ? -1 : head.thread.itemCount - 1;
    if (after !== undefined) start = after;
    if (lastEventId !== undefined && /^\d+$/.test(lastEventId.trim())) start = Number(lastEventId.trim());

    const release = deps.streams.acquire(c.get("apiKey").id);
    c.header("X-Accel-Buffering", "no");
    return streamSSE(
      c,
      async (stream) => {
        let finish!: () => void;
        const closed = new Promise<void>((r) => (finish = r));
        const keyId = c.get("apiKey").id;
        const revoked = () => {
          if (deps.keyActive(keyId)) return false;
          chain = chain.then(() => stream.writeSSE({ event: "error", data: JSON.stringify({ error: "The API key was revoked" }) })).catch(() => undefined);
          finish();
          return true;
        };
        // writeSSE is async: keep events in order.
        let chain = Promise.resolve();
        const send = (e: OutEvent) => {
          if (revoked()) return;
          chain = chain
            .then(() => stream.writeSSE({ event: e.event, data: JSON.stringify(e.data), ...("id" in e ? { id: e.id } : {}) }))
            .catch(() => finish());
        };
        stream.onAbort(() => finish());
        const unsubscribe = deps.streams.subscribe(
          env,
          id,
          (pos, signal) => deps.threads.read(env, id, { view: "activity", after: pos, limit: 100, runLimit: 3, maxCharsPerItem: 50_000, signal }),
          start,
          send,
          () => finish(),
        );
        const ping = setInterval(() => {
          if (revoked()) return;
          chain = chain.then(() => stream.write(": ping\n\n")).then(() => undefined).catch(() => finish());
        }, deps.pingMs ?? 15_000);
        try {
          await closed;
          await chain;
        } finally {
          clearInterval(ping);
          unsubscribe();
          release();
        }
      },
      async (err, stream) => {
        await stream.writeSSE({ event: "error", data: JSON.stringify({ error: err.message }) }).catch(() => undefined);
      },
    );
  });

  // Anything else under /api/v1 must not fall through to the dashboard's routes.
  api.all("*", (c) => c.json({ error: "Not found" }, 404));

  return api;
}
