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
  {
    id: 2,
    name: "usage limits",
    sql: `
-- The global limits (one row). NULL: no limit for that window.
CREATE TABLE limit_policy (
  id integer PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT false,
  limit_5h_micros bigint,
  limit_week_micros bigint,
  updated_at bigint NOT NULL
);
INSERT INTO limit_policy (id, enabled, updated_at) VALUES (1, false, 0);

-- Each user's current windows. A window opens at the first request after the
-- previous one ended (or was reset) and lasts 5 hours or 7 days.
CREATE TABLE usage_windows (
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('5h', 'week')),
  started_at bigint NOT NULL,
  resets_at bigint NOT NULL,
  used_micros bigint NOT NULL DEFAULT 0,
  -- Requests that started before this belong to an earlier window or came
  -- before a reset, so they don't count here (see limits.ts, chargeWindow).
  floor_at bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, kind)
);

-- Every metered request (kept 35 days). event_id makes replays harmless.
CREATE TABLE usage_charges (
  event_id text PRIMARY KEY,
  user_id uuid REFERENCES users (id) ON DELETE CASCADE,
  env_name text NOT NULL,
  ts bigint NOT NULL,
  model text NOT NULL,
  cost_micros bigint NOT NULL,
  unpriced boolean NOT NULL DEFAULT false
);
CREATE INDEX usage_charges_user_ts ON usage_charges (user_id, ts);
CREATE INDEX usage_charges_ts ON usage_charges (ts);

-- Where the meter is in the proxy's usage feed.
CREATE TABLE meter_state (
  id integer PRIMARY KEY CHECK (id = 1),
  cursor text,
  updated_at bigint NOT NULL
);
`,
  },
  {
    id: 3,
    name: "desktop sign-in",
    sql: `
CREATE TABLE desktop_grants (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  device_name text NOT NULL,
  platform text NOT NULL,
  app_version text NOT NULL,
  created_at bigint NOT NULL,
  last_used_at bigint,
  expires_at bigint NOT NULL
);
CREATE INDEX desktop_grants_user_id ON desktop_grants (user_id);
CREATE TABLE desktop_env_prefs (
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  env_name text NOT NULL,
  hidden boolean NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (user_id, env_name)
);
`,
  },
  {
    id: 4,
    name: "desktop session cleanup queue",
    sql: `
-- T3 sessions a deleted desktop grant left in environments; env_name '*' means not yet expanded to every environment.
CREATE TABLE desktop_session_cleanup (
  grant_id uuid NOT NULL,
  env_name text NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (grant_id, env_name)
);
`,
  },
  {
    id: 5,
    name: "user api keys",
    sql: `
-- Users' own developer API keys. Management keys live in settings.json.
CREATE TABLE api_keys (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name text NOT NULL,
  -- sha256 (hex) of the key
  hash text NOT NULL UNIQUE,
  hint text NOT NULL,
  -- "*" or an array of environment names
  envs jsonb NOT NULL,
  scopes jsonb NOT NULL,
  -- The key's own client key in the model proxy, so its usage is charged to the user.
  proxy_key text NOT NULL UNIQUE,
  created_at bigint NOT NULL,
  last_used_at bigint,
  -- A revoked key stops working at once, but its row stays a while so usage
  -- the proxy reports late (requests still running) is still charged.
  revoked_at bigint
);
CREATE INDEX api_keys_user_id ON api_keys (user_id);
`,
  },
  {
    id: 6,
    name: "thread sharing",
    sql: `
CREATE TABLE thread_shares (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  owner_env text NOT NULL,
  owner_environment_id text NOT NULL,
  thread_id text NOT NULL,
  thread_title text NOT NULL DEFAULT '',
  recipient_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission IN ('read', 'read-send')),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  ended_at bigint,
  end_reason text
);
CREATE INDEX thread_shares_owner_env_ended ON thread_shares (owner_env, ended_at);
CREATE INDEX thread_shares_recipient_ended ON thread_shares (recipient_user_id, ended_at);
CREATE TABLE share_connections (
  owner_env text NOT NULL,
  recipient_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token text NOT NULL,
  session_id text NOT NULL,
  environment_id text NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (owner_env, recipient_user_id)
);
`,
  },
  {
    id: 7,
    name: "boards",
    sql: `
CREATE TABLE boards (
  id uuid PRIMARY KEY,
  key text NOT NULL UNIQUE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  item_seq integer NOT NULL DEFAULT 0,
  automation jsonb NOT NULL DEFAULT '{}',
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE TABLE board_statuses (
  id uuid PRIMARY KEY,
  board_id uuid NOT NULL REFERENCES boards (id) ON DELETE CASCADE,
  name text NOT NULL,
  color text NOT NULL,
  category text NOT NULL CHECK (category IN ('todo', 'in_progress', 'review', 'done')),
  position integer NOT NULL
);
CREATE INDEX board_statuses_board ON board_statuses (board_id, position);
CREATE TABLE board_fields (
  id uuid PRIMARY KEY,
  board_id uuid NOT NULL REFERENCES boards (id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text', 'number', 'select', 'date')),
  options jsonb NOT NULL DEFAULT '[]',
  position integer NOT NULL
);
CREATE INDEX board_fields_board ON board_fields (board_id, position);
CREATE TABLE board_items (
  id uuid PRIMARY KEY,
  board_id uuid NOT NULL REFERENCES boards (id) ON DELETE CASCADE,
  number integer NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  status_id uuid NOT NULL REFERENCES board_statuses (id),
  assignee_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  priority text NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
  labels text[] NOT NULL DEFAULT '{}',
  repo text,
  rank text NOT NULL,
  custom jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  plan_md text,
  plan_version integer NOT NULL DEFAULT 0,
  plan_state text NOT NULL DEFAULT 'none' CHECK (plan_state IN ('none', 'planning', 'ready', 'revising', 'approved')),
  plan_body_hash text,
  plan_updated_at bigint,
  manual_move_at bigint,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  closed_at bigint,
  UNIQUE (board_id, number)
);
CREATE INDEX board_items_board ON board_items (board_id, status_id, rank);
CREATE TABLE board_item_links (
  id uuid PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES board_items (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('thread', 'pull_request', 'issue')),
  is_primary boolean NOT NULL DEFAULT false,
  env text,
  environment_id text,
  thread_id text,
  url text,
  title text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'unknown',
  mode text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX board_item_links_item ON board_item_links (item_id);
CREATE UNIQUE INDEX board_item_links_thread ON board_item_links (env, thread_id) WHERE kind = 'thread';
CREATE UNIQUE INDEX board_item_links_url ON board_item_links (item_id, url) WHERE url IS NOT NULL AND kind <> 'thread';
CREATE UNIQUE INDEX board_item_links_primary ON board_item_links (item_id) WHERE is_primary;
CREATE INDEX board_item_links_open ON board_item_links (kind, state);
CREATE TABLE board_activity (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  item_id uuid NOT NULL REFERENCES board_items (id) ON DELETE CASCADE,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'agent', 'system')),
  actor_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  actor_env text,
  actor_thread_id text,
  kind text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  at bigint NOT NULL
);
CREATE INDEX board_activity_item ON board_activity (item_id, seq);
`,
  },
  {
    id: 8,
    name: "board plan sources",
    sql: `
-- The T3 plan a card's plan came from, so a re-sent or growing plan updates its version instead of adding one.
ALTER TABLE board_items ADD COLUMN plan_source_id text;
`,
  },
  {
    id: 9,
    name: "board card watches and content versions",
    sql: `
-- A thread watching its card is woken when someone else changes it (boardwatch.ts).
ALTER TABLE board_item_links ADD COLUMN watching boolean NOT NULL DEFAULT false;
-- Only title, description, repository and custom values bump this, so comments, moves and
-- automation never make someone's open edit conflict.
ALTER TABLE board_items ADD COLUMN content_version integer NOT NULL DEFAULT 0;
`,
  },
  {
    id: 10,
    name: "board default repository",
    sql: `
-- New cards on the board start with this repository (owner/name) unless they name another.
ALTER TABLE boards ADD COLUMN default_repo text;
`,
  },
  {
    id: 11,
    name: "environment identities and desktop shares",
    sql: `
-- Each environment's T3 environment id as the dashboard read it from the container (shares.ts).
-- UNIQUE: no environment can claim another's id, which recipients' apps key their connections by.
CREATE TABLE env_identities (
  env_name text PRIMARY KEY,
  environment_id text NOT NULL UNIQUE,
  pinned_at bigint NOT NULL
);
-- Shares used to be created with the environment's proxy key, which agents can read, and carried
-- an environment id nobody checked. End them once; they lasted at most 24 hours anyway.
UPDATE thread_shares SET ended_at = (extract(epoch from now()) * 1000)::bigint, end_reason = 'security-update'
  WHERE ended_at IS NULL;
DELETE FROM share_connections;
`,
  },
  {
    id: 12,
    name: "board review bot",
    sql: `
-- 'reviewer': the review bot's thread on a card (never primary, never watching).
ALTER TABLE board_item_links ADD COLUMN role text;
-- One review per card and pull request (boardreview.ts).
CREATE TABLE board_reviews (
  id uuid PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES board_items (id) ON DELETE CASCADE,
  pr_url text NOT NULL,
  env text NOT NULL,
  thread_id text,
  thread_url text,
  link_id uuid REFERENCES board_item_links (id) ON DELETE SET NULL,
  head_ref text NOT NULL DEFAULT '',
  base_ref text NOT NULL DEFAULT '',
  can_push boolean NOT NULL DEFAULT true,
  -- auditing: a turn was sent; idle: waiting for commits; ending: settles once the thread is idle.
  state text NOT NULL CHECK (state IN ('auditing', 'idle', 'ending', 'settled', 'closed', 'stopped', 'failed')),
  end_reason text,
  audited_sha text,
  seen_sha text,
  seen_at bigint,
  rounds integer NOT NULL DEFAULT 0,
  turn_started_at bigint,
  ending_since bigint,
  last_error text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (item_id, pr_url)
);
CREATE INDEX board_reviews_active ON board_reviews (state) WHERE state IN ('auditing', 'idle', 'ending');
`,
  },
  {
    id: 13,
    name: "board thread models",
    sql: `
-- Default models for threads started from a board's cards: { plan, implement } (null: environment default).
ALTER TABLE boards ADD COLUMN thread_models jsonb;
-- What a card's thread was started with, so Implement knows which model to switch to.
ALTER TABLE board_item_links ADD COLUMN models jsonb;
`,
  },
  {
    id: 14,
    name: "hub audit cursor",
    sql: `
-- How far the dashboard has read the MCP hub's audit log (agents' Pterodactyl and sandbox actions,
-- copied into audit_log as action 'hub.<tool>'). epoch changes when the hub starts a new log.
CREATE TABLE hub_audit_cursor (
  id smallint PRIMARY KEY CHECK (id = 1),
  epoch text NOT NULL,
  seq bigint NOT NULL
);
CREATE INDEX audit_log_hub ON audit_log (id) WHERE action LIKE 'hub.%';
`,
  },
  {
    // 14 is the hub audit cursor (TM-11 part 1); ids only need to be unique.
    id: 15,
    name: "review branch",
    sql: `
-- The branch a review thread works on, so the worker cleanup keeps the worktrees of reviews still running.
ALTER TABLE board_reviews ADD COLUMN branch text;
`,
  },
  {
    id: 16,
    name: "review verdicts, card dependencies, archive, transcripts",
    sql: `
-- The review bot's last verdict ("Verdict:" line of its summary comment) and how many audits in a row asked for changes.
ALTER TABLE board_reviews ADD COLUMN verdict text;
ALTER TABLE board_reviews ADD COLUMN verdict_summary text;
ALTER TABLE board_reviews ADD COLUMN verdict_at bigint;
ALTER TABLE board_reviews ADD COLUMN verdict_sha text;
ALTER TABLE board_reviews ADD COLUMN rejections integer NOT NULL DEFAULT 0;
-- "This card is blocked by that one."
CREATE TABLE board_item_deps (
  item_id uuid NOT NULL REFERENCES board_items (id) ON DELETE CASCADE,
  blocked_by uuid NOT NULL REFERENCES board_items (id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  PRIMARY KEY (item_id, blocked_by),
  CHECK (item_id <> blocked_by)
);
CREATE INDEX board_item_deps_blocked_by ON board_item_deps (blocked_by);
-- Archived cards leave the board's views but keep their history.
ALTER TABLE board_items ADD COLUMN archived_at bigint;
ALTER TABLE boards ADD COLUMN archive_after_days integer;
-- Read-only transcripts of card threads, kept once the thread settles.
CREATE TABLE board_thread_snapshots (
  id uuid PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES board_items (id) ON DELETE CASCADE,
  env text NOT NULL,
  thread_id text NOT NULL,
  title text NOT NULL,
  role text,
  transcript jsonb NOT NULL,
  created_at bigint NOT NULL,
  UNIQUE (env, thread_id)
);
CREATE INDEX board_thread_snapshots_item ON board_thread_snapshots (item_id);
`,
  },
  {
    id: 17,
    name: "user model keys",
    sql: `
-- Each person's proxy key for model calls the dashboard makes for them (the small model): charged to them.
CREATE TABLE user_model_keys (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  proxy_key text NOT NULL UNIQUE,
  created_at bigint NOT NULL
);
`,
  },
  {
    id: 18,
    name: "settings and encrypted secrets",
    sql: `
CREATE TABLE secrets (
  ref text PRIMARY KEY, key_version integer NOT NULL, wrapped_dek text NOT NULL,
  dek_nonce text NOT NULL, dek_tag text NOT NULL, nonce text NOT NULL,
  ciphertext text NOT NULL, auth_tag text NOT NULL, updated_at bigint NOT NULL
);
CREATE TABLE environments (
  name text PRIMARY KEY, owner_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  role text, created_at bigint NOT NULL, proxy_key_hash text UNIQUE,
  features jsonb, ptero_access jsonb, resources jsonb, keep_awake boolean NOT NULL DEFAULT false,
  idle_stopped_at bigint, record jsonb NOT NULL DEFAULT '{}', version integer NOT NULL DEFAULT 1
);
CREATE INDEX environments_owner ON environments(owner_id);
INSERT INTO environments (name, owner_id, created_at) SELECT env_name,user_id,0 FROM env_owners;
DROP TABLE env_owners;
-- UNION makes this compatibility view read-only; all writes use environments.
CREATE VIEW env_owners AS SELECT name AS env_name,owner_id AS user_id FROM environments WHERE owner_id IS NOT NULL
  UNION ALL SELECT name,owner_id FROM environments WHERE false;
CREATE TABLE app_settings (
  domain text PRIMARY KEY, value jsonb NOT NULL, version integer NOT NULL DEFAULT 1,
  updated_at bigint NOT NULL, updated_by uuid
);
CREATE TABLE management_api_keys (
  id text PRIMARY KEY, hash text NOT NULL UNIQUE, name text NOT NULL, hint text NOT NULL,
  envs jsonb NOT NULL, scopes jsonb, proxy_key_ref text, created_by uuid,
  created_at bigint NOT NULL, last_used_at bigint
);
CREATE TABLE codemap_repos (id text PRIMARY KEY, value jsonb NOT NULL, version integer NOT NULL DEFAULT 1);
CREATE TABLE codemap_runs (repo_id text NOT NULL REFERENCES codemap_repos(id) ON DELETE CASCADE, position integer NOT NULL, value jsonb NOT NULL, PRIMARY KEY(repo_id,position));
CREATE TABLE skills_git_runs (id integer PRIMARY KEY CHECK(id=1), value jsonb NOT NULL);
CREATE TABLE codemap_state (id integer PRIMARY KEY CHECK(id=1), value jsonb NOT NULL);
CREATE TABLE lock_catalog (id integer PRIMARY KEY CHECK(id=1), value jsonb NOT NULL);
ALTER TABLE api_keys ADD COLUMN proxy_key_ref text;
ALTER TABLE api_keys ALTER COLUMN proxy_key DROP NOT NULL;
ALTER TABLE user_model_keys ADD COLUMN proxy_key_ref text;
ALTER TABLE user_model_keys ALTER COLUMN proxy_key DROP NOT NULL;
CREATE INDEX audit_log_action_id ON audit_log(action,id);
CREATE INDEX audit_log_actor_id ON audit_log(actor,id);
`,
  },
];
