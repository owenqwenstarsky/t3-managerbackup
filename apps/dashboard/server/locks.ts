import { allow, defineRoutes } from "./http/policy.js";
/** Server-wide T3 Code settings and environment long-polls. */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { requireAdmin, type AuthEnv } from "./auth.js";
import { db, dbState } from "./db.js";
import type { DesktopAuthEnv } from "./desktopauth.js";
import { envKeyAuth, type EnvAuth, type EnvKeyDeps } from "./envauth.js";
import { HttpError } from "./httperror.js";
import { settings } from "./settings.js";
import { audit, directory } from "./users.js";
import type { CatalogEntry, EnvLockState, LockCatalog, LockSettings, SettingLock, SettingScope } from "./shared/types.js";

export const MAX_LOCKS = 500;
export const MAX_LOCK_VALUE_BYTES = 64 * 1024;
export const MAX_CATALOG_BYTES = 1024 * 1024;
const bad = (message: string): never => { throw new HttpError(400, message); };
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function validateLockKey(scope: unknown, key: unknown): asserts scope is SettingScope {
  if (scope !== "server" && scope !== "client") bad("Scope must be server or client");
  if (typeof key !== "string" || key.length > 200 || !/^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z0-9_-]+)*$/.test(key)) bad("Invalid setting key (maximum 200 characters)");
}

export function validateLockValue(body: unknown): unknown {
  if (!object(body) || !Object.hasOwn(body, "value")) bad("A value is required");
  const value = (body as Record<string, unknown>).value;
  let json: string | undefined;
  try {
    json = JSON.stringify(value, (_key, v: unknown) => {
      if (v === undefined || typeof v === "function" || typeof v === "symbol" || (typeof v === "number" && !Number.isFinite(v))) bad("Value must be JSON");
      return v;
    });
  } catch { bad("Value must be JSON"); }
  if (json === undefined) bad("Value must be JSON");
  if (Buffer.byteLength(json!) > MAX_LOCK_VALUE_BYTES) bad("Value is limited to 64 KB of JSON");
  // The audit log stores values as Postgres jsonb, which rejects NUL characters.
  if (json!.includes("\\u0000")) bad("Value can't contain NUL characters");
  return value;
}

export function validateOrganization(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80) bad("Organization must be 1–80 characters");
  if (/[\u0000-\u001f\u007f]/.test(value as string)) bad("Organization can't contain control characters");
  return (value as string).trim();
}

export function validateCatalog(body: unknown, now: number): LockCatalog {
  if (!object(body) || typeof body.t3codeVersion !== "string" || !Array.isArray(body.entries)) bad("Invalid settings catalog");
  if (!/^[0-9][0-9A-Za-z.+-]{0,63}$/.test((body as { t3codeVersion: string }).t3codeVersion)) bad("Invalid T3 Code version");
  const input = body as { t3codeVersion: string; entries: unknown[] };
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_CATALOG_BYTES) bad("Catalog is limited to 1 MB");
  if (input.entries.length === 0 || input.entries.length > 2000) bad("Catalog must have 1–2000 entries");
  for (const entry of input.entries) {
    if (!object(entry)) bad("Invalid catalog entry");
    const e = entry as Record<string, unknown>;
    validateLockKey(e.scope, e.key);
    if (!object(e.jsonSchema)) bad("Catalog jsonSchema must be an object");
    if ((e.label !== undefined && typeof e.label !== "string") || (e.section !== undefined && typeof e.section !== "string")) bad("Invalid catalog label or section");
  }
  return { t3codeVersion: input.t3codeVersion, entries: input.entries as CatalogEntry[], reportedAt: now };
}

/** Admin-owned environments' reports outrank the rest, so a user's environment can't pin the picker. */
export function shouldReplaceCatalog(stored: LockCatalog | null, next: LockCatalog): boolean {
  if (!stored) return true;
  const rank = (c: LockCatalog) => c.fromAdmin ? 1 : 0;
  if (rank(next) !== rank(stored)) return rank(next) > rank(stored);
  return next.t3codeVersion.localeCompare(stored.t3codeVersion, undefined, { numeric: true }) >= 0;
}

export function upsertLock(locks: SettingLock[], lock: SettingLock): SettingLock[] {
  const index = locks.findIndex((l) => l.scope === lock.scope && l.key === lock.key);
  if (index === -1) {
    if (locks.length >= MAX_LOCKS) bad("At most 500 settings can be locked");
    return [...locks, lock];
  }
  return locks.map((l, i) => i === index ? lock : l);
}
export function removeLock(locks: SettingLock[], scope: SettingScope, key: string): SettingLock[] {
  return locks.filter((l) => l.scope !== scope || l.key !== key);
}
export function lockVersion(organization: string, locks: SettingLock[], canManage: boolean): string {
  return createHash("sha256").update(JSON.stringify([organization, locks, canManage])).digest("hex").slice(0, 16);
}

/** Register before rechecking state to avoid missing a change between read and wait. */
export class LockWaiters {
  private pending = new Set<() => void>();
  private closing = false;
  close(): void { this.closing = true; this.wake(); }
  get size(): number { return this.pending.size; }
  wake(): void { for (const finish of [...this.pending]) finish(); }
  subscribe(signal: AbortSignal, timeoutMs: number): { promise: Promise<void>; cancel(): void } {
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => { finish = resolve; });
    const timer = setTimeout(() => cancel(), timeoutMs);
    const cancel = () => {
      clearTimeout(timer);
      this.pending.delete(cancel);
      signal.removeEventListener("abort", cancel);
      finish();
    };
    this.pending.add(cancel);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted || this.closing) cancel();
    return { promise, cancel };
  }
}
export const lockWaiters = new LockWaiters();
directory.onChange(() => lockWaiters.wake());

export interface LockDeps extends EnvKeyDeps {
  directory: Pick<typeof directory, "ensureLoaded" | "ownerOf">;
  ready(): boolean;
  read(): { settingLocks: SettingLock[]; lockOrganization: string; lockCatalog: LockCatalog | null };
  update(patch: Partial<{ settingLocks: SettingLock[]; lockOrganization: string; lockCatalog: LockCatalog | null }>): void;
  audit(actor: string | null, action: string, target: string | null, detail: unknown): Promise<void>;
  now(): number;
  waiters: LockWaiters;
  pollMs: number;
}
export const defaultLockDeps: LockDeps = {
  directory, ready: () => dbState().state === "ready",
  envKeys: () => Object.entries(settings.raw.envs).flatMap(([env, r]) => r.proxyKey ? [{ env, key: r.proxyKey }] : []),
  read: () => settings.raw, update: (patch) => settings.update(patch),
  audit: (actor, action, target, detail) => audit(db(), actor, action, target, detail),
  now: Date.now, waiters: lockWaiters, pollMs: 25_000,
};
export async function lockOwner(env: string, deps: LockDeps) {
  if (!deps.ready()) return undefined;
  await deps.directory.ensureLoaded();
  const owner = deps.directory.ownerOf(env);
  return owner?.role === "admin" && !owner.disabled ? owner : undefined;
}
const snapshot = (deps: LockDeps): LockSettings => ({ organization: deps.read().lockOrganization, locks: deps.read().settingLocks });
/**
 * `canManage` is always false: an environment's proxy key is readable by its agents, so lock
 * changes come from people only (the dashboard, or the desktop app's sign-in). Kept in the answer
 * so older images hide their lock buttons.
 */
export async function envLockState(_env: string, deps: LockDeps = defaultLockDeps): Promise<EnvLockState> {
  const canManage = false;
  const { organization, locks } = snapshot(deps);
  return { version: lockVersion(organization, locks, canManage), organization, canManage, locks };
}

async function setLock(deps: LockDeps, scope: string, key: string, body: unknown, actor: { id: string; displayName: string }, via: string) {
  validateLockKey(scope, key);
  const value = validateLockValue(body);
  const lock: SettingLock = { scope, key, value, lockedBy: actor.displayName, lockedById: actor.id, lockedAt: deps.now() };
  upsertLock(deps.read().settingLocks, lock); // throws at the lock cap before anything is recorded
  // Audit first: a change that can't be recorded is never applied.
  await deps.audit(actor.id, "lock.set", `${scope}:${key}`, { via, value });
  deps.update({ settingLocks: upsertLock(deps.read().settingLocks, lock) });
  deps.waiters.wake();
}
async function deleteLock(deps: LockDeps, scope: string, key: string, actor: { id: string }, via: string) {
  validateLockKey(scope, key);
  if (!deps.read().settingLocks.some((l) => l.scope === scope && l.key === key)) return;
  await deps.audit(actor.id, "lock.remove", `${scope}:${key}`, { via });
  deps.update({ settingLocks: removeLock(deps.read().settingLocks, scope, key) });
  deps.waiters.wake();
}
const limit = () => bodyLimit({ maxSize: MAX_CATALOG_BYTES, onError: (c) => c.json({ error: "Request is limited to 1 MB" }, 400) });

export function createEnvLocksApi(overrides: Partial<LockDeps> = {}): Hono<EnvAuth> {
  const deps = { ...defaultLockDeps, ...overrides };
  const api = new Hono<EnvAuth>();
  api.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
    console.error("Settings lock request failed", e);
    return c.json({ error: "Internal error" }, 500);
  });
  api.use("*", envKeyAuth(deps));
  api.use("*", limit());
  api.get("/", async (c) => {
    const env = c.get("env");
    const since = c.req.query("since");
    let state = await envLockState(env, deps);
    const deadline = Date.now() + deps.pollMs;
    while (since === state.version && Date.now() < deadline && !c.req.raw.signal.aborted) {
      const waiting = deps.waiters.subscribe(c.req.raw.signal, deadline - Date.now());
      try {
        state = await envLockState(env, deps);
        if (since !== state.version) break;
        await waiting.promise;
        state = await envLockState(env, deps);
      } finally { waiting.cancel(); }
    }
    return c.json(state);
  });
  // Older images still offer lock changes here: say where they went.
  const moved = { error: "Change locks in the T3 Manager desktop app or the dashboard. Update this environment.", code: "moved_to_desktop" };
  api.put("/:scope/:key", (c) => c.json(moved, 410));
  api.delete("/:scope/:key", (c) => c.json(moved, 410));
  api.post("/catalog", async (c) => {
    const catalog = validateCatalog(await c.req.json().catch(() => null), deps.now());
    if (await lockOwner(c.get("env"), deps)) catalog.fromAdmin = true;
    if (shouldReplaceCatalog(deps.read().lockCatalog, catalog)) deps.update({ lockCatalog: catalog });
    return c.body(null, 204);
  });
  return api;
}

/** Mounted on the existing session-authenticated router. */
export function createAdminLocksApi(overrides: Partial<LockDeps> = {}): Hono<AuthEnv> {
  const deps = { ...defaultLockDeps, ...overrides };
  const api = new Hono<AuthEnv>();
  defineRoutes(api).use("*", requireAdmin);
  defineRoutes(api).use("*", limit());
  defineRoutes(api).get("/locks", allow("admin"), (c) => c.json({ ...snapshot(deps), catalog: deps.read().lockCatalog }));
  defineRoutes(api).put("/locks/:scope/:key", allow("admin"), async (c) => {
    await setLock(deps, c.req.param("scope"), c.req.param("key"), await c.req.json().catch(() => null), c.get("user"), "dashboard");
    return c.json(snapshot(deps));
  });
  defineRoutes(api).delete("/locks/:scope/:key", allow("admin"), async (c) => {
    await deleteLock(deps, c.req.param("scope"), c.req.param("key"), c.get("user"), "dashboard");
    return c.json(snapshot(deps));
  });
  defineRoutes(api).put("/lock-organization", allow("admin"), async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const organization = validateOrganization(object(body) ? body.organization : undefined);
    await deps.audit(c.get("user").id, "lock.organization", null, { via: "dashboard", organization });
    if (organization !== deps.read().lockOrganization) {
      deps.update({ lockOrganization: organization });
      deps.waiters.wake();
    }
    return c.json(snapshot(deps));
  });
  // Recovery for a catalog reported by an environment no admin owns; the next report refills it.
  defineRoutes(api).delete("/lock-catalog", allow("admin"), async (c) => {
    await deps.audit(c.get("user").id, "lock.catalog.clear", null, { via: "dashboard" });
    deps.update({ lockCatalog: null });
    return c.json({ ...snapshot(deps), catalog: null });
  });
  return api;
}

/** Lock changes from T3 Code, as an admin signed in to the desktop app (mounted into /api/desktop/v1). */
export function desktopLockRoutes(overrides: Partial<LockDeps> = {}) {
  const deps = { ...defaultLockDeps, ...overrides };
  return (api: Hono<DesktopAuthEnv>) => {
    const admin = (c: { get(key: "desktop"): DesktopAuthEnv["Variables"]["desktop"] }) => {
      const u = c.get("desktop").user;
      if (u.role !== "admin") throw new HttpError(403, "Only an admin can change locks");
      return { id: u.id, displayName: u.display_name };
    };
    const via = (c: { get(key: "desktop"): DesktopAuthEnv["Variables"]["desktop"] }) => `desktop:${c.get("desktop").grant.device_name}`.slice(0, 120);
    api.get("/locks", (c) => c.json(snapshot(deps)));
    api.put("/locks/:scope/:key", async (c) => {
      const actor = admin(c);
      const text = await c.req.text();
      if (text.length > MAX_LOCK_VALUE_BYTES + 1024) throw new HttpError(413, "Request is too large");
      let body: unknown = null;
      try { body = JSON.parse(text); } catch { /* validateLockValue refuses it */ }
      await setLock(deps, c.req.param("scope"), c.req.param("key"), body, actor, via(c));
      return c.json(snapshot(deps));
    });
    api.delete("/locks/:scope/:key", async (c) => {
      await deleteLock(deps, c.req.param("scope"), c.req.param("key"), admin(c), via(c));
      return c.json(snapshot(deps));
    });
  };
}
