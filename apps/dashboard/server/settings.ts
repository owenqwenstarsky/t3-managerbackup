import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { DEFAULT_SANDBOX, type SandboxSettings, publicSandbox } from "./sandbox.js";
import { DEFAULT_GIT_AUTHOR, type GitAuthorSettings, type GitCredential } from "./git.js";
import type { GiteaServer } from "./gitea.js";
import { mergePricingDefaults } from "./pricing.js";
import { DEFAULT_PTERO, type PteroSettings, publicPtero } from "./ptero.js";
import { loadResources, type ResourceOverride, type ResourceSettings } from "./resources.js";
import { loadSkillsGit, type SkillsGitSettings } from "./skillsgit.js";
import type { ApiKeyRecord } from "./apikeys.js";
import { loadCodemaps, type CodemapSettings } from "./codemaps.js";
import { loadReviewBot, type ReviewBotSettings } from "./reviewbot.js";
import { loadSmallModel, type SmallModelSettings } from "./smallmodel.js";
import type { LockCatalog, PriceRule, SettingLock, Settings } from "./shared/types.js";

export interface EnvRecord {
  /** Raw proxy client key for this environment (needed to revoke it later). */
  proxyKey?: string;
  owner?: string;
  createdAt: number;
  /** This environment's MCP hub token (only its hash goes to the hub). */
  mcpToken?: string;
  /** Per-environment opt-ins on top of the global switches. */
  features?: { ptero?: boolean; sandbox?: boolean };
  /** This environment's own Pterodactyl access; undefined: the admin's server list as is. */
  pteroAccess?: PteroAccess;
  /** This environment's own resource limits; a field left out uses the default. */
  resources?: ResourceOverride;
  /** Never stopped for being idle. */
  keepAwake?: boolean;
  /** Set when the dashboard stopped it for being idle (ms); cleared when it starts. */
  idleStoppedAt?: number;
  /** "worker": no owner, for the review bot and code maps (workers.ts). */
  role?: "worker";
  /** The developer API's MCP client session in this environment's T3 Code. */
  apiSession?: ApiSessionRecord;
}

/**
 * One environment's Pterodactyl access. `base` applies to every listed server
 * ("inherit": the server's own mode); `servers` overrides single servers and
 * may grant more than the base.
 */
export interface PteroAccess {
  base: "inherit" | "read-only" | "hidden";
  servers: Record<string, "hidden" | "read-only" | "full">;
}

export interface ApiSessionRecord {
  token: string;
  /** ms since epoch */
  expiresAt: number;
  issuedAt: number;
}

interface StoredSettings {
  tsAuthKey: string;
  hostnamePrefix: string;
  image: string;
  pricing: PriceRule[];
  /** Default price batches already merged into a saved `pricing` table (PRICING_MERGES). */
  pricingMerges: string[];
  sessionSecret: string;
  envs: Record<string, EnvRecord>;
  /** Tokens never leave the server: public() only exposes hosts. */
  gitCredentials: GitCredential[];
  gitAuthor: GitAuthorSettings;
  /** Gitea servers gt is logged in to. Tokens never leave the server either. */
  giteaServers: GiteaServer[];
  /** Global agent instructions (markdown) pushed into every environment. */
  agentInstructions: string;
  /** Cloud sandboxes (boat.dev) for the agents. The API key never leaves the server. */
  sandbox: SandboxSettings;
  /** Pterodactyl tools (via the MCP hub). The API key never leaves the server and the hub. */
  ptero: PteroSettings;
  /** Developer API keys. Only their sha256 is stored. */
  apiKeys: ApiKeyRecord[];
  settingLocks: SettingLock[];
  lockOrganization: string;
  lockCatalog: LockCatalog | null;
  /** Code maps: tracked repos, their map state and the mapping runner's settings. */
  codemaps: CodemapSettings;
  /** The review bot that audits board cards' pull requests (boardreview.ts). */
  reviewBot: ReviewBotSettings;
  /** The fast, cheap model for the dashboard's quick jobs, like refining card descriptions (smallmodel.ts). */
  smallModel: SmallModelSettings;
  /** Default container limits and the idle stop (resources.ts). */
  resources: ResourceSettings;
  /** Global skills synced from a Git repository (skillsgit.ts). */
  skillsGit: SkillsGitSettings;
}

const file = () => path.join(config.dataDir, "settings.json");

function load(): StoredSettings {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  let stored: Partial<StoredSettings> & { daytona?: unknown } = {};
  let text: string | undefined;
  try {
    text = readFileSync(file(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (text !== undefined) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      stored = parsed;
    } catch {
      throw new Error(`Invalid settings file: ${file()}`);
    }
  }
  // The Daytona integration was replaced by cloud sandboxes (boat.dev). Its
  // key doesn't work there, so it isn't carried over; the next save drops it,
  // and the next sync removes it from the environments.
  if (stored.daytona) console.warn("Dropped the old Daytona settings: set up Settings → Cloud sandboxes with a boat.dev API key.");
  // Saved first at startup (below), so each batch is merged exactly once.
  const prices = mergePricingDefaults(stored.pricing, stored.pricingMerges);
  return {
    tsAuthKey: stored.tsAuthKey ?? config.seedTsAuthKey,
    hostnamePrefix: stored.hostnamePrefix ?? config.hostnamePrefix,
    image: stored.image ?? config.defaultImage,
    pricing: prices.pricing,
    pricingMerges: prices.applied,
    sessionSecret: stored.sessionSecret ?? randomBytes(32).toString("hex"),
    envs: stored.envs ?? {},
    gitCredentials: stored.gitCredentials ?? [],
    gitAuthor: { ...DEFAULT_GIT_AUTHOR, ...stored.gitAuthor },
    giteaServers: stored.giteaServers ?? [],
    agentInstructions: stored.agentInstructions ?? "",
    sandbox: { ...DEFAULT_SANDBOX, ...stored.sandbox },
    ptero: { ...DEFAULT_PTERO, ...stored.ptero },
    apiKeys: stored.apiKeys ?? [],
    settingLocks: stored.settingLocks ?? [],
    lockOrganization: stored.lockOrganization ?? "T3 Manager",
    lockCatalog: stored.lockCatalog ?? null,
    codemaps: loadCodemaps(stored.codemaps),
    reviewBot: loadReviewBot(stored.reviewBot),
    smallModel: loadSmallModel(stored.smallModel),
    resources: loadResources(stored.resources),
    skillsGit: loadSkillsGit(stored.skillsGit),
  };
}

let current = load();
save(current);

function save(next: StoredSettings): void {
  const tmp = `${file()}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, file());
  current = next;
}

export const settings = {
  get raw(): Readonly<StoredSettings> {
    return current;
  },
  update(patch: Partial<Omit<StoredSettings, "envs" | "sessionSecret">>): void {
    save({ ...current, ...patch });
  },
  env(name: string): EnvRecord | undefined {
    return current.envs[name];
  },
  setEnv(name: string, rec: EnvRecord): void {
    save({ ...current, envs: { ...current.envs, [name]: rec } });
  },
  /** Changes an environment's record, creating it if the container predates records. */
  patchEnv(name: string, patch: Partial<EnvRecord>): EnvRecord {
    const rec: EnvRecord = { ...(current.envs[name] ?? { createdAt: Date.now() }), ...patch };
    save({ ...current, envs: { ...current.envs, [name]: rec } });
    return rec;
  },
  deleteEnv(name: string): void {
    const envs = { ...current.envs };
    delete envs[name];
    save({ ...current, envs });
  },
  public(): Settings {
    const key = current.tsAuthKey;
    return {
      tsAuthKeySet: key !== "",
      tsAuthKeyHint: key ? `${key.slice(0, 14)}…${key.slice(-4)}` : undefined,
      hostnamePrefix: current.hostnamePrefix,
      image: current.image,
      pricing: current.pricing,
      proxyUrl: config.proxyUrl,
      authRequired: true,
      gitCredentials: current.gitCredentials
        .map((g) => ({ host: g.host, customUsername: !!g.username, allowHttp: !!g.allowHttp, updatedAt: g.updatedAt }))
        .sort((a, b) => a.host.localeCompare(b.host)),
      gitAuthor: current.gitAuthor,
      giteaServers: current.giteaServers
        .map((g) => ({ url: g.url, isDefault: !!g.isDefault, updatedAt: g.updatedAt }))
        .sort((a, b) => a.url.localeCompare(b.url)),
      agentInstructions: current.agentInstructions,
      sandbox: publicSandbox(current.sandbox),
      ptero: publicPtero(current.ptero),
      mcpHubConfigured: config.mcpHubManagementKey !== "",
      resources: current.resources,
      smallModel: { model: current.smallModel.model },
    };
  },
};
