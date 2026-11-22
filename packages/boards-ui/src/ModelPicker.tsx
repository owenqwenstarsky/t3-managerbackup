import { useBoardsKit } from "./context";
import type { ModelCatalog, ThreadModel } from "@t3m/boards-core";
import { effortChoices, hasCatalog, modelChoices, offersFastMode, providerChoices, typedModel, withModel, withProvider } from "@t3m/boards-core";
import { Field, Select, Skeleton, Toggle, inputClass } from "./ui";

/**
 * Provider, model, effort and fast mode for a board thread. The lists come from the
 * environment's T3 Code; when it can't be read the provider and model become typed fields.
 */
export function ModelPicker({
  label,
  value,
  onChange,
  catalog,
  loading,
  nullLabel = "Environment default",
}: {
  label: string;
  value: ThreadModel | null;
  onChange: (v: ThreadModel | null) => void;
  catalog: ModelCatalog | undefined;
  loading?: boolean;
  /** What "no choice" means here, e.g. "Same as planning". */
  nullLabel?: string;
}) {
  const { modelPlaceholder } = useBoardsKit();
  if (loading) return <Skeleton className="h-9" />;
  const readError = catalog?.error;
  const listed = hasCatalog(catalog);
  const efforts = value ? effortChoices(catalog, value) : null;
  const fast = value ? offersFastMode(catalog, value) : false;
  const provider = catalog?.providers.find((p) => p.id === value?.provider);
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1.5 text-[13px] font-medium text-ink">{label}</legend>
      <div className="grid gap-2 sm:grid-cols-[1fr_1.4fr]">
        {listed ? (
          <Select label={`${label}: provider`} className="w-full" value={value?.provider ?? ""} onChange={(v) => onChange(withProvider(catalog, v))} options={providerChoices(catalog, value, nullLabel)} />
        ) : (
          <input
            aria-label={`${label}: provider`}
            className={inputClass}
            value={value?.provider ?? ""}
            placeholder={`Provider (empty: ${nullLabel.toLowerCase()})`}
            spellCheck={false}
            onChange={(e) => onChange(typedModel(value, { provider: e.target.value }))}
          />
        )}
        {listed ? (
          value && <Select label={`${label}: model`} className="w-full" value={value.model} onChange={(v) => onChange(withModel(catalog, value, v))} options={modelChoices(catalog, value, { placeholder: modelPlaceholder })} />
        ) : (
          <input
            aria-label={`${label}: model`}
            className={inputClass}
            value={value?.model ?? ""}
            placeholder="Model, e.g. claude-opus-5-5"
            spellCheck={false}
            onChange={(e) => onChange(typedModel(value, { model: e.target.value }))}
          />
        )}
      </div>
      {value && (efforts || fast) && (
        <div className="grid items-end gap-2 sm:grid-cols-[1fr_1.4fr]">
          {efforts ? (
            <Field label="Effort">
              <Select label={`${label}: effort`} className="w-full" value={value.effort} onChange={(v) => onChange({ ...value, effort: v })} options={efforts} />
            </Field>
          ) : (
            <span />
          )}
          {fast && (
            <div className="flex h-9 items-center justify-between gap-3 rounded-lg border border-line px-3">
              <span className="text-[13px]">Fast mode</span>
              <Toggle checked={value.fastMode} onChange={(v) => onChange({ ...value, fastMode: v })} label={`${label}: fast mode`} />
            </div>
          )}
        </div>
      )}
      {provider?.unavailable && <p className="text-xs text-ink-2" style={{ color: "var(--warning)" }}>{provider.unavailable}</p>}
      {!listed && readError && <p className="text-xs text-ink-3">Couldn't read this environment's models ({readError}). Type the provider instance and model ids.</p>}
    </fieldset>
  );
}
