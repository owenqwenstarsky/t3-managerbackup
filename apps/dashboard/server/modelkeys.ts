/**
 * Each person's proxy key for model calls the dashboard makes for them (the
 * small model, smallmodel.ts). Their usage is charged to them under "dashboard"
 * (limits.ts `apiClientKeys`), and the block list covers these keys like
 * every other key of theirs.
 *
 * Postgres (`user_model_keys`) is the record; an in-memory mirror serves the
 * meter and the block list, which can't wait on a query.
 */
import { db, type Queryable } from "./db.js";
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

export const modelKeys = {
  /** Reloads the mirror. Runs one at a time, so an older read never overwrites a newer one. */
  async reload(q: Queryable = db()): Promise<void> {
    const run = chain.then(async () => {
      const rows = await q.query<{ user_id: string; proxy_key: string }>("SELECT user_id, proxy_key FROM user_model_keys");
      mirror = rows.map((r) => ({ userId: r.user_id, key: r.proxy_key }));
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
    const [existing] = await q.query<{ proxy_key: string }>("SELECT proxy_key FROM user_model_keys WHERE user_id = $1", [userId]);
    if (existing) {
      await this.reload(q);
      return existing.proxy_key;
    }
    await q.query("INSERT INTO user_model_keys (user_id, proxy_key, created_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING", [userId, newProxyKey(), now]);
    const [row] = await q.query<{ proxy_key: string }>("SELECT proxy_key FROM user_model_keys WHERE user_id = $1", [userId]);
    if (!row) throw new Error("The model key wasn't saved");
    // The mirror (and with it the meter and block list) knows the key before the proxy does.
    await this.reload(q);
    return row.proxy_key;
  },
  /** For tests. */
  reset(): void {
    mirror = [];
    loaded = false;
  },
};
