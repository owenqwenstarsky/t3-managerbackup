/**
 * Models for threads the dashboard starts (board cards, the review bot).
 *
 * - `catalogFrom` turns T3 Code's `orchestrator_capabilities` result into the providers and
 *   models a picker shows, with each model's effort levels and whether it has fast mode.
 * - `resolveSelection` turns a stored `ThreadModel` into the `modelSelection` T3 Code takes.
 *   With the environment's catalog it uses the model's own option ids and drops an effort the
 *   model doesn't offer; without one it guesses by provider like the review bot always did.
 *
 * Kept free of the board store so reviewbot.ts (loaded by settings.ts) can import it.
 */
import type { CatalogModel, CatalogProvider, ModelCatalog, ThreadModel } from "./shared/boards.js";

export type ModelOption = { id: string; value: string | boolean };
export type Selection = { provider: string; model: string; options?: ModelOption[] };

/** Option ids providers use for reasoning effort (Claude `effort`, Codex `reasoningEffort`). */
const EFFORT_IDS = ["effort", "reasoningEffort", "reasoning", "thinkingLevel", "thinking"];

/** The parts of `orchestrator_capabilities` we read (packages/contracts/src/orchestratorMcp.ts). */
export interface CapabilitiesResult {
  providers?: {
    providerInstanceId: string;
    driverKind?: string;
    displayName?: string | null;
    models?: { id: string; label?: string; options?: { id: string; values?: (string | boolean)[]; default?: string | boolean }[] }[];
    constraints?: string[];
  }[];
}

const MAX_PROVIDERS = 50;
const MAX_MODELS = 200;
const MAX_VALUES = 20;
const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");

/** The environment answers this, so everything is checked and capped. */
export function catalogFrom(result: CapabilitiesResult): ModelCatalog {
  const providers: CatalogProvider[] = [];
  for (const p of (Array.isArray(result?.providers) ? result.providers : []).slice(0, MAX_PROVIDERS)) {
    const id = str(p?.providerInstanceId);
    if (!id) continue;
    const models: CatalogModel[] = [];
    for (const m of (Array.isArray(p.models) ? p.models : []).slice(0, MAX_MODELS)) {
      const mid = str(m?.id);
      if (!mid) continue;
      const options = Array.isArray(m.options) ? m.options : [];
      const effort = effortOption(options);
      const efforts = effort ? (effort.values ?? []).filter((v): v is string => typeof v === "string").map((v) => v.slice(0, 40)).slice(0, MAX_VALUES) : [];
      models.push({
        id: mid,
        label: str(m.label) || mid,
        efforts,
        ...(effort && typeof effort.default === "string" ? { effortDefault: effort.default.slice(0, 40) } : {}),
        fastMode: options.some((o) => o?.id === "fastMode"),
      });
    }
    const constraints = (Array.isArray(p.constraints) ? p.constraints : []).map((c) => str(c, 300)).filter(Boolean);
    providers.push({
      id,
      driverKind: str(p.driverKind, 100) || id,
      label: str(p.displayName) || id,
      ...(constraints.length ? { unavailable: constraints.join(" ") } : {}),
      models,
    });
  }
  return { providers };
}

function effortOption<T extends { id: string; values?: (string | boolean)[] }>(options: T[]): T | undefined {
  for (const id of EFFORT_IDS) {
    const o = options.find((x) => x?.id === id && (x.values ?? []).some((v) => typeof v === "string"));
    if (o) return o;
  }
  return undefined;
}

/** The effort option id when there's no catalog to ask (claudeAgent and codex only, as before). */
function guessedEffortId(provider: string): string | null {
  return provider === "claudeAgent" ? "effort" : provider === "codex" ? "reasoningEffort" : null;
}

/** T3 model options for `model`, from the catalog when there is one. */
export function selectionOptions(model: ThreadModel, catalog?: ModelCatalog | null): ModelOption[] {
  const entry = findModel(catalog, model);
  const out: ModelOption[] = [];
  if (entry) {
    // The environment says what this model takes: use its ids, skip what it doesn't offer.
    const known = entry.options;
    const effort = effortOption(known);
    if (model.effort && effort && (effort.values ?? []).includes(model.effort)) out.push({ id: effort.id, value: model.effort });
    if (model.fastMode && known.some((o) => o.id === "fastMode")) out.push({ id: "fastMode", value: true });
    return out;
  }
  const effortId = guessedEffortId(model.provider);
  if (effortId && model.effort) out.push({ id: effortId, value: model.effort });
  if (model.fastMode) out.push({ id: "fastMode", value: true });
  return out;
}

/** The `modelSelection` for a thread (null: let T3 Code pick its default). */
export function resolveSelection(model: ThreadModel | null | undefined, catalog?: ModelCatalog | null): Selection | null {
  if (!model) return null;
  const options = selectionOptions(model, catalog);
  return { provider: model.provider, model: model.model, ...(options.length ? { options } : {}) };
}

/** The catalog keeps raw option ids next to what pickers show, so resolving needs no second call. */
function findModel(catalog: ModelCatalog | null | undefined, model: ThreadModel): { options: { id: string; values?: (string | boolean)[] }[] } | null {
  const raw = catalog ? rawOptions.get(catalog) : undefined;
  return raw?.get(`${model.provider}\u0000${model.model}`) ?? null;
}

/** Raw option descriptors per catalog, kept off the JSON the UI gets. */
const rawOptions = new WeakMap<ModelCatalog, Map<string, { options: { id: string; values?: (string | boolean)[] }[] }>>();

/** Like catalogFrom, but remembers each model's option ids for resolveSelection. */
export function catalogWithOptions(result: CapabilitiesResult): ModelCatalog {
  const catalog = catalogFrom(result);
  const map = new Map<string, { options: { id: string; values?: (string | boolean)[] }[] }>();
  for (const p of (Array.isArray(result?.providers) ? result.providers : []).slice(0, MAX_PROVIDERS)) {
    for (const m of (Array.isArray(p?.models) ? p.models : []).slice(0, MAX_MODELS)) {
      if (typeof p.providerInstanceId !== "string" || typeof m?.id !== "string") continue;
      const options = (Array.isArray(m.options) ? m.options : [])
        .filter((o) => typeof o?.id === "string")
        .map((o) => ({ id: o.id, values: Array.isArray(o.values) ? o.values.slice(0, MAX_VALUES) : [] }));
      map.set(`${p.providerInstanceId}\u0000${m.id}`, { options });
    }
  }
  rawOptions.set(catalog, map);
  return catalog;
}

export interface CatalogDeps {
  capabilities(env: string): Promise<CapabilitiesResult>;
  now?: () => number;
}

const CACHE_MS = 60_000;

/** Reads environments' catalogs, at most once a minute each. Never throws: a failure is `error`. */
export function makeModelCatalogs(deps: CatalogDeps) {
  const cache = new Map<string, { at: number; catalog: Promise<ModelCatalog> }>();
  const now = deps.now ?? Date.now;
  return {
    get(env: string): Promise<ModelCatalog> {
      const hit = cache.get(env);
      if (hit && now() - hit.at < CACHE_MS) return hit.catalog;
      const catalog = deps.capabilities(env).then(
        (r) => catalogWithOptions(r),
        (e: unknown) => {
          cache.delete(env);
          return { providers: [], error: e instanceof Error ? e.message : String(e) } satisfies ModelCatalog;
        },
      );
      cache.set(env, { at: now(), catalog });
      return catalog;
    },
    clear() {
      cache.clear();
    },
  };
}
