/** Connection strings for a server's MySQL database. */
import type { Database } from "./panel.js";

const e = encodeURIComponent;

export function mysqlUrl(db: Database): string {
  const auth = db.password !== undefined ? `${e(db.username)}:${e(db.password)}` : e(db.username);
  return `mysql://${auth}@${db.host}:${db.port}/${e(db.name)}`;
}

export function jdbcUrl(db: Database): string {
  const q = new URLSearchParams({ user: db.username });
  if (db.password !== undefined) q.set("password", db.password);
  return `jdbc:mysql://${db.host}:${db.port}/${e(db.name)}?${q.toString()}`;
}

/** The database as shown to the agent; credentials only when asked for and allowed. */
export function describeDatabase(db: Database, withCredentials: boolean): Record<string, unknown> {
  const base = {
    id: db.id,
    name: db.name,
    username: db.username,
    host: `${db.host}:${db.port}`,
    connectionsFrom: db.connectionsFrom,
    maxConnections: db.maxConnections || "unlimited",
  };
  if (!withCredentials || db.password === undefined) return base;
  return { ...base, password: db.password, mysqlUrl: mysqlUrl(db), jdbcUrl: jdbcUrl(db) };
}
