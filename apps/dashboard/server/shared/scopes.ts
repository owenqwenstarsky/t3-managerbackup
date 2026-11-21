/**
 * Developer API key scopes, shared by the server and the dashboard.
 *
 * Two kinds of key: a user's own keys (their environments, their usage) and
 * admins' management keys, which can also run the dashboard's admin
 * functions. A write scope implies the matching read scope.
 */

export type ApiKeyKind = "user" | "management";

export const SCOPES = [
  "envs:read",
  "envs:control",
  "envs:admin",
  "threads:read",
  "threads:write",
  "models",
  "usage:read",
  "users:read",
  "users:write",
  "limits:read",
  "limits:write",
  "proxy:read",
  "proxy:write",
  "boards:read",
  "boards:write",
  "codemaps:read",
] as const;
export type Scope = (typeof SCOPES)[number];

export interface ScopeInfo {
  scope: Scope;
  label: string;
  description: string;
  kinds: ApiKeyKind[];
  group: "Environments" | "Threads" | "Models" | "Usage" | "Users" | "Limits" | "Model proxy" | "Boards" | "Code maps";
}

export const SCOPE_INFO: ScopeInfo[] = [
  { scope: "envs:read", group: "Environments", label: "Read environments", description: "List the environments the key covers, their status and logs.", kinds: ["user", "management"] },
  { scope: "envs:control", group: "Environments", label: "Control environments", description: "Start, stop, restart and update them.", kinds: ["user", "management"] },
  { scope: "envs:admin", group: "Environments", label: "Manage environments", description: "Create (needs every environment) and delete environments, change owners and features.", kinds: ["management"] },
  { scope: "threads:read", group: "Threads", label: "Read threads", description: "Projects, threads, their timelines and live event streams.", kinds: ["user", "management"] },
  { scope: "threads:write", group: "Threads", label: "Run agents", description: "Start threads and send messages. Agents run with full access in the environment.", kinds: ["user", "management"] },
  { scope: "models", group: "Models", label: "Call models", description: "The OpenAI-, Anthropic- and Gemini-compatible model endpoints (/cpa).", kinds: ["user", "management"] },
  { scope: "usage:read", group: "Usage", label: "Read my usage", description: "Your 5-hour and weekly usage windows.", kinds: ["user"] },
  { scope: "users:read", group: "Users", label: "Read users", description: "List users and their environments.", kinds: ["management"] },
  { scope: "users:write", group: "Users", label: "Manage users", description: "Create, update, disable and delete users, and reset passwords.", kinds: ["management"] },
  { scope: "limits:read", group: "Limits", label: "Read usage limits", description: "Everyone's usage windows and the limit policy.", kinds: ["management"] },
  { scope: "limits:write", group: "Limits", label: "Manage usage limits", description: "Reset users' windows and change the limit policy.", kinds: ["management"] },
  { scope: "proxy:read", group: "Model proxy", label: "Read model proxy", description: "Pool accounts, subscription limits, routing and usage statistics.", kinds: ["management"] },
  { scope: "proxy:write", group: "Model proxy", label: "Manage model proxy", description: "Disable, refresh, verify and remove accounts, reset cooldowns, redeem resets, change routing.", kinds: ["management"] },
  { scope: "boards:read", group: "Boards", label: "Read boards", description: "Boards, their cards and activity.", kinds: ["user", "management"] },
  { scope: "boards:write", group: "Boards", label: "Edit cards", description: "Create cards, change them and comment, as on the Boards page.", kinds: ["user", "management"] },
  { scope: "codemaps:read", group: "Code maps", label: "Read code maps", description: "The tracked repositories and their maps.", kinds: ["user", "management"] },
];

/** Scopes that come with another one. */
export const IMPLIES: Partial<Record<Scope, Scope[]>> = {
  "envs:control": ["envs:read"],
  "envs:admin": ["envs:read"],
  "threads:write": ["threads:read"],
  "users:write": ["users:read"],
  "limits:write": ["limits:read"],
  "proxy:write": ["proxy:read"],
  "boards:write": ["boards:read"],
};

export function scopesFor(kind: ApiKeyKind): Scope[] {
  return SCOPE_INFO.filter((s) => s.kinds.includes(kind)).map((s) => s.scope);
}

/** Adds implied scopes, drops unknown ones and ones the kind can't hold, and sorts in SCOPES order. */
export function normalizeScopes(kind: ApiKeyKind, scopes: readonly string[]): Scope[] {
  const allowed = new Set(scopesFor(kind));
  const out = new Set<Scope>();
  for (const s of scopes) {
    if (!allowed.has(s as Scope)) continue;
    out.add(s as Scope);
    for (const i of IMPLIES[s as Scope] ?? []) if (allowed.has(i)) out.add(i);
  }
  return SCOPES.filter((s) => out.has(s));
}

/** Why a scope list is invalid for a kind, or null. */
export function validateScopes(kind: ApiKeyKind, scopes: readonly string[]): string | null {
  if (!scopes.length) return "Choose at least one permission.";
  const allowed = new Set<string>(scopesFor(kind));
  const bad = scopes.find((s) => !allowed.has(s));
  if (bad) return (SCOPES as readonly string[]).includes(bad) ? `A ${kind === "user" ? "user" : "management"} key can't have the ${bad} scope.` : `Unknown scope ${bad}.`;
  return null;
}

export function hasScope(scopes: readonly Scope[], want: Scope): boolean {
  return scopes.includes(want) || scopes.some((s) => IMPLIES[s]?.includes(want));
}

export interface ScopePreset {
  id: string;
  label: string;
  description: string;
  scopes: Scope[];
}

const readScopes = (kind: ApiKeyKind) => scopesFor(kind).filter((s) => s.endsWith(":read"));

export const PRESETS: Record<ApiKeyKind, ScopePreset[]> = {
  user: [
    { id: "full", label: "Full access", description: "Everything a user key can do: environments, agents, models, boards, code maps and your usage.", scopes: scopesFor("user") },
    { id: "agents", label: "Agents", description: "Start and follow threads in your environments.", scopes: normalizeScopes("user", ["envs:read", "threads:write"]) },
    { id: "models", label: "Models only", description: "Call models through the pool, and check your usage.", scopes: normalizeScopes("user", ["models", "usage:read"]) },
    { id: "read", label: "Read only", description: "Read environments, threads, boards, code maps and your usage. Changes nothing.", scopes: normalizeScopes("user", ["envs:read", "threads:read", "usage:read", "boards:read", "codemaps:read"]) },
  ],
  management: [
    { id: "admin", label: "Full admin", description: "Everything, including users, limits and the model proxy.", scopes: scopesFor("management") },
    { id: "ops", label: "Operations", description: "Create, control and delete environments, and run agents in them.", scopes: normalizeScopes("management", ["envs:admin", "envs:control", "threads:write"]) },
    { id: "monitor", label: "Monitoring", description: "Read everything: environments, threads, users, limits, the proxy, boards and code maps.", scopes: readScopes("management") },
    { id: "models", label: "Models only", description: "Call models through the pool. Counted in usage statistics, never limited.", scopes: ["models"] },
    { id: "threads", label: "Threads", description: "Start and follow threads in the key's environments.", scopes: normalizeScopes("management", ["envs:read", "threads:write"]) },
  ],
};

/** What keys made before scopes existed could do. */
export const LEGACY_SCOPES: Scope[] = normalizeScopes("management", ["envs:read", "threads:write"]);

/** The preset with exactly these scopes, if any. */
export function matchPreset(kind: ApiKeyKind, scopes: readonly Scope[]): ScopePreset | undefined {
  const norm = normalizeScopes(kind, scopes).join(",");
  return PRESETS[kind].find((p) => p.scopes.join(",") === norm);
}
