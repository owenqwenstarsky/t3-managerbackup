/**
 * The board API for T3 Code servers (/api/env/boards), authenticated with the
 * environment's proxy key. It acts for the environment's owner.
 *
 * T3 Code's BoardReactor sends whole snapshots of the threads linked to cards
 * (state, interaction mode, the finished plan, pull requests). Applying one is
 * idempotent, so the reactor can resend freely; transitions it implies (a new
 * plan, leaving plan mode, a PR opening or merging) are worked out here.
 */
import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AutoEvent } from "./boardauto.js";
import { parseGiteaLink } from "./boardgitea.js";
import { bodyHash, createBoardStore, defaultBoardDeps, type ActorInput, type BoardDeps, type BoardStore, type ItemChange, type LinkRow } from "./boards.js";
import { envKeyAuth, type EnvAuth, type EnvKeyDeps } from "./envauth.js";
import { HttpError } from "./httperror.js";
import { settings } from "./settings.js";
import { directory } from "./users.js";

export interface EnvBoardDeps extends EnvKeyDeps {
  board: BoardDeps;
  directory: Pick<typeof directory, "ensureLoaded" | "ownerOf">;
  /** Agent writes allowed per environment per minute. */
  writesPerMinute?: number;
}

export const defaultEnvBoardDeps: EnvBoardDeps = {
  board: defaultBoardDeps,
  directory,
  envKeys: () => Object.entries(settings.raw.envs).flatMap(([env, r]) => (r.proxyKey ? [{ env, key: r.proxyKey }] : [])),
};

const MAX_BODY = 512 * 1024;

/** Text limits are cut to size rather than refused, so one long plan or title never blocks a thread's sync. */
const cut = (max: number) => z.string().transform((s) => (s.length > max ? s.slice(0, max) : s));
const snapshotSchema = z.object({
  threadId: z.string().min(1).max(200),
  title: cut(500).default(""),
  mode: z.enum(["plan", "default"]),
  state: z.enum(["running", "idle", "settled", "archived", "deleted"]),
  // T3 Code's plan ids embed the thread and run ids, encoded twice: threads the board launches
  // ("mcp:launch:<64 hex>") give ids well past 200 characters.
  plan: z.object({ id: z.string().min(1).max(1000), markdown: cut(64_000) }).nullable(),
  pullRequests: z
    .array(z.object({ url: z.string().max(500), state: z.enum(["open", "closed", "merged"]) }))
    .transform((prs) => prs.slice(0, 20)),
});
export type ThreadSnapshot = z.infer<typeof snapshotSchema>;
/** Each snapshot is checked on its own (see /links/sync), so a bad one doesn't block the others. */
const syncSchema = z.object({ threads: z.array(z.unknown()).max(200) });

/**
 * Rejections already logged. The reactor resends every linked thread each 30 s, so a snapshot that
 * keeps failing is logged once per environment, thread and reason.
 */
const loggedRejections = new Set<string>();
function warnRejected(env: string, threadId: string | null, error: string): void {
  const key = `${env}\n${threadId}\n${error}`;
  if (loggedRejections.has(key)) return;
  if (loggedRejections.size >= 1000) loggedRejections.clear();
  loggedRejections.add(key);
  // The thread id comes from the environment unchecked: clip and quote it.
  const thread = threadId === null ? "(none)" : JSON.stringify(threadId.slice(0, 200));
  console.warn(`[boards] rejected snapshot for thread ${thread} from ${env}: ${error}`);
}

export type EnvHono = Hono<EnvAuth & { Variables: { ownerId: string | null } }>;

/** Applies one snapshot to the card linked to its thread. Returns the automation events it implies. */
export async function applySnapshot(store: BoardStore, deps: BoardDeps, env: string, ownerId: string | null, snap: ThreadSnapshot): Promise<boolean> {
  const [link] = await deps.db().query<LinkRow>("SELECT * FROM board_item_links WHERE kind = 'thread' AND env = $1 AND thread_id = $2", [env, snap.threadId]);
  if (!link) return false;
  const actor: ActorInput = { kind: "agent", userId: ownerId, env, threadId: snap.threadId };
  const events: AutoEvent[] = [];
  await store.withItem(link.item_id, actor, async (q, row) => {
    const [cur] = await q.query<LinkRow>("SELECT * FROM board_item_links WHERE id = $1", [link.id]);
    if (!cur) return null;
    const now = deps.now();
    const set: ItemChange["set"] = {};
    const activity: ItemChange["activity"] = [];
    const prevState = cur.state;
    const prevMode = cur.mode;
    if (snap.state === "deleted") {
      // The thread is gone: only its state changes (its mode and plan are unknown now).
      if (cur.state !== "deleted") await q.query("UPDATE board_item_links SET state = 'deleted', updated_at = $2 WHERE id = $1", [cur.id, now]);
      return null;
    }

    if (cur.state !== snap.state || cur.mode !== snap.mode || (snap.title && cur.title !== snap.title)) {
      await q.query("UPDATE board_item_links SET state = $2, mode = $3, title = $4, updated_at = $5 WHERE id = $1", [cur.id, snap.state, snap.mode, snap.title || cur.title, now]);
    }

    if (cur.is_primary) {
      // A finished plan: a new one is the next version; the same plan re-sent or grown replaces its text.
      if (snap.plan && (snap.plan.id !== row.plan_source_id || snap.plan.markdown !== (row.plan_md ?? ""))) {
        const sameSource = snap.plan.id === row.plan_source_id && row.plan_version > 0;
        const version = sameSource ? row.plan_version : row.plan_version + 1;
        Object.assign(set, {
          plan_md: snap.plan.markdown,
          plan_version: version,
          plan_source_id: snap.plan.id,
          plan_body_hash: bodyHash(row.body ?? ""),
          plan_updated_at: now,
          // A new plan after Implement (someone planned again in T3) needs approving again. The approved
          // plan re-sent or grown (a snapshot taken just before Implement) stays approved.
          plan_state: sameSource && row.plan_state === "approved" ? "approved" : "ready",
        });
        if (!sameSource) activity.push({ kind: "plan", data: { version, markdown: snap.plan.markdown } });
      }
      const planState = (set.plan_state as string | undefined) ?? row.plan_state;
      // Left plan mode in T3 Code itself (its own Implement button): the plan is approved.
      if (prevMode === "plan" && snap.mode === "default" && (planState === "ready" || planState === "revising")) {
        set.plan_state = "approved";
        activity.push({ kind: "implement", data: { version: (set.plan_version as number | undefined) ?? row.plan_version, via: "T3 Code" } });
        // Implementation is running, even when the link never left "running" (so no run transition below).
        // Only with a live run: switching the composer out of plan mode alone starts nothing.
        if (snap.state === "running") events.push({ kind: "run", mode: "default" });
      } else if (snap.mode === "default" && planState === "ready") {
        // The thread left plan mode before the card saw it: a thread that planned first and created
        // or linked its card after Implement. Its plan is already approved, not waiting for a person.
        set.plan_state = "approved";
        activity.push({ kind: "implement", data: { version: (set.plan_version as number | undefined) ?? row.plan_version, via: "T3 Code" } });
      }
      // Started planning in T3 Code on a linked thread.
      if (snap.mode === "plan" && snap.state === "running" && planState === "none") set.plan_state = "planning";
    }

    // Pull requests the thread opened.
    const prs = await q.query<LinkRow>("SELECT * FROM board_item_links WHERE item_id = $1 AND kind = 'pull_request'", [row.id]);
    for (const pr of snap.pullRequests) {
      // Environments are untrusted: only web addresses become links (the dashboard renders them as hrefs).
      if (!isWebUrl(pr.url)) continue;
      const parsed = parseGiteaLink(pr.url, deps.giteaServers());
      const url = parsed?.url ?? pr.url;
      const existing = prs.find((p) => p.url === url);
      if (!existing) {
        const id = randomUUID();
        await q.query(
          "INSERT INTO board_item_links (id, item_id, kind, env, thread_id, url, title, state, created_at, updated_at) VALUES ($1,$2,'pull_request',$3,$4,$5,$6,$7,$8,$8)",
          [id, row.id, env, snap.threadId, url, parsed ? `${parsed.owner}/${parsed.repo}#${parsed.number}` : url, pr.state, now],
        );
        // Two addresses of one PR (/pull/12 and /pulls/12) canonicalize to the same link: insert it once.
        prs.push({ ...cur, id, kind: "pull_request", is_primary: false, url, state: pr.state, mode: null });
        activity.push({ kind: "link", data: { action: "added", kind: "pull_request", url } });
        events.push({ kind: "pr", state: pr.state });
      } else if (existing.state !== pr.state) {
        await q.query("UPDATE board_item_links SET state = $2, updated_at = $3 WHERE id = $1", [existing.id, pr.state, now]);
        existing.state = pr.state;
        events.push({ kind: "pr", state: pr.state });
      }
    }

    if (cur.is_primary && prevState !== "running" && snap.state === "running") events.push({ kind: "run", mode: snap.mode });
    if (cur.is_primary && prevState !== "settled" && snap.state === "settled") {
      const all = prs.map((p) => p.state);
      events.push({ kind: "settled", hasOpenPr: all.includes("open"), hasMergedPr: all.includes("merged") });
    }
    if (!Object.keys(set).length && !activity.length) {
      // Link-only changes still reach the board's viewers (withItem publishes the card).
      return null;
    }
    return { set, activity };
  });
  for (const e of events) {
    try {
      await store.automate(link.item_id, e);
    } catch (err) {
      console.error(`[boards] automation for thread ${snap.threadId} in ${env} failed: ${(err as Error).message}`);
    }
  }
  return true;
}

function isWebUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Per-environment write budget for this API. */
class RateLimit {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly perMinute: number, private readonly now: () => number) {}
  take(env: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(env) ?? []).filter((h) => t - h < 60_000);
    if (recent.length >= this.perMinute) {
      this.hits.set(env, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(env, recent);
    return true;
  }
}

export async function readJson(c: Context, max = MAX_BODY): Promise<unknown> {
  const text = await c.req.text();
  if (text.length > max) throw new HttpError(413, "Request too large");
  try {
    return text === "" ? {} : JSON.parse(text);
  } catch {
    throw new HttpError(400, "Send a valid JSON body");
  }
}

export function parseBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** Extra routes (the agent tools) mounted by later features. */
export type EnvBoardRoutes = (api: EnvHono, ctx: { store: BoardStore; deps: EnvBoardDeps; limit: (c: Context) => void }) => void;

export function createEnvBoardsApi(overrides: Partial<EnvBoardDeps> = {}, extra: EnvBoardRoutes[] = []): EnvHono {
  const deps = { ...defaultEnvBoardDeps, ...overrides };
  const store = createBoardStore(deps.board);
  const rate = new RateLimit(deps.writesPerMinute ?? 60, deps.board.now);
  const api: EnvHono = new Hono();
  api.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
    console.error(`Board request from an environment failed: ${(e as Error).message}`);
    return c.json({ error: "Internal error" }, 500);
  });
  api.notFound((c) => c.json({ error: "Not found" }, 404));
  api.use("*", envKeyAuth(deps));
  api.use("*", async (c, next) => {
    await deps.directory.ensureLoaded();
    const owner = deps.directory.ownerOf(c.get("env"));
    if (owner?.disabled) throw new HttpError(403, "This environment's owner is disabled");
    c.set("ownerId", owner?.id ?? null);
    await next();
  });
  const limit = (c: Context) => {
    if (!rate.take(c.get("env") as string)) throw new HttpError(429, "Too many board changes from this environment; try again in a minute");
  };

  /** Threads in this environment that are linked to cards (the reactor follows these). */
  api.get("/links", async (c) => {
    const rows = await deps.board.db().query<{ thread_id: string }>(
      // A card's thread, plus earlier threads still running (they may still open its PR), plus
      // review-bot threads until they're settled (the card shows whether the bot is working).
      "SELECT thread_id FROM board_item_links WHERE kind = 'thread' AND env = $1 AND state <> 'deleted' AND (is_primary OR state = 'running' OR (role = 'reviewer' AND state NOT IN ('settled', 'archived')))",
      [c.get("env")],
    );
    return c.json({ threadIds: rows.map((r) => r.thread_id) });
  });

  api.post("/links/sync", async (c) => {
    const { threads } = parseBody(syncSchema, await readJson(c));
    let applied = 0;
    const rejected: { threadId: string | null; error: string }[] = [];
    for (const raw of threads) {
      const threadId = typeof (raw as { threadId?: unknown })?.threadId === "string" ? (raw as { threadId: string }).threadId : null;
      const parsed = snapshotSchema.safeParse(raw);
      if (!parsed.success) {
        const error = parsed.error.issues.map((i) => `${i.path.join(".") || "snapshot"}: ${i.message}`).join("; ");
        // The reactor doesn't act on rejections, so say it here: otherwise the card silently stops updating.
        warnRejected(c.get("env"), threadId, error);
        rejected.push({ threadId, error });
        continue;
      }
      try {
        if (await applySnapshot(store, deps.board, c.get("env"), c.get("ownerId"), parsed.data)) applied++;
      } catch (e) {
        rejected.push({ threadId, error: (e as Error).message });
        if (!(e instanceof HttpError)) console.error(`[boards] snapshot for thread ${threadId} in ${c.get("env")} failed:`, e);
      }
    }
    return c.json({ ok: true, applied, rejected });
  });

  for (const add of extra) add(api, { store, deps, limit });
  return api;
}
