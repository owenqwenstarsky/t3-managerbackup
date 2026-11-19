/** Registry and connection broker for T3 Code thread shares. */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { db, type Db } from "./db.js";
import { envKeyAuth, type EnvAuth, type EnvKeyDeps } from "./envauth.js";
import { envs } from "./envs.js";
import { HttpError } from "./httperror.js";
import { settings } from "./settings.js";
import { endShares, lockShares, revokeShareSessions } from "./sharestate.js";
import { audit, directory } from "./users.js";
import type { AccountShare, IncomingShare, MyShares, ShareCreateInput, SharePermission, ThreadShare } from "./shared/types.js";
export { endShares } from "./sharestate.js";

export interface Deps extends EnvKeyDeps {
  db(): Db;
  directory: Pick<typeof directory, "ensureLoaded" | "ownerOf" | "users" | "user" | "envsOf">;
  baseUrlFor(envName: string): Promise<string | undefined>;
  revokeSession(envName: string, sessionId: string): Promise<void>;
  now(): number;
}

export const defaultShareDeps: Deps = {
  db,
  directory,
  envKeys: () => Object.entries(settings.raw.envs).flatMap(([env, r]) => r.proxyKey ? [{ env, key: r.proxyKey }] : []),
  baseUrlFor: async (name) => {
    const e = (await envs.list()).find((e) => e.name === name);
    const dns = e?.tailnet?.dnsName?.replace(/\.$/, "");
    return e?.tailnet?.url ? new URL(e.tailnet.url).origin : dns ? `https://${dns}` : undefined;
  },
  revokeSession: (name, id) => envs.revokeSession(name, id),
  now: Date.now,
};

const createInput = z.object({
  threadId: z.string().min(1).max(200), threadTitle: z.string().max(1000), environmentId: z.string().min(1).max(200),
  permission: z.enum(["read", "read-send"]), expiresAt: z.iso.datetime({ offset: true }),
  recipients: z.array(z.object({ userId: z.uuid(), sessionId: z.string().min(1).max(200), sessionToken: z.string().min(1).max(8192) })).min(1).max(20),
});
const endInput = z.object({ reason: z.enum(["stopped", "settled", "archived", "deleted", "expired", "replaced"]) });
const uuid = z.uuid();
const iso = (n: number) => new Date(Number(n)).toISOString();
interface ShareRow {
  id: string; owner_user_id: string; owner_env: string; owner_environment_id: string;
  thread_id: string; thread_title: string; recipient_user_id: string;
  permission: SharePermission; created_at: number; expires_at: number;
}

export function createEnvSharesApi(overrides: Partial<Deps> = {}): Hono<EnvAuth> {
  const deps = { ...defaultShareDeps, ...overrides };
  const api = new Hono<EnvAuth>();
  api.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
    console.error("Thread sharing request failed");
    return c.json({ error: "Internal error" }, 500);
  });
  api.notFound((c) => c.json({ error: "Not found" }, 404));
  api.use("*", envKeyAuth(deps));
  // Environments are untrusted: no body bigger than a share request needs.
  api.use("*", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "Request is too large" }, 413) }));
  api.use("*", async (c, next) => {
    // An environment whose owner was disabled or removed must still learn that its shares ended.
    if (c.req.method === "GET" && c.req.path.endsWith("/outgoing")) return next();
    await deps.directory.ensureLoaded();
    const owner = deps.directory.ownerOf(c.get("env"));
    if (!owner) throw new HttpError(409, "This environment has no owner");
    if (owner.disabled) throw new HttpError(403, "This environment's owner is disabled");
    await next();
  });
  api.get("/users", (c) => {
    const owner = deps.directory.ownerOf(c.get("env"))!;
    return c.json({ users: deps.directory.users().filter((u) => !u.disabled && u.id !== owner.id)
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, hasEnvironment: deps.directory.envsOf(u.id).length > 0 })) });
  });
  api.post("/", async (c) => {
    const parsed = createInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, "Invalid share request");
    const input: ShareCreateInput = parsed.data;
    const now = deps.now();
    const expires = Date.parse(input.expiresAt);
    if (expires <= now + 59_000 || expires > now + 24 * 3600_000 + 60_000) throw new HttpError(400, "Expiry must be at least a minute and at most 24 hours from now");
    if (new Set(input.recipients.map((r) => r.userId)).size !== input.recipients.length) throw new HttpError(400, "Duplicate recipients");
    const env = c.get("env");
    const shares = await deps.db().tx(async (q) => {
      await lockShares(q);
      // Recheck under the same lock used by user/ownership changes.
      const [owner] = await q.query<{ id: string; disabled: boolean }>(
        "SELECT u.id, u.disabled FROM env_owners e JOIN users u ON u.id = e.user_id WHERE e.env_name = $1", [env]);
      if (!owner) throw new HttpError(409, "This environment has no owner");
      if (owner.disabled) throw new HttpError(403, "This environment's owner is disabled");
      const out: ThreadShare[] = [];
      for (const r of input.recipients) {
        const [u] = await q.query<{ id: string; username: string; display_name: string; disabled: boolean }>("SELECT id, username, display_name, disabled FROM users WHERE id = $1", [r.userId]);
        if (!u || u.disabled || u.id === owner.id) throw new HttpError(400, "Recipients must be active users other than the owner");
        const id = randomUUID();
        await q.query(`INSERT INTO thread_shares (id, owner_user_id, owner_env, owner_environment_id, thread_id, thread_title, recipient_user_id, permission, created_at, expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, owner.id, env, input.environmentId, input.threadId, input.threadTitle, r.userId, input.permission, now, expires]);
        // Insert first so replacing the last grant retains the freshly supplied session.
        await endShares(q, "owner_env = $1 AND thread_id = $2 AND recipient_user_id = $3 AND id <> $4 AND expires_at > $5", [env, input.threadId, r.userId, id, now], "replaced", now, owner.id);
        await q.query(`INSERT INTO share_connections (owner_env, recipient_user_id, token, session_id, environment_id, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (owner_env, recipient_user_id) DO UPDATE
          SET token = EXCLUDED.token, session_id = EXCLUDED.session_id, environment_id = EXCLUDED.environment_id, updated_at = EXCLUDED.updated_at`,
        [env, r.userId, r.sessionToken, r.sessionId, input.environmentId, now]);
        await audit(q, owner.id, "share.create", id, { threadId: input.threadId, recipientUserId: r.userId, permission: input.permission, expiresAt: input.expiresAt });
        out.push({ id, threadId: input.threadId, recipient: { id: u.id, username: u.username, displayName: u.display_name }, permission: input.permission, createdAt: iso(now), expiresAt: iso(expires) });
      }
      return out;
    });
    return c.json({ shares });
  });
  api.post("/:id/end", async (c) => {
    const id = c.req.param("id");
    const parsed = endInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, "Invalid end reason");
    if (!uuid.safeParse(id).success) throw new HttpError(404, "No such share");
    const sessions = await deps.db().tx(async (q) => {
      await lockShares(q);
      const rows = await q.query("SELECT 1 FROM thread_shares WHERE id = $1 AND owner_env = $2", [id, c.get("env")]);
      if (!rows.length) throw new HttpError(404, "No such share");
      return endShares(q, "id = $1", [id], parsed.data.reason, deps.now(), deps.directory.ownerOf(c.get("env"))!.id);
    });
    await revokeShareSessions(sessions, deps.revokeSession);
    return c.json({ ok: true });
  });
  api.get("/outgoing", async (c) => {
    const rows = await deps.db().query<ShareRow>("SELECT * FROM thread_shares WHERE owner_env = $1 AND ended_at IS NULL AND expires_at > $2", [c.get("env"), deps.now()]);
    return c.json({ shares: rows.map((s) => ({ id: s.id, threadId: s.thread_id, recipientUserId: s.recipient_user_id, permission: s.permission, expiresAt: iso(s.expires_at) })) });
  });
  api.get("/incoming", async (c) => {
    const owner = deps.directory.ownerOf(c.get("env"))!;
    const rows = await deps.db().query<ShareRow & { token: string; environment_id: string }>(
      `SELECT s.*, c.token, c.environment_id FROM thread_shares s JOIN share_connections c
       ON c.owner_env = s.owner_env AND c.recipient_user_id = s.recipient_user_id
       WHERE s.recipient_user_id = $1 AND s.ended_at IS NULL AND s.expires_at > $2`, [owner.id, deps.now()]);
    const urls = new Map<string, string | undefined>();
    for (const env of new Set(rows.map((s) => s.owner_env))) urls.set(env, await deps.baseUrlFor(env));
    const shares: IncomingShare[] = [];
    for (const s of rows) {
      const u = deps.directory.user(s.owner_user_id);
      const baseUrl = urls.get(s.owner_env);
      if (!u || u.disabled || !baseUrl) continue;
      shares.push({ id: s.id, owner: { id: u.id, username: u.username, displayName: u.displayName }, threadId: s.thread_id,
        threadTitle: s.thread_title, permission: s.permission, createdAt: iso(s.created_at), expiresAt: iso(s.expires_at),
        environmentId: s.environment_id, baseUrl, token: s.token });
    }
    return c.json({ shares });
  });
  return api;
}

export async function myShares(userId: string, deps: Deps = defaultShareDeps): Promise<MyShares> {
  const rows = await deps.db().query<ShareRow & { owner_name: string; owner_username: string; recipient_name: string; recipient_username: string }>(
    `SELECT s.*, o.display_name AS owner_name, o.username AS owner_username, r.display_name AS recipient_name, r.username AS recipient_username
     FROM thread_shares s JOIN users o ON o.id = s.owner_user_id JOIN users r ON r.id = s.recipient_user_id
     WHERE (s.owner_user_id = $1 OR s.recipient_user_id = $1) AND s.ended_at IS NULL AND s.expires_at > $2 ORDER BY s.created_at DESC`, [userId, deps.now()]);
  const all: AccountShare[] = rows.map((s) => ({ id: s.id, threadId: s.thread_id, threadTitle: s.thread_title,
    owner: { id: s.owner_user_id, username: s.owner_username, displayName: s.owner_name },
    recipient: { id: s.recipient_user_id, username: s.recipient_username, displayName: s.recipient_name },
    permission: s.permission, createdAt: iso(s.created_at), expiresAt: iso(s.expires_at), owner_env: s.owner_env }));
  return { outgoing: all.filter((s) => s.owner.id === userId), incoming: all.filter((s) => s.recipient.id === userId) };
}

export async function stopShare(id: string, user: { id: string; role: string }, deps: Deps = defaultShareDeps): Promise<void> {
  if (!uuid.safeParse(id).success) throw new HttpError(404, "No such share");
  const sessions = await deps.db().tx(async (q) => {
    await lockShares(q);
    const [s] = await q.query<ShareRow>("SELECT * FROM thread_shares WHERE id = $1", [id]);
    if (!s) throw new HttpError(404, "No such share");
    if (user.role !== "admin" && s.owner_user_id !== user.id && s.recipient_user_id !== user.id) throw new HttpError(403, "You cannot stop this share");
    return endShares(q, "id = $1", [id], "stopped", deps.now(), user.id);
  });
  await revokeShareSessions(sessions, deps.revokeSession);
}
