/**
 * Postgres access: users, sessions, environment owners and usage limits.
 *
 * A small interface over `pg.Pool` (production) or PGlite (tests, and
 * `DATABASE_URL=pglite:<dir>` for local development), so the rest of the
 * server doesn't care which. Timestamps are stored as bigint milliseconds and
 * money as bigint micro-dollars; both come back as JS numbers.
 */
import { MIGRATIONS } from "./migrations.js";

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs several statements without parameters (migrations). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /** Runs `fn` in a transaction: commits when it resolves, rolls back when it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Wraps a pg Pool. */
export async function pgDb(url: string): Promise<Db> {
  const pg = (await import("pg")).default;
  // int8 (counts, ms timestamps, micro-dollars) fits in a double.
  pg.types.setTypeParser(20, (v: string) => Number(v));
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 10_000 });
  pool.on("error", (e: Error) => console.warn(`Postgres: ${e.message}`));
  const wrap = (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }): Queryable => ({
    async query<T>(sql: string, params?: unknown[]) {
      return (await c.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await c.query(sql);
    },
  });
  const base = wrap(pool);
  return {
    ...base,
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      // A connection whose ROLLBACK failed may still be inside the transaction: never reuse it.
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const out = await fn(wrap(client));
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch((rollback: Error) => {
          broken = rollback;
        });
        throw e;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

/** An embedded Postgres (PGlite): in memory, or in `dir`. A dev dependency, so not in the production image. */
export async function pgliteDb(dir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = dir ? new PGlite(dir) : new PGlite();
  const wrap = (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>; exec: (sql: string) => Promise<unknown> }): Queryable => ({
    async query<T>(sql: string, params?: unknown[]) {
      return (await c.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await c.exec(sql);
    },
  });
  // PGlite runs one query at a time; a transaction holds it, so serialize ours.
  let chain: Promise<unknown> = Promise.resolve();
  return {
    ...wrap(db),
    tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const run = chain.then(() => db.transaction((t) => fn(wrap(t))));
      chain = run.catch(() => undefined);
      return run;
    },
    close: () => db.close(),
  };
}

export async function openDb(url: string): Promise<Db> {
  if (url.startsWith("pglite:")) return pgliteDb(url.slice("pglite:".length) || undefined);
  if (url === "pglite") return pgliteDb();
  return pgDb(url);
}

/** Applies pending migrations, one transaction, serialized across dashboards by an advisory lock. */
export async function migrate(db: Db): Promise<number> {
  return db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(731400)");
    await q.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id integer PRIMARY KEY, name text NOT NULL, applied_at bigint NOT NULL)");
    const done = new Set((await q.query<{ id: number }>("SELECT id FROM schema_migrations")).map((r) => Number(r.id)));
    let applied = 0;
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await q.exec(m.sql);
      await q.query("INSERT INTO schema_migrations (id, name, applied_at) VALUES ($1, $2, $3)", [m.id, m.name, Date.now()]);
      applied++;
    }
    return applied;
  });
}

// --- the dashboard's connection ------------------------------------------------

export type DbState = { state: "connecting" } | { state: "ready" } | { state: "unavailable"; error: string };

let current: Db | undefined;
let status: DbState = { state: "connecting" };
const readyListeners: (() => void)[] = [];

export function dbState(): DbState {
  return status;
}

/** The connection; throws (503) until it's ready. */
export function db(): Db {
  if (!current || status.state !== "ready") {
    const err = new Error(status.state === "unavailable" ? `Database unavailable: ${status.error}` : "The database is still connecting") as Error & { status: number };
    err.status = 503;
    throw err;
  }
  return current;
}

/** Tests: use this connection (already migrated). */
export function useDb(d: Db): void {
  current = d;
  status = { state: "ready" };
  for (const l of readyListeners.splice(0)) l();
}

/** Runs `fn` once the database is ready (right away if it is). */
export function onDbReady(fn: () => void): void {
  if (status.state === "ready") fn();
  else readyListeners.push(fn);
}

/**
 * Connects and migrates. Retries every few seconds for about a minute (the
 * database may still be starting), then keeps trying in the background while
 * the dashboard reports the database as unavailable.
 */
export async function connectDb(url: string, log = console, signal?: AbortSignal): Promise<void> {
  if (!url) {
    status = { state: "unavailable", error: "DATABASE_URL is not set" };
    log.error("DATABASE_URL is not set: sign-in is unavailable. See deploy/.env.example.");
    return;
  }
  const started = Date.now();
  for (let attempt = 1; !signal?.aborted; attempt++) {
    try {
      const d = await openDb(url);
      try {
        const n = await migrate(d);
        if (n) log.log(`Database: applied ${n} migration${n === 1 ? "" : "s"}`);
      } catch (e) {
        await d.close().catch(() => undefined);
        throw e;
      }
      if (signal?.aborted) { await d.close(); return; }
      useDb(d);
      return;
    } catch (e) {
      const msg = (e as Error).message || String(e);
      const waited = Date.now() - started;
      if (waited > 60_000) {
        if (status.state !== "unavailable") log.error(`Database unavailable (${msg}); still retrying every 15 s`);
        status = { state: "unavailable", error: msg };
      }
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, waited > 60_000 ? 15_000 : Math.min(1000 * attempt, 5000));
        signal?.addEventListener("abort", done, { once: true });
        if (signal?.aborted) done();
      });
    }
  }
}
