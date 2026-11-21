/**
 * Each person's proxy key for model calls the dashboard makes for them (the
 * small model, smallmodel.ts). Their usage is charged to them under "dashboard"
 * (limits.ts `apiClientKeys`), and the block list covers these keys like
 * every other key of theirs.
 *
 * Postgres (`user_model_keys`) is the record; an in-memory mirror serves the
 * meter and the block list, which can't wait on a query.
 */
import { getSecret, putSecret } from "./secrets/store.js";
import { db, type Db, type Queryable } from "./db.js";
import { newProxyKey } from "./apikeys.js";

export interface UserModelKey {
  userId: string;
  key: string;
}

/** Charged under this name in Usage. */
export const MODEL_KEY_ENV = "dashboard";

let mirror: UserModelKey[] = [];
let loaded = false;
let chain: Promise<void> = Promise.resolve();
const listeners: (() => void)[] = [];

async function persistKey(q: Queryable, userId: string, now: number): Promise<string> {
  // Serialize creation before writing the stable secret ref, so a losing create never replaces the winner's key.
  await q.query("SELECT pg_advisory_xact_lock(731402)");
  const [existing] = await q.query<{ proxy_key: string; proxy_key_ref: string }>("SELECT proxy_key, proxy_key_ref FROM user_model_keys WHERE user_id = $1", [userId]);
  if (existing) return existing.proxy_key_ref ? getSecret(existing.proxy_key_ref, q) : existing.proxy_key;
  const key = newProxyKey();
  const ref = await putSecret(`modelkey/${userId}`, key, q);
  await q.query("INSERT INTO user_model_keys (user_id, proxy_key_ref, created_at) VALUES ($1, $2, $3)", [userId, ref, now]);
  return key;
}

export const modelKeys = {
  /** Reloads the mirror. Runs one at a time, so an older read never overwrites a newer one. */
  async reload(q: Queryable = db()): Promise<void> {
    const run = chain.then(async () => {
      const rows = await q.query<{ user_id: string; proxy_key: string; proxy_key_ref: string }>("SELECT user_id, proxy_key, proxy_key_ref FROM user_model_keys");
      mirror = await Promise.all(rows.map(async (r) => ({ userId: r.user_id, key: r.proxy_key_ref ? await getSecret(r.proxy_key_ref,q) : r.proxy_key })));
      loaded = true;
      for (const l of listeners) l();
    });
    chain = run.catch(() => undefined);
    return run;
  },
  /** Called after each reload that may have added a key (to push blocks for it). */
  onChange(fn: () => void): void {
    listeners.push(fn);
  },
  loaded(): boolean {
    return loaded;
  },
  all(): readonly UserModelKey[] {
    return mirror;
  },
  of(userId: string): string | undefined {
    return mirror.find((k) => k.userId === userId)?.key;
  },
  /** The person's key, made on first use. Two dashboards racing keep one key (the first row wins). */
  async forUser(userId: string, q: Queryable = db(), now = Date.now()): Promise<string> {
    const known = this.of(userId);
    if (known) return known;
    const key = "tx" in q ? await (q as Db).tx((transaction) => persistKey(transaction, userId, now)) : await persistKey(q, userId, now);
    // Refresh after commit: waiting on the mirror's queue from inside PGlite's transaction can deadlock a concurrent refresh.
    await this.reload(q);
    return key;
  },
  /** For tests. */
  reset(): void {
    mirror = [];
    loaded = false;
  },
};
