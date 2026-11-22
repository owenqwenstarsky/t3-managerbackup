import { sseClosers } from "./runtime/shutdown.js";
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
import { bearerToken, keyAllowsEnv, type ApiPrincipal, type AuthResult } from "./apikeys.js";
import { awaitProxy, CPA_MAX_BODY, CPA_PROXY_WAIT_MS, cpaUpstreamPath, forwardToProxy, type CpaProvider } from "./cpa.js";
import { adminRoutes, type AdminDeps } from "./devapi-admin.js";
import { intQuery, jsonBody as body, need, type DevEnv } from "./devapi-util.js";
import { HttpError } from "./httperror.js";
import { validateEnvName } from "./logic.js";
import { hasScope } from "./shared/scopes.js";
import { ProxyError } from "./proxy.js";
import { StreamLimitError, type OutEvent, type StreamRegistry } from "./threadstream.js";
import type { CreateThreadInput, ListThreadsInput } from "./threads.js";
import type { ApiCodemapRepo, ApiEnv, ApiMe, ApiProject, ApiThread, ApiThreadPage, EnvSummary, UserUsage } from "./shared/types.js";
import type { ActorInput, itemCreateSchema } from "./boards.js";
import { BOARD_LIMITS, PRIORITIES, type BoardDetail, type BoardItem, type BoardItemDetail, type BoardSummary, type ItemPatch } from "./shared/boards.js";

export interface DevApiDeps {
  /** The key behind a token: a principal, a refusal with a reason, or nothing (unknown key). */
  authenticate(key: string): AuthResult | undefined;
  /** False once the key was revoked (or its user disabled): open streams close. */
  keyActive(id: string): boolean;
  /** The key as it is now, after edits (undefined once revoked): open streams re-check their access with it. */
  current?(id: string): ApiPrincipal | undefined;
  /** The user id that owns an environment. User keys only reach their user's environments. */
  ownerOf(env: string): string | undefined;
  /** A user's name, for GET /me. */
  userInfo?(id: string): { id: string; username: string; displayName: string } | undefined;
  listEnvs(): Promise<EnvSummary[]>;
  /** Environment control (envs:read, envs:control). */
  envs?: {
    get(env: string): Promise<EnvSummary>;
    logs(env: string, tail: number): Promise<string>;
    action(env: string, action: "start" | "stop" | "restart"): Promise<void>;
    update(env: string): Promise<EnvSummary>;
  };
  /** Boards (boards:read, boards:write): the same store and rules as the Boards page. */
  boards?: {
    list(): Promise<BoardSummary[]>;
    get(key: string): Promise<BoardDetail>;
    /** The item id for a ref like "T3M-12" (404 when there's none). */
    idOf(ref: string): Promise<string>;
    item(id: string): Promise<BoardItemDetail>;
    create(key: string, input: z.infer<typeof itemCreateSchema>, actor: ActorInput): Promise<BoardItem>;
    update(id: string, patch: ItemPatch, actor: ActorInput): Promise<BoardItem>;
    comment(id: string, body: string, actor: ActorInput): Promise<BoardItem>;
  };
  /** Code maps (codemaps:read). */
  codemaps?: {
    list(): Promise<ApiCodemapRepo[]>;
    get(id: string, part?: string): Promise<{ repo: ApiCodemapRepo; commit: string | null; revision: number | null; parts: string[]; text: string | null }>;
  };
  threads: {
    projects(env: string): Promise<ApiProject[]>;
    list(env: string, input: ListThreadsInput): Promise<{ threads: ApiThread[]; nextCursor: number | null }>;
    create(env: string, input: CreateThreadInput): Promise<{ threadId: string; projectId: string; runId: string | null; url?: string }>;
    read(env: string, threadId: string, opts: { view?: "messages" | "activity"; after?: number; limit?: number; fullText?: boolean; runLimit?: number; maxCharsPerItem?: number; signal?: AbortSignal }): Promise<ApiThreadPage>;
    send(env: string, threadId: string, input: { message: string; mode?: "queue" | "auto" | "steer" | "restart"; clientRequestId?: string }): Promise<{ runId: string | null; delivery: string | null }>;
  };
  streams: StreamRegistry;
  /** The model endpoints (/cpa). */
  cpa?: {
    /** False without the proxy's management password: usage couldn't be metered. */
    enabled(): boolean;
    proxyUrl: string;
    /** The key's own proxy client key, registered with the proxy. */
    upstreamKey(p: ApiPrincipal): Promise<string>;
    /** The proxy refused that key (401): register it again next time. */
    rejected?(proxyKey: string): void;
    fetch?: typeof fetch;
    /** How long to wait for a restarting proxy (default CPA_PROXY_WAIT_MS; 0 doesn't wait). */
    waitMs?: number;
  };
  /** A user's own usage windows, without dollar amounts (usage:read). */
  usage?(userId: string): Promise<UserUsage>;
  /** Management keys' admin routes. */
  admin?: AdminDeps;
  /** SSE keep-alive comment interval. */
  pingMs?: number;
}

type Env = DevEnv;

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

/** The path below the mount point (/api/v1 in the app, nothing in tests). */
const relPath = (c: Context) => c.req.path.replace(/^\/api\/v1(?=\/|$)/, "");
const isCpaPath = (c: Context) => /^\/cpa(\/|$)/.test(relPath(c));

export function createDevApi(deps: DevApiDeps): Hono<Env> {
  const api = new Hono<Env>();

  api.onError((err, c) => {
    if (err instanceof StreamLimitError) return c.json({ error: err.message }, 429);
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES") && String(err.message).includes(".sock")) {
      return c.json({ error: "The dashboard can't reach Docker right now" }, 503);
    }
    // The proxy refusing the dashboard's management password isn't the caller's key being invalid.
    const status = err instanceof HttpError ? err.status : err instanceof ProxyError ? (err.status === 401 || err.status === 403 ? 502 : err.status) : 500;
    if (status >= 500 && status !== 502 && status !== 503) console.error(err);
    return c.json({ error: status === 500 ? "Internal error" : err.message }, status as 400);
  });
  api.notFound((c) => c.json({ error: "Not found" }, 404));

  api.use("*", async (c, next) => {
    // The Anthropic SDK and Claude Code send their key as x-api-key, Gemini clients as x-goog-api-key
    // or ?key=: accepted on the model endpoints only (cpa.ts drops all of them before forwarding).
    const cpa = isCpaPath(c);
    const token =
      bearerToken(c.req.header("authorization")) ??
      (cpa ? c.req.header("x-api-key")?.trim() || c.req.header("x-goog-api-key")?.trim() || c.req.query("key")?.trim() || undefined : undefined);
    const result = token ? deps.authenticate(token) : undefined;
    if (!result || !result.ok) {
      c.header("WWW-Authenticate", 'Bearer realm="t3-manager"');
      const error = result && !result.ok ? result.error : token ? "Invalid API key" : "Send an API key: Authorization: Bearer t3mk_…";
      return c.json({ error }, 401);
    }
    c.set("apiKey", result.principal);
    await next();
  });
  // Stops a large body before it's buffered; the biggest valid one is a message
  // of MAX_MESSAGE characters, which JSON escaping can grow up to 6 bytes each.
  // Model requests can carry images and long contexts: they get their own limit.
  const jsonLimit = bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: "JSON body is too large" }, 413) });
  const cpaLimit = bodyLimit({ maxSize: CPA_MAX_BODY, onError: (c) => c.json({ error: `Request body is too large (the limit is ${CPA_MAX_BODY / 1024 / 1024} MB)` }, 413) });
  api.use("*", (c, next) => (isCpaPath(c) ? cpaLimit(c, next) : jsonLimit(c, next)));

  /** Whether the calling key may use an environment: its own scope, and for user keys, their user owns it now. */
  const mayUse = (p: ApiPrincipal, env: string): boolean => keyAllowsEnv(p, env) && (p.kind === "management" || (!!p.userId && deps.ownerOf(env) === p.userId));
  /** The :env param, if this key may use it. Other environments look like they don't exist. */
  const envOf = (c: Context<Env>): string => {
    const env = c.req.param("env") ?? "";
    if (validateEnvName(env) || !mayUse(c.get("apiKey"), env)) throw new HttpError(404, `No environment named ${env}`);
    return env;
  };
  const threadOf = (c: Context<Env>): string => {
    const id = c.req.param("id") ?? "";
    if (!THREAD_ID.test(id)) throw new HttpError(400, "Invalid thread id");
    return id;
  };
  const envDeps = () => {
    if (!deps.envs) throw new HttpError(404, "Not found");
    return deps.envs;
  };

  api.get("/me", (c) => {
    const k = c.get("apiKey");
    const user = k.userId ? deps.userInfo?.(k.userId) : undefined;
    return c.json({ id: k.id, name: k.name, kind: k.kind, envs: k.envs, scopes: k.scopes, ...(user ? { user } : {}) } satisfies ApiMe);
  });

  api.get("/envs", async (c) => {
    const key = need(c, "envs:read");
    const list: ApiEnv[] = (await deps.listEnvs())
      .filter((e) => mayUse(key, e.name))
      .map((e) => ({ name: e.name, phase: e.phase, running: e.dockerState === "running", url: e.tailnet?.url }));
    return c.json({ envs: list });
  });

  api.get("/envs/:env", async (c) => {
    need(c, "envs:read");
    return c.json(await envDeps().get(envOf(c)));
  });
  api.get("/envs/:env/logs", async (c) => {
    need(c, "envs:read");
    const env = envOf(c);
    return c.text(await envDeps().logs(env, intQuery(c, "tail", 1, 5000) ?? 300));
  });
  api.post("/envs/:env/:action{start|stop|restart}", async (c) => {
    need(c, "envs:control");
    await envDeps().action(envOf(c), c.req.param("action") as "start" | "stop" | "restart");
    return c.json({ ok: true });
  });
  api.post("/envs/:env/update", async (c) => {
    need(c, "envs:control");
    return c.json(await envDeps().update(envOf(c)));
  });

  api.get("/envs/:env/projects", async (c) => {
    need(c, "threads:read");
    return c.json({ projects: await deps.threads.projects(envOf(c)) });
  });

  api.get("/envs/:env/threads", async (c) => {
    need(c, "threads:read");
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
    need(c, "threads:write");
    const env = envOf(c);
    const input = await body(c, createSchema);
    return c.json(await deps.threads.create(env, input), 201);
  });

  api.get("/envs/:env/threads/:id", async (c) => {
    need(c, "threads:read");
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
    need(c, "threads:write");
    const env = envOf(c);
    const id = threadOf(c);
    const input = await body(c, sendSchema);
    return c.json(await deps.threads.send(env, id, input), 202);
  });

  api.get("/envs/:env/threads/:id/events", async (c) => {
    need(c, "threads:read");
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
        const unregisterClose = sseClosers.register(() => { finish(); void stream.close().catch(() => undefined); });
        const keyId = c.get("apiKey").id;
        const revoked = () => {
          // Re-checked with the key as it is now: an edit that removes this environment or
          // threads:read, or the user losing the environment, ends the stream too.
          const now = deps.current ? deps.current(keyId) : c.get("apiKey");
          const error =
            !deps.keyActive(keyId) || !now
              ? "The API key was revoked"
              : !mayUse(now, env)
                ? "The API key no longer covers this environment"
                : !hasScope(now.scopes, "threads:read")
                  ? "The API key no longer has the threads:read scope"
                  : null;
          if (!error) return false;
          chain = chain.then(() => stream.writeSSE({ event: "error", data: JSON.stringify({ error }) })).catch(() => undefined);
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
          unregisterClose();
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

  /** Your own usage windows (user keys). */
  api.get("/usage", async (c) => {
    const key = need(c, "usage:read");
    if (!key.userId || !deps.usage) throw new HttpError(400, "Only user keys have usage of their own");
    return c.json(await deps.usage(key.userId));
  });

  // --- boards ------------------------------------------------------------------
  const boards = () => {
    if (!deps.boards) throw new HttpError(503, "Boards aren't available on this dashboard");
    return deps.boards;
  };
  /** Who a key's card changes are recorded as: its user, or (management keys) the admin who made it. */
  const actorOf = (k: ApiPrincipal): ActorInput => {
    const userId = k.userId ?? k.createdBy;
    return userId ? { kind: "user", userId } : { kind: "system" };
  };
  const statusIdOf = (board: BoardDetail, name: string | undefined): string | undefined => {
    if (name === undefined) return undefined;
    const want = name.trim().toLowerCase();
    const s = board.statuses.find((x) => x.name.toLowerCase() === want) ?? board.statuses.find((x) => x.category === want);
    if (!s) throw new HttpError(400, `No status "${name}" on ${board.key}. Statuses: ${board.statuses.map((x) => x.name).join(", ")}`);
    return s.id;
  };
  const cardInput = z.object({
    title: z.string().trim().min(1).max(BOARD_LIMITS.title),
    body: z.string().max(BOARD_LIMITS.body).optional(),
    status: z.string().max(100).optional().describe("A status name or category (todo, in_progress, review, done)"),
    priority: z.enum(PRIORITIES).optional(),
    labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    repo: z.string().trim().max(200).optional(),
  });
  api.get("/boards", async (c) => {
    need(c, "boards:read");
    return c.json({ boards: await boards().list() });
  });
  api.get("/boards/:key", async (c) => {
    need(c, "boards:read");
    return c.json(await boards().get(c.req.param("key").toUpperCase()));
  });
  api.get("/boards/items/:ref", async (c) => {
    need(c, "boards:read");
    return c.json(await boards().item(await boards().idOf(c.req.param("ref"))));
  });
  api.post("/boards/:key/items", async (c) => {
    const key = need(c, "boards:write");
    const input = await body(c, cardInput);
    const b = await boards().get(c.req.param("key").toUpperCase());
    const item = await boards().create(b.key, { title: input.title, body: input.body, statusId: statusIdOf(b, input.status), priority: input.priority, labels: input.labels, repo: input.repo }, actorOf(key));
    return c.json(item, 201);
  });
  api.patch("/boards/items/:ref", async (c) => {
    const key = need(c, "boards:write");
    const input = await body(c, cardInput.partial().extend({ contentVersion: z.number().int().nonnegative().optional() }));
    const id = await boards().idOf(c.req.param("ref"));
    const current = await boards().item(id);
    const b = await boards().get(current.ref.split("-")[0]!);
    const content = input.title !== undefined || input.body !== undefined || input.repo !== undefined;
    const item = await boards().update(
      id,
      {
        // Without contentVersion, a content edit applies on top of the card as it is now.
        ...(content ? { contentVersion: input.contentVersion ?? current.contentVersion } : {}),
        title: input.title,
        body: input.body,
        repo: input.repo,
        statusId: statusIdOf(b, input.status),
        priority: input.priority,
        labels: input.labels,
      },
      actorOf(key),
    );
    return c.json(item);
  });
  api.post("/boards/items/:ref/comments", async (c) => {
    const key = need(c, "boards:write");
    const input = await body(c, z.object({ body: z.string().trim().min(1).max(BOARD_LIMITS.body) }));
    return c.json(await boards().comment(await boards().idOf(c.req.param("ref")), input.body, actorOf(key)), 201);
  });

  // --- code maps ---------------------------------------------------------------
  const codemaps = () => {
    if (!deps.codemaps) throw new HttpError(503, "Code maps aren't available on this dashboard");
    return deps.codemaps;
  };
  api.get("/codemaps", async (c) => {
    need(c, "codemaps:read");
    return c.json({ repos: await codemaps().list() });
  });
  api.get("/codemaps/:id", async (c) => {
    need(c, "codemaps:read");
    const part = c.req.query("part");
    return c.json(await codemaps().get(c.req.param("id"), part || undefined));
  });

  // --- models (CLIProxyAPI) ---------------------------------------------------
  api.all("/cpa/:provider{openai|anthropic|google}/*", async (c) => {
    const key = need(c, "models");
    const cpa = deps.cpa;
    if (!cpa || !cpa.enabled()) throw new HttpError(503, "The model proxy isn't set up on this dashboard");
    const provider = c.req.param("provider") as CpaProvider;
    const rest = relPath(c).slice(`/cpa/${provider}`.length);
    const upstreamPath = cpaUpstreamPath(provider, rest, c.req.method);
    if (!upstreamPath) throw new HttpError(404, `No ${provider} model route ${c.req.method} ${rest || "/"}`);
    // Wait for a restarting proxy before anything reaches it: the key's first
    // request registers the key with the proxy, which would fail meanwhile.
    await awaitProxy(cpa.proxyUrl, cpa.waitMs ?? CPA_PROXY_WAIT_MS, c.req.raw.signal);
    const proxyKey = await cpa.upstreamKey(key);
    const res = await forwardToProxy({ proxyUrl: cpa.proxyUrl, proxyKey, provider, upstreamPath, req: c.req.raw, fetch: cpa.fetch, waitMs: 0 });
    // The proxy lost its key list (e.g. a fresh config): the next request registers the key again.
    if (res.status === 401) cpa.rejected?.(proxyKey);
    return res;
  });

  // --- management keys -------------------------------------------------------
  if (deps.admin) api.route("/", adminRoutes(deps.admin, { envOf }));

  // Anything else under /api/v1 must not fall through to the dashboard's routes.
  api.all("*", (c) => c.json({ error: "Not found" }, 404));

  return api;
}
