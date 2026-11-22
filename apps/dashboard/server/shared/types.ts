// Types shared by the dashboard server and web UI.

import type { ApiKeyKind, Scope } from "./scopes.js";
import type { PublicPtero } from "../ptero.js";
import type { PublicSandbox } from "../sandbox.js";

export type EnvPhase =
  | "creating"
  | "starting"
  | "needs-login"
  | "joining"
  | "serve-failed"
  | "ready"
  | "stopped"
  | "error";

export interface EnvSummary {
  /** Commit author git uses in this environment, e.g. "alice (T3) <alice@t3.invalid>". */
  gitAuthor?: string;
  name: string;
  containerId: string;
  phase: EnvPhase;
  phaseDetail?: string;
  dockerState: string;
  health?: string;
  createdAt: number;
  /** Who it's for: the owner's display name, or (unassigned) the old free-text owner. */
  owner?: string;
  /** The user it belongs to. Unset: unassigned (admins only). */
  ownerId?: string;
  hostname: string;
  tailnet?: {
    backendState: string;
    dnsName?: string;
    url?: string;
    authUrl?: string;
    ips: string[];
    online?: boolean;
  };
  proxyKeyFingerprint?: string;
  agentsConfigured: boolean;
  image: string;
  /** The container runs an older build than the current environment image. */
  imageOutdated: boolean;
  /** Per-environment opt-ins (e.g. the Pterodactyl tools). */
  features: { ptero: boolean; sandbox: boolean };
  /** The environment's own Pterodactyl access; undefined: the admin's server list as is. */
  pteroAccess?: { base: "inherit" | "read-only" | "hidden"; servers: Record<string, "hidden" | "read-only" | "full"> };
  resources: {
    /** What applies (overrides on top of the defaults). */
    limits: ResourceLimitsView;
    /** This environment's own values; undefined fields use the default. */
    override?: Partial<ResourceLimitsView>;
    /** What the running container has, when it differs from `limits` (applies at the next Update). */
    pending?: ResourceLimitsView;
    keepAwake: boolean;
    /** The dashboard stopped it for being idle (ms). */
    idleStoppedAt?: number;
  };
  /** "worker": belongs to no one, runs the review bot and code maps. */
  role?: "worker";
}

/** Live usage of the host and each running environment (Settings → Environment resources, Environments page). */
export interface ResourceUsage {
  host: { cpus: number; load: [number, number, number]; memTotalBytes: number; memAvailableBytes: number };
  envs: {
    name: string;
    running: boolean;
    cpuPercent?: number;
    memoryBytes?: number;
    memoryLimitBytes?: number;
    pids?: number;
    homeVolumeBytes?: number;
    sampledAt?: number;
    lastActiveAt?: number;
    idleStoppedAt?: number;
  }[];
  idleStopHours: number;
}

/** What an environment image contains (written at build time to /usr/local/share/t3m/toolchains.json). */
export interface ImageToolchains {
  built: string;
  toolchains: string;
  languages: { name: string; tools: string; default: string; versions: string[] }[];
  /** Tools that failed to install when the image was built. */
  missing: string[];
}

export interface ImageInfo {
  name: string;
  /** Not built yet. */
  missing?: boolean;
  id?: string;
  created?: string;
  /** Null for images built before toolchains were listed. */
  toolchains?: ImageToolchains | null;
}

export interface PairLink {
  pairUrl: string;
  hostedUrl: string;
  appLink: string;
  token: string;
  expiresAt: string;
  qrSvg: string;
}

export interface PairedSession {
  sessionId: string;
  method?: string;
  subject?: string;
  client?: { label?: string; [key: string]: unknown };
  connected?: boolean;
  issuedAt?: string;
  expiresAt?: string;
  lastConnectedAt?: string | null;
}

export interface DesktopUser { id: string; username: string; displayName: string; role: "admin" | "user" }
export interface DesktopMe { user: DesktopUser; dashboardUrl: string; grantId: string }
export interface DesktopTokenResponse { token: string; expiresAt: number; me: DesktopMe }
export interface DesktopEnv {
  name: string;
  owner: { username: string; displayName: string } | null;
  mine: boolean;
  phase: EnvSummary["phase"];
  running: boolean;
  url?: string;
  hidden: boolean;
}
export interface DesktopPair { baseUrl: string; credential: string; expiresAt: string }
export interface DesktopGrant { id: string; deviceName: string; platform: string; appVersion: string; createdAt: number; lastUsedAt: number | null; expiresAt: number }
export interface DesktopAuthorizeInput {
  redirectUri: string; state: string; codeChallenge: string; codeChallengeMethod: "S256";
  deviceName: string; platform: string; appVersion: string;
  deny?: boolean;
}
export interface DesktopAuthorizeResult { redirect: string }

export interface PriceRule {
  /** Model id glob, e.g. "claude-opus-5-5*". First match wins. */
  match: string;
  /** USD per million tokens. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  note?: string;
}

export interface Metrics {
  requests: number;
  failures: number;
  error_rate: number;
  input: number;
  output: number;
  reasoning: number;
  cache_read: number;
  cache_creation: number;
  total: number;
  cache_hit_rate: number;
  streams: number;
  avg_latency_ms: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  max_latency_ms: number;
  avg_ttft_ms: number;
}

export interface CostedMetrics extends Metrics {
  /** Estimated USD at API list prices; null when no token in the bucket is priced. */
  cost: number | null;
  /** Tokens that matched no price rule. */
  unpriced_tokens: number;
}

export type UsageDim = "key" | "account" | "model" | "provider";

export interface UsagePoint extends CostedMetrics {
  t: number;
}

export interface UsageSeries {
  id: string;
  value: string;
  label: string;
  total: CostedMetrics;
  points: UsagePoint[];
}

export interface UsageTimeseries {
  from: number;
  to: number;
  step: string;
  stepMs: number;
  group: UsageDim | "none";
  total: CostedMetrics;
  series: UsageSeries[];
  unpricedModels: string[];
  dataFrom?: number;
}

export interface BreakdownRow {
  value: string;
  label: string;
  share: number;
  current: CostedMetrics;
  previous: CostedMetrics;
}

export interface UsageSummary {
  from: number;
  to: number;
  total: CostedMetrics;
  previous: CostedMetrics;
  breakdown: Record<UsageDim, BreakdownRow[]>;
  unpricedModels: string[];
}

export interface Account {
  id: string;
  /** The proxy's stable per-credential index, used by its cooldown reset. */
  authIndex?: string;
  name: string;
  provider: string;
  label?: string;
  email?: string;
  status: string;
  statusMessage?: string;
  disabled: boolean;
  unavailable: boolean;
  requiresSignIn: boolean;
  quotaBlocked: boolean;
  nextRetryAfter?: string;
  lastRefresh?: string;
  accessTokenExpiresAt?: string;
  accountType?: string;
  success: number;
  failed: number;
  recent: { time: string; success: number; failed: number }[];
}

export interface LimitWindow {
  id: string;
  label: string;
  used_percent: number;
  resets_at?: string;
  window_seconds?: number;
}

/** Subscription limits for one account, from GET /t3/v1/limits. */
export interface AccountLimits {
  auth_id: string;
  auth_index?: string;
  provider: string;
  plan?: string;
  /** live: provider usage endpoint (cached 5 min); headers: last proxied response; none: nothing yet. */
  source: "live" | "headers" | "none";
  observed_at?: string;
  fetched_at?: string;
  limit_reached: boolean;
  windows: LimitWindow[];
  extra_usage?: { enabled: boolean; used_percent?: number; used_credits?: number; monthly_limit?: number };
  credits?: { has_credits: boolean; unlimited: boolean; balance?: string };
  /** "Banked" usage-limit resets the account holds (ChatGPT and Claude; only ChatGPT's can be redeemed through the proxy). */
  reset_credits?: { available: number; credits?: { id?: string; granted_at?: string; expires_at?: string }[] };
  error?: string;
}

export interface LimitsResponse {
  accounts: AccountLimits[];
  ttl_seconds: number;
}

/** Providers an admin can sign in to the pool from the Accounts page. */
export type SignInProvider = "claude" | "codex" | "antigravity";

export interface OAuthStart {
  provider: SignInProvider;
  mode: "redirect" | "device";
  url: string;
  state: string;
  userCode?: string;
  expiresAt?: string;
}

export interface OAuthStatus {
  status: "wait" | "ok" | "error" | "cancelled";
  error?: string;
  email?: string;
}

export interface Settings {
  tsAuthKeySet: boolean;
  tsAuthKeyHint?: string;
  hostnamePrefix: string;
  image: string;
  pricing: PriceRule[];
  proxyUrl: string;
  authRequired: boolean;
  /** Configured git servers. Tokens and usernames are never sent to the browser. */
  gitCredentials: { kind?: "token" | "github-app"; appId?: string; installationId?: string; hint?: string; host: string; customUsername: boolean; allowHttp: boolean; updatedAt: number }[];
  gitAuthor: { enabled: boolean; name: string; email: string };
  /** Gitea servers gt (the Gitea CLI) is logged in to. Tokens are never sent to the browser. */
  giteaServers: { url: string; isDefault: boolean; updatedAt: number }[];
  /** Markdown added to ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md in every environment. */
  agentInstructions: string;
  /** Cloud sandboxes for the agents. The API key is never sent to the browser. */
  sandbox: PublicSandbox;
  /** Pterodactyl tools via the MCP hub. The API key is never sent to the browser. */
  ptero: PublicPtero;
  /** MCP_HUB_MANAGEMENT_PASSWORD is set, so the dashboard can manage the hub. */
  mcpHubConfigured: boolean;
  /** Default container limits and the idle stop. */
  resources: { defaults: ResourceLimitsView; idleStopHours: number };
  /** The small model for quick jobs like refining card descriptions ("" = off). */
  smallModel: { model: string };
}

/** Container limits; 0 means no limit. */
export interface ResourceLimitsView {
  memoryGb: number;
  cpus: number;
  pids: number;
}

/** A server the Pterodactyl key can see (Settings → Pterodactyl → Load servers). */
export interface PanelServer {
  id: string;
  uuid: string;
  name: string;
  description: string;
  node: string;
  isOwner: boolean;
  suspended: boolean;
}

/** Result of Settings → Pterodactyl → Test, run by the MCP hub from its own network. */
export interface PteroTestResult {
  ok: boolean;
  message: string;
  account?: { username: string; admin: boolean };
  serverCount?: number;
  nodes?: { node: string; reachable: boolean; detail: string }[];
  warnings: string[];
}

/** Result of pushing MCP hub settings (state to the hub, hub.json to environments). */
export interface McpHubSyncResult extends SandboxSyncResult {
  /** The hub couldn't be updated (unreachable or not set up). */
  hubError?: string;
}

/** Result of pushing the cloud sandbox settings into environment containers. */
export interface SandboxSyncResult {
  synced: number;
  /** Running environments where the MCP server was registered (or removed) right away. */
  applied: string[];
  /** Stopped environments: they pick the change up on their next start. */
  unchecked: string[];
  /** Running on an image without what this needs (e.g. sandboxes through the hub): rebuild the image and update the environment. */
  outdated: string[];
  failed: { env: string; error: string }[];
  /** Docker itself was unreachable. */
  error?: string;
}

/** Result of pushing the global agent instructions into environment containers. */
export interface AgentSyncResult {
  /** Containers the instructions file was written to. */
  synced: number;
  /** Running environments whose CLAUDE.md and AGENTS.md were rewritten. */
  applied: string[];
  /** Stopped environments: they pick the instructions up on their next start. */
  unchecked: string[];
  /** Running on an image too old to apply them: rebuild the image and update the environment. */
  outdated: string[];
  failed: { env: string; error: string }[];
  /** Docker itself was unreachable. */
  error?: string;
}

/** One file of a global skill. */
export interface SkillFileInfo {
  /** Relative to the skill's folder, with forward slashes. */
  path: string;
  size: number;
  /** ms since epoch */
  updatedAt: number;
  /** Opened in an editor (by its name; the content decides in the end). */
  text: boolean;
}

/** A global skill (Skills page): a folder with a SKILL.md. */
export interface SkillSummary {
  name: string;
  /** From SKILL.md's frontmatter. */
  description?: string;
  files: SkillFileInfo[];
  size: number;
  updatedAt: number;
  /** Problems agents would have with it (missing SKILL.md, name, description…). */
  issues: string[];
  /** SKILL.md's t3m-scope tags; undefined: every environment. */
  scope?: string[];
  /** Synced from a Git repository (Skills → Sync from Git): edits here are overwritten. */
  source?: "git";
}

export interface SkillsUsage {
  skills: number;
  bytes: number;
  limits: {
    maxSkills: number;
    maxFilesPerSkill: number;
    maxFileBytes: number;
    maxSkillBytes: number;
    maxTotalBytes: number;
    maxDescriptionLength: number;
  };
}

/** Result of pushing git settings into environment containers. */
export interface GitSyncResult {
  synced: number;
  failed: { env: string; error: string }[];
  /** Per running environment and server: did git (as dev, prompts off) get a token? */
  checks: { env: string; host: string; protocol: string; ok: boolean; detail?: string }[];
  /** Stopped environments: files written, but git couldn't be checked. */
  unchecked: string[];
  /** Docker itself was unreachable. */
  error?: string;
}

/** Result of pushing the Gitea CLI servers into environment containers. */
export interface GiteaSyncResult {
  synced: number;
  failed: { env: string; error: string }[];
  /** Per running environment and server: did `gt auth login` (as dev) succeed? */
  checks: { env: string; url: string; ok: boolean; detail?: string }[];
  /** Running environments where gt did nothing, and why (e.g. gt isn't installed on an old image). */
  skipped: { env: string; reason: string }[];
  /** Messages that don't stop gt from working, such as the default server not being set. */
  warnings: { env: string; message: string }[];
  /** Stopped environments: files written; gt logs in when they next start. */
  unchecked: string[];
  /** Docker itself was unreachable. */
  error?: string;
}

// --- Developer API ----------------------------------------------------------

/** A developer API key as the dashboard shows it (never the key or its hash). */
export interface PublicApiKey {
  id: string;
  /** "user": a user's own key. "management": an admin's management key. */
  kind: ApiKeyKind;
  name: string;
  /** Last 4 characters of the key. */
  hint: string;
  /** "*" for every environment (a user key: every one they own), or the environments it may use. */
  envs: "*" | string[];
  scopes: Scope[];
  createdAt: number;
  lastUsedAt?: number;
  /** User keys, in the admin's list of everyone's keys. */
  owner?: { id: string; username: string; displayName: string };
}

/** Returned once, when a key is created. */
export interface CreatedApiKey {
  key: string;
  apiKey: PublicApiKey;
}

/** GET /api/v1/me */
export interface ApiMe {
  id: string;
  name: string;
  kind: ApiKeyKind;
  envs: "*" | string[];
  scopes: Scope[];
  user?: { id: string; username: string; displayName: string };
}

/** GET /api/v1/envs */
export interface ApiEnv {
  name: string;
  phase: EnvPhase;
  running: boolean;
  url?: string;
}

/** GET /api/v1/envs/:env/projects */
export interface ApiProject {
  id: string;
  title: string;
  workspaceRoot: string;
}

export type ApiThreadStatus =
  | "idle"
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export interface ApiThread {
  id: string;
  projectId: string;
  title: string;
  status: ApiThreadStatus | string;
  /** Opens the thread in this environment's T3 Code web app. */
  url?: string;
  provider: string | null;
  model: string | null;
  runtimeMode: string | null;
  interactionMode: string | null;
  branch: string | null;
  worktreePath: string | null;
  latestRunId: string | null;
  activeRunId: string | null;
  /** Questions or approvals the agent is waiting on. */
  pendingRequestCount: number;
  itemCount: number;
  settled: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ApiRun {
  id: string;
  ordinal: number;
  status: string;
  provider: string | null;
  model: string | null;
  requestedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface ApiItem {
  position: number;
  id: string;
  runId: string | null;
  type: string;
  status: string;
  title: string | null;
  text: string;
  /** More text is available: read the thread with fullText=1. */
  textTruncated: boolean;
  updatedAt: string;
}

export interface ApiThreadPage {
  thread: ApiThread;
  runs: ApiRun[];
  items: ApiItem[];
  nextPosition: number | null;
  hasMore: boolean;
}

// --- users -------------------------------------------------------------------

export type UserRole = "admin" | "user";

export interface UserLimitOverride {
  /** Never limited. */
  unlimited: boolean;
  /** null: use the global limit. */
  fiveHourMicros: number | null;
  weeklyMicros: number | null;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt?: number;
  limits: UserLimitOverride;
  /** Environments this user owns. */
  envs: string[];
}

/** GET /api/session */
export type SessionInfo =
  | { state: "db-unavailable"; error: string }
  | { state: "setup"; kind: "fresh" | "upgrade"; verified: boolean }
  | { state: "signed-out" }
  | { state: "signed-in"; user: PublicUser };

/** A user created by an admin or the setup wizard, with the temporary password shown once. */
export interface CreatedUser {
  user: PublicUser;
  temporaryPassword: string;
}

/** GET /api/setup/info: what the wizard needs to know about the instance. */
export interface SetupInfo {
  kind: "fresh" | "upgrade";
  /** Existing environments and their old free-text owners. */
  envs: { name: string; owner?: string; createdAt?: number }[];
  /** ADMIN_PASSWORD is set in .env (it stops being used after setup). */
  legacyPassword: boolean;
}

// --- usage limits ---------------------------------------------------------------

export type UsageWindowKind = "5h" | "week";

/** Global limits (micro-dollars; 1 USD = 1 000 000). null: no limit for that window. */
export interface LimitPolicy {
  enabled: boolean;
  fiveHourMicros: number | null;
  weeklyMicros: number | null;
  updatedAt: number;
}

export interface UsageWindowView {
  kind: UsageWindowKind;
  /** Spent in the current window (0 for users: they see percentages only). */
  usedMicros: number;
  /** null: no limit (or hidden from users). */
  limitMicros: number | null;
  /** Unset: no window is open (no requests since the last one ended). */
  startedAt?: number;
  resetsAt?: number;
  /** Share of the limit used, 0–100; null without a limit. */
  percent: number | null;
  limited: boolean;
}

export interface UserUsage {
  userId: string;
  /** No limit applies in either window. */
  unlimited: boolean;
  fiveHour: UsageWindowView;
  weekly: UsageWindowView;
  /** Over a limit right now: their environments' requests are refused. */
  limited: boolean;
  /** Spend per environment over the last 7 days (micros hidden from users). */
  envs: { env: string; micros: number; share: number }[];
}

/** GET /api/users/usage */
export interface UsersUsage {
  users: UserUsage[];
  policy: LimitPolicy;
  /** Models used in the last 7 days with no price: they count as $0 toward limits. */
  unpricedModels: string[];
  meter: MeterStatus;
}

export interface MeterStatus {
  /** Last time the meter read the proxy's usage feed successfully. */
  lastRunAt?: number;
  error?: string;
  /** Blocks currently pushed to the proxy. */
  blocked: number;
  blockError?: string;
}

/** GET /api/setup/usage-guide: recent spend per environment, to pick limits. */
export interface UsageGuide {
  envs: { env: string; last7dMicros: number; last5hMicros: number }[];
  error?: string;
}

// --- code maps (Code maps page; admins only) --------------------------------

export type CodemapRepoStatus = "mapping" | "current" | "pending" | "failed" | "no-map" | "unknown";

export interface CodemapRunLogEntry {
  targetSha: string;
  env: string;
  threadId?: string;
  threadUrl?: string;
  result: "published" | "failed" | "cancelled";
  detail?: string;
  rebuild?: boolean;
  at: number;
}

export interface CodemapMapMeta {
  commit: string;
  revision: number;
  mappedAt: number;
  summary: string;
  bytes: number;
  /** The map's other documents (e.g. one per package). */
  parts?: { name: string; bytes: number }[];
}

export interface PublicCodemapRepo {
  id: string;
  title: string;
  cloneUrl: string;
  /** Branch set by the admin; empty: the remote's HEAD. */
  defaultBranch: string;
  /** The branch the last poll resolved. */
  branch?: string;
  headSha?: string;
  headSeenAt?: number;
  mappedSha?: string;
  status: CodemapRepoStatus;
  run?: { targetSha: string; baseSha?: string; rebuild: boolean; startedAt: number; env: string; threadUrl?: string };
  rebuildRequested: boolean;
  failures: number;
  /** The paths the published map cites, checked against its commit (up to 50 missing ones listed). */
  pathCheck?: { commit: string; checkedAt: number; total: number; missing: string[] };
  /** A run to fix the missing paths is waiting to start. */
  fixPathsQueued?: boolean;
  lastError?: string;
  lastErrorAt?: number;
  runs: CodemapRunLogEntry[];
  addedAt: number;
  /** From the hub, when it could be reached. */
  meta?: CodemapMapMeta | null;
}

export interface PublicCodemaps {
  enabled: boolean;
  mapperEnv: string;
  model: { provider: string; model: string; fastMode: boolean };
  pollMinutes: number;
  debounceSeconds: number;
  runTimeoutMinutes: number;
  /** Shown to admins to paste into Gitea's webhook settings. */
  webhookSecret: string;
  pollError?: string;
  lastPollAt?: number;
  repos: PublicCodemapRepo[];
}

export interface CodemapsReply {
  codemaps: PublicCodemaps;
  mcpHubConfigured: boolean;
  /** The hub couldn't be asked for the maps' details. */
  hubError?: string;
  sync?: McpHubSyncResult;
}

/** A tracked repository as the developer API returns it. */
export interface ApiCodemapRepo {
  id: string;
  title: string;
  cloneUrl: string;
  branch?: string;
  headSha?: string;
  mappedSha?: string;
  status: string;
}

export interface CodemapView {
  meta: CodemapMapMeta | null;
  map: string | null;
  /** The map's parts, by name (older hubs send none). */
  parts?: Record<string, string>;
  history: CodemapMapMeta[];
  run: { runId: string; targetSha: string; startedAt: number; expiresAt: number; edits: number; writes: number } | null;
}

// Thread sharing: environment protocol timestamps are ISO-8601 strings.
export type SharePermission = "read" | "read-send";
export type ShareEndReason = "stopped" | "settled" | "archived" | "deleted" | "expired" | "replaced";
export interface SharePerson { id: string; username: string; displayName: string }
export interface ShareUser extends SharePerson { hasEnvironment: boolean }
export interface ShareCreateInput {
  threadId: string;
  threadTitle: string;
  environmentId: string;
  permission: SharePermission;
  expiresAt: string;
  recipients: { userId: string; sessionId: string; sessionToken: string }[];
}
export interface ThreadShare {
  id: string;
  threadId: string;
  recipient: SharePerson;
  permission: SharePermission;
  createdAt: string;
  expiresAt: string;
}
/** An environment's own shares. `sessionId` is the session the dashboard holds for that recipient, so the
    owner's server only turns on grants for sessions it issued and the dashboard registered. */
export interface OutgoingShare {
  id: string; threadId: string; recipientUserId: string; permission: SharePermission; expiresAt: string;
  createdAt: string; recipient: SharePerson; sessionId: string | null;
}
/** A desktop app registering shares its owner's server prepared (`/api/desktop/v1/shares`). */
export interface DesktopShareCreateInput extends ShareCreateInput { env: string }
/** An incoming share without its credential: what an environment (readable by agents) may see. */
export interface ShareSummary {
  id: string; owner: SharePerson; threadId: string; threadTitle: string;
  permission: SharePermission; createdAt: string; expiresAt: string;
}
export interface IncomingShare {
  id: string;
  owner: SharePerson;
  threadId: string;
  threadTitle: string;
  permission: SharePermission;
  createdAt: string;
  expiresAt: string;
  environmentId: string;
  baseUrl: string;
  token: string;
}
export interface AccountShare {
  id: string;
  threadId: string;
  threadTitle: string;
  owner: SharePerson;
  recipient: SharePerson;
  permission: SharePermission;
  createdAt: string;
  expiresAt: string;
  owner_env: string;
}
export interface MyShares { outgoing: AccountShare[]; incoming: AccountShare[] }

export type SettingScope = "server" | "client";
export interface SettingLock {
  scope: SettingScope;
  key: string;
  value: unknown;
  lockedBy: string;
  lockedById: string | null;
  lockedAt: number;
}
export interface CatalogEntry {
  scope: SettingScope;
  key: string;
  label?: string;
  section?: string;
  jsonSchema: object;
  default?: unknown;
}
export interface LockCatalog {
  t3codeVersion: string;
  reportedAt: number;
  entries: CatalogEntry[];
  /** Reported by an environment whose owner is an admin. */
  fromAdmin?: boolean;
}
export interface LockSettings { organization: string; locks: SettingLock[] }
export interface LockSettingsResponse extends LockSettings { catalog: LockCatalog | null }
export interface EnvLockState extends LockSettings { version: string; canManage: boolean }
export interface ShareUsersResponse { users: ShareUser[] }
export interface ShareCreateResponse { shares: ThreadShare[] }
export interface ShareOutgoingResponse { shares: OutgoingShare[] }
export interface ShareIncomingResponse { shares: IncomingShare[] }
export interface ShareReceivedResponse { shares: ShareSummary[] }
export interface ShareEndInput { reason: ShareEndReason }

// --- audit log (GET /api/audit, admin only) ---------------------------------------

/** One audit log entry. `actor` is null for things the system did on its own. */
export interface AuditEntry {
  id: number;
  /** Unix ms. */
  at: number;
  actor: { id: string; username: string } | null;
  /** Dotted name, e.g. `auth.login`, `env.create`, `hub.git.push`. */
  action: string;
  target: string | null;
  detail: unknown;
}
/** A page of the audit log, newest first. `next` is the `before` for the next page, null at the end. */
export interface AuditPage { entries: AuditEntry[]; next: number | null }
/** GET/PUT /api/audit/settings. `retentionDays` 0..3650; 0 keeps entries forever. */
export interface AuditSettings { retentionDays: number }

/** Admin repository policy; empty arrays deny every repository. */
export interface GitAccess { defaultAllow: string[]; users: Record<string, string[]> }
export interface GitAccessResponse extends GitAccess { /** Saved, but the hub could not be updated. */ hubError?: string }
export type GitCredentialInput = { host: string; allowHttp?: boolean } & (
  | { kind?: "token"; token: string; username?: string }
  | { kind: "github-app"; appId: string; installationId: string; privateKey: string; apiUrl?: string }
);

/** PUT /api/git/credentials/:host; omitted fields keep the stored value. */
export interface GitCredentialUpdate {
  kind?: "token" | "github-app";
  token?: string;
  username?: string;
  allowHttp?: boolean;
  appId?: string;
  installationId?: string;
  privateKey?: string;
  /** Empty resets the GitHub API URL to its default. */
  apiUrl?: string;
}
