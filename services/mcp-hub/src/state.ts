/**
 * The hub's desired state, pushed whole by the dashboard (PUT /admin/state):
 * module configs (with their credentials) and the environments allowed in,
 * as token hashes plus the modules each may use. Kept in $DATA_DIR/state.json
 * (0600) so the hub keeps serving across restarts before the next push.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export const ENV_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const MODULE_ID = /^[a-z][a-z0-9-]{0,31}$/;

const envEntry = z.object({
  name: z.string().regex(ENV_NAME),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  modules: z.array(z.string().regex(MODULE_ID)).max(32),
  /** Per-module settings for this environment only (e.g. its Pterodactyl server access). */
  scopes: z.record(z.string().regex(MODULE_ID), z.unknown()).optional(),
});

export const hubStateSchema = z.object({
  /** Base URL environments use to reach the agent port (for transfer links). */
  publicUrl: z.url().optional(),
  modules: z.record(z.string().regex(MODULE_ID), z.unknown()),
  envs: z.array(envEntry).max(1000),
  updatedAt: z.number().optional(),
});

export type HubState = z.infer<typeof hubStateSchema>;
export type EnvEntry = z.infer<typeof envEntry>;

export const EMPTY_STATE: HubState = { modules: {}, envs: [] };

export class InvalidStateError extends Error {}

function checkUniqueEnvironments(envs: HubState["envs"]): void {
  const names = new Set<string>();
  const hashes = new Set<string>();
  for (const env of envs) {
    if (names.has(env.name)) throw new InvalidStateError(`environment "${env.name}" is listed twice`);
    if (hashes.has(env.tokenHash)) throw new InvalidStateError("environments share a token");
    names.add(env.name);
    hashes.add(env.tokenHash);
  }
}

export class StateStore {
  private current: HubState = EMPTY_STATE;
  private loaded = false;

  constructor(private readonly dataDir: string | undefined) {}

  private get file(): string | undefined {
    return this.dataDir ? path.join(this.dataDir, "state.json") : undefined;
  }

  /** Loads the saved state; a missing or broken file starts empty (the dashboard pushes again). */
  load(log: (msg: string) => void = () => {}): HubState {
    const file = this.file;
    if (!file) return this.current;
    try {
      const state = hubStateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      checkUniqueEnvironments(state.envs);
      this.current = state;
      this.loaded = true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") log(`ignoring unreadable state file (${code ?? "invalid state"})`);
      this.current = EMPTY_STATE;
      this.loaded = false;
    }
    return this.current;
  }

  get(): HubState {
    return this.current;
  }

  /** True once a state was pushed (now or before a restart). */
  get pushed(): boolean {
    return this.loaded;
  }

  replace(next: HubState): void {
    checkUniqueEnvironments(next.envs);
    const state = { ...next, updatedAt: next.updatedAt ?? Date.now() };
    const file = this.file;
    if (file && this.dataDir) {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      renameSync(tmp, file);
    }
    this.current = state;
    this.loaded = true;
  }
}
