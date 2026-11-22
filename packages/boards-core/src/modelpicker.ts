// Pure helpers for the model pickers (board start dialog, Implement, board settings).
import type { CatalogModel, CatalogProvider, ModelCatalog, ThreadModel } from "./boards.js";

/** Effort levels offered when the environment's catalog can't be read (typed fields). */
export const FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const EFFORT_LABELS: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultracode: "Ultracode",
};
export const effortLabel = (e: string) => EFFORT_LABELS[e] ?? e;

/** Whether the picker shows dropdowns (the environment answered with providers) or typed fields. */
export const hasCatalog = (c: ModelCatalog | null | undefined): c is ModelCatalog => !!c && c.providers.length > 0;

export function findEntry(catalog: ModelCatalog | null | undefined, value: ThreadModel | null): { provider?: CatalogProvider; model?: CatalogModel } {
  if (!catalog || !value) return {};
  const provider = catalog.providers.find((p) => p.id === value.provider);
  return { provider, model: provider?.models.find((m) => m.id === value.model) };
}

/** Picking a provider ("" is the default) starts on its first model with that model's defaults. */
export function withProvider(catalog: ModelCatalog | null | undefined, id: string): ThreadModel | null {
  if (!id) return null;
  const first = catalog?.providers.find((p) => p.id === id)?.models[0];
  return { provider: id, model: first?.id ?? "", effort: "", fastMode: false };
}

/** Picking a model keeps the effort and fast mode only where the new model has them. */
export function withModel(catalog: ModelCatalog | null | undefined, value: ThreadModel, modelId: string): ThreadModel {
  const next = { ...value, model: modelId };
  const { model } = findEntry(catalog, next);
  if (!model) return next;
  return { ...next, effort: model.efforts.includes(value.effort) ? value.effort : "", fastMode: value.fastMode && model.fastMode };
}

/** Provider choices, with the saved one kept (marked) when the environment doesn't list it. */
export function providerChoices(catalog: ModelCatalog, value: ThreadModel | null, nullLabel: string): { value: string; label: string }[] {
  const out = [{ value: "", label: nullLabel }];
  for (const p of catalog.providers) out.push({ value: p.id, label: `${p.label}${p.unavailable ? " (unavailable)" : ""}` });
  if (value && !catalog.providers.some((p) => p.id === value.provider)) out.push({ value: value.provider, label: `${value.provider} (not listed)` });
  return out;
}

export function modelChoices(catalog: ModelCatalog, value: ThreadModel, options: { placeholder?: string | false } = {}): { value: string; label: string }[] {
  const models = catalog.providers.find((p) => p.id === value.provider)?.models ?? [];
  const out = models.map((m) => ({ value: m.id, label: m.label }));
  if (value.model && !models.some((m) => m.id === value.model)) out.push({ value: value.model, label: `${value.model} (not listed)` });
  if (!value.model && options.placeholder !== false) out.unshift({ value: "", label: options.placeholder ?? "Pick a model…" });
  return out;
}

/** Effort choices for the selected model; null: the model takes no effort, so the picker hides it. */
export function effortChoices(catalog: ModelCatalog | null | undefined, value: ThreadModel): { value: string; label: string }[] | null {
  const { model } = findEntry(catalog, value);
  const levels = model ? model.efforts : hasCatalog(catalog) && value.model ? [] : FALLBACK_EFFORTS;
  if (!levels.length && !value.effort) return null;
  const out = [{ value: "", label: model?.effortDefault ? `Default (${effortLabel(model.effortDefault)})` : "Default" }, ...levels.map((e) => ({ value: e, label: effortLabel(e) }))];
  if (value.effort && !levels.includes(value.effort)) out.push({ value: value.effort, label: `${effortLabel(value.effort)} (not offered)` });
  return out;
}

/** Whether to show the Fast mode switch for the selected model. */
export function offersFastMode(catalog: ModelCatalog | null | undefined, value: ThreadModel): boolean {
  const { model } = findEntry(catalog, value);
  return model ? model.fastMode : !hasCatalog(catalog) || value.fastMode;
}

/** What stops a selection from being sent, or null. */
export function modelProblem(value: ThreadModel | null): string | null {
  if (!value) return null;
  if (!value.provider.trim()) return "Pick a provider";
  if (!value.model.trim()) return "Pick a model";
  return null;
}

/** Typed fields: an empty provider and model means "default" (null). */
export function typedModel(value: ThreadModel | null, change: Partial<ThreadModel>): ThreadModel | null {
  const next = { provider: "", model: "", effort: "", fastMode: false, ...value, ...change };
  return !next.provider.trim() && !next.model.trim() ? null : next;
}
