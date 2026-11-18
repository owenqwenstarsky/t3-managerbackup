/**
 * Database migrations, applied in order by `migrate()` (db.ts). Never edit a
 * migration that has shipped: add a new one. They live in TypeScript, not .sql
 * files, so the build output carries them.
 *
 * Conventions: ids are uuids, timestamps bigint ms since the epoch, money
 * bigint micro-dollars (1 USD = 1 000 000).
 */
export interface Migration {
  id: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "users",
    sql: `
CREATE TABLE users (
  id uuid PRIMARY KEY,
  username text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'user')),
  disabled boolean NOT NULL DEFAULT false,
  must_change_password boolean NOT NULL DEFAULT false,
  -- Per-user overrides; NULL uses the global limit.
  limit_5h_micros bigint,
  limit_week_micros bigint,
  unlimited boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL,
  last_login_at bigint
);

CREATE TABLE sessions (
  -- sha256 (hex) of the cookie's token
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  last_seen_at bigint NOT NULL,
  user_agent text
);
CREATE INDEX sessions_user_id ON sessions (user_id);

-- Who an environment belongs to. Its infrastructure record stays in settings.json.
CREATE TABLE env_owners (
  env_name text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT
);
CREATE INDEX env_owners_user_id ON env_owners (user_id);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  at bigint NOT NULL,
  actor uuid,
  action text NOT NULL,
  target text,
  detail jsonb
);
CREATE INDEX audit_log_at ON audit_log (at);
`,
  },
];
