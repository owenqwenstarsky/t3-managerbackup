/**
 * The rules, enforced here and not in the environment: an environment only
 * sees and touches sandboxes labelled with its own name, creates at most
 * maxSandboxes of them, no larger than maxSize, always with the admin's
 * auto-stop time and provider environment, and transfers files only through
 * short-lived signed URLs for its own sandboxes. The environment's helper
 * (images/t3-env/sandbox-mcp) checks the same things first for friendlier
 * messages, but anyone with sudo there could skip it, so this is the boundary.
 */
import path from "node:path";
import { ToolError } from "../../errors.js";
import { type SandboxConfig, type Size, SIZE_NAMES, sizeRank } from "./config.js";
import { type SandboxClient, type SandboxInfo, type SignedUrl, TRANSFER_ROOTS, isDead, isLive } from "./provider.js";

export const LABEL_MANAGED = "t3m-managed";
export const LABEL_ENV = "t3m-env";
export const LABEL_SESSION = "t3m-session";
/** Short commands (setup, unpacking, reading logs); long ones are started and polled. */
export const MAX_RUN_SEC = 600;
export const URL_TTL_SEC = 3600;
/** How long a sandbox's owner is remembered, so polling a command doesn't look it up every time. */
const OWNER_CACHE_MS = 60_000;
const ENV_VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

export interface CreateArgs {
  name?: string;
  size?: Size;
  fromSnapshot?: string;
  envVars?: Record<string, string>;
  session: string;
}

export class SandboxService {
  private readonly owners = new Map<string, { env: string; at: number }>();

  constructor(
    private readonly client: SandboxClient,
    private readonly now: () => number = Date.now,
  ) {}

  envLabels(env: string): Record<string, string> {
    return { [LABEL_MANAGED]: "1", [LABEL_ENV]: env };
  }

  /** The sandbox if it is this environment's; otherwise a ToolError. */
  async owned(env: string, id: string): Promise<SandboxInfo> {
    const s = await this.client.get(this.checkId(id));
    if (s.labels[LABEL_MANAGED] !== "1" || s.labels[LABEL_ENV] !== env) {
      throw new ToolError(`Sandbox ${id} doesn't belong to this environment, so these tools won't touch it.`);
    }
    this.owners.set(s.id, { env, at: this.now() });
    return s;
  }

  /** Like owned, but trusts a recent check (for calls repeated while a command runs). */
  private async ownedCached(env: string, id: string): Promise<void> {
    const hit = this.owners.get(this.checkId(id));
    if (hit && hit.env === env && this.now() - hit.at < OWNER_CACHE_MS) return;
    await this.owned(env, id);
  }

  private checkId(id: string): string {
    const v = typeof id === "string" ? id.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(v)) throw new ToolError("sandboxId is required. sandbox_list shows this environment's sandboxes.");
    return v;
  }

  async list(env: string, session?: string): Promise<SandboxInfo[]> {
    const labels = this.envLabels(env);
    if (session) labels[LABEL_SESSION] = session;
    const all = await this.client.list(labels);
    // Belt and braces: the provider filters by label, but only these leave the hub.
    return all.filter((s) => s.labels[LABEL_MANAGED] === "1" && s.labels[LABEL_ENV] === env && (!session || s.labels[LABEL_SESSION] === session));
  }

  async create(env: string, cfg: SandboxConfig, a: CreateArgs): Promise<{ sandbox: SandboxInfo; live: number }> {
    if (!SESSION_ID.test(a.session)) throw new ToolError("invalid session id");
    const all = await this.list(env);
    await Promise.allSettled(all.filter(isDead).map((s) => this.client.remove(s.id)));
    const live = all.filter(isLive);
    if (live.length >= cfg.maxSandboxes) {
      throw new ToolError(
        `This environment already has ${live.length} sandbox(es), the limit is ${cfg.maxSandboxes}: ${live.map((s) => `${s.id} (${s.state})`).join(", ")}. Delete one you no longer need with sandbox_delete.`,
      );
    }
    const size = a.size ?? cfg.defaultSize;
    if (!SIZE_NAMES.includes(size)) throw new ToolError(`Unknown size ${size}. Sizes: ${SIZE_NAMES.join(", ")}.`);
    if (sizeRank(size) > sizeRank(cfg.maxSize)) {
      throw new ToolError(`Size ${size} is above this environment's limit, ${cfg.maxSize}. Pick ${cfg.maxSize} or smaller, or ask an admin to raise the limit.`);
    }
    for (const k of Object.keys(a.envVars ?? {})) if (!ENV_VAR.test(k)) throw new ToolError(`Invalid environment variable name: ${k}`);
    const sandbox = await this.client.create({
      name: a.name?.trim() || undefined,
      size,
      fromSnapshot: a.fromSnapshot?.trim() || cfg.defaultSnapshot,
      envVars: a.envVars,
      labels: { ...this.envLabels(env), [LABEL_SESSION]: a.session },
      ttlSeconds: cfg.autoStopMinutes * 60,
      environment: cfg.providerEnvironment,
    });
    this.owners.set(sandbox.id, { env, at: this.now() });
    return { sandbox, live: live.length + 1 };
  }

  async remove(env: string, id: string): Promise<SandboxInfo> {
    const s = await this.owned(env, id);
    await this.client.remove(s.id);
    this.owners.delete(s.id);
    return s;
  }

  /** Moves the auto-stop deadline; the time is always the admin's, whatever the environment asks for. */
  async extend(env: string, cfg: SandboxConfig, id: string): Promise<void> {
    await this.ownedCached(env, id);
    await this.client.extend(id, cfg.autoStopMinutes * 60);
  }

  async run(env: string, cfg: SandboxConfig, id: string, command: string, timeoutSec: number) {
    await this.ownedCached(env, id);
    const t = Math.min(MAX_RUN_SEC, cfg.maxCommandTimeoutSec, Math.max(1, Math.round(timeoutSec || 60)));
    return this.client.run(id, this.command(command), t);
  }

  async start(env: string, id: string, command: string): Promise<string> {
    await this.ownedCached(env, id);
    return this.client.startCommand(id, this.command(command));
  }

  async status(env: string, id: string, processId: string): Promise<number | undefined> {
    await this.ownedCached(env, id);
    return this.client.commandExitCode(id, this.processId(processId));
  }

  async stop(env: string, id: string, processId: string): Promise<void> {
    await this.ownedCached(env, id);
    await this.client.stopCommand(id, this.processId(processId));
  }

  async uploadUrl(env: string, id: string, remotePath: string): Promise<SignedUrl> {
    await this.ownedCached(env, id);
    return this.client.uploadUrl(id, this.transferPath(remotePath), URL_TTL_SEC);
  }

  async downloadUrl(env: string, id: string, remotePath: string): Promise<SignedUrl> {
    await this.ownedCached(env, id);
    return this.client.downloadUrl(id, this.transferPath(remotePath), URL_TTL_SEC);
  }

  async fileInfo(env: string, id: string, remotePath: string) {
    await this.ownedCached(env, id);
    return this.client.fileInfo(id, this.transferPath(remotePath));
  }

  private command(c: string): string {
    if (typeof c !== "string" || !c.trim()) throw new ToolError("command is required.");
    if (c.length > 256 * 1024) throw new ToolError("command is too long (256 KB at most); put long scripts in a file first.");
    return c;
  }

  private processId(p: string): string {
    if (typeof p !== "string" || !/^\d{1,12}$/.test(p)) throw new ToolError("invalid process id");
    return p;
  }

  /** An absolute path under a directory files may be transferred to or from. */
  private transferPath(p: string): string {
    if (typeof p !== "string" || !p.startsWith("/")) throw new ToolError("remote paths must be absolute");
    const n = path.posix.normalize(p);
    if (!TRANSFER_ROOTS.some((r) => n.startsWith(`${r}/`))) {
      throw new ToolError(`files can only be transferred under ${TRANSFER_ROOTS.join(" or ")}; copy the file there first`);
    }
    return n;
  }

  /**
   * One cleanup pass over every managed sandbox: deletes the records of
   * stopped or failed ones, and live ones whose environment may no longer use
   * sandboxes (deleted, or access taken away). Returns what it deleted.
   */
  async sweep(allowedEnvs: Set<string>): Promise<{ dead: SandboxInfo[]; orphaned: SandboxInfo[] }> {
    const all = await this.client.list({ [LABEL_MANAGED]: "1" });
    const dead = all.filter(isDead);
    const orphaned = all.filter((s) => isLive(s) && !allowedEnvs.has(s.labels[LABEL_ENV] ?? ""));
    const done = await Promise.allSettled([...dead, ...orphaned].map(async (s) => (await this.client.remove(s.id), s)));
    const removed = new Set(done.flatMap((r) => (r.status === "fulfilled" ? [r.value.id] : [])));
    for (const id of removed) this.owners.delete(id);
    return { dead: dead.filter((s) => removed.has(s.id)), orphaned: orphaned.filter((s) => removed.has(s.id)) };
  }

  async listAll(): Promise<SandboxInfo[]> {
    return this.client.list({ [LABEL_MANAGED]: "1" });
  }

  /** Admin kill switch: any managed sandbox, whoever made it. */
  async terminate(id: string): Promise<SandboxInfo> {
    const s = await this.client.get(this.checkId(id));
    if (s.labels[LABEL_MANAGED] !== "1") throw new ToolError(`Sandbox ${id} wasn't created by T3 Manager; delete it in the provider's console.`);
    await this.client.remove(s.id);
    this.owners.delete(s.id);
    return s;
  }
}
