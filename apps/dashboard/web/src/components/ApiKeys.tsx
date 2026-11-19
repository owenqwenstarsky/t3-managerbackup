import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, KeyRound, Lock, Pencil, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { IMPLIES, matchPreset, normalizeScopes, PRESETS, SCOPE_INFO, type ApiKeyKind, type Scope } from "../../../server/shared/scopes";
import type { CreatedApiKey, PublicApiKey } from "../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "./feedback";
import { Button, CopyButton, Field, IconButton, Modal, Notice, RelativeTime, Segmented, Skeleton, Spinner, cx, inputClass } from "./ui";
import { api } from "../lib/api";

const SCOPE_LABEL = new Map(SCOPE_INFO.map((s) => [s.scope, s.label]));

/** A key's permissions in a few words: its preset, or its scopes. */
function scopeSummary(kind: ApiKeyKind, scopes: Scope[]): string {
  const preset = matchPreset(kind, scopes);
  if (preset) return preset.label;
  // Read scopes implied by a write scope add nothing to the summary.
  const implied = new Set(scopes.flatMap((s) => IMPLIES[s] ?? []));
  return scopes
    .filter((s) => !implied.has(s))
    .map((s) => SCOPE_LABEL.get(s) ?? s)
    .join(", ");
}

// --- list -----------------------------------------------------------------------

export function ApiKeyList({
  keys,
  loading,
  error,
  empty,
  onEdit,
  onRevoke,
  revoking,
}: {
  keys: PublicApiKey[] | undefined;
  loading?: boolean;
  error?: unknown;
  empty: string;
  onEdit?: (k: PublicApiKey) => void;
  onRevoke: (k: PublicApiKey) => void;
  revoking?: string;
}) {
  if (error) return <Notice tone="critical">{errorMessage(error)}</Notice>;
  if (loading || !keys) return <Skeleton className="h-14 rounded-lg" />;
  if (keys.length === 0) return <div className="rounded-lg border border-dashed border-line px-4 py-5 text-center text-[13px] text-ink-3">{empty}</div>;
  return (
    <div className="rounded-lg border border-line divide-y divide-line">
      {keys.map((k) => (
        <div key={k.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2.5">
          <KeyRound className="size-4 text-ink-3 shrink-0" />
          <div className="min-w-0 flex-1 basis-60">
            <div className="text-[13px] font-medium truncate">
              {k.name} <span className="font-mono text-xs text-ink-3">t3mk_…{k.hint}</span>
              {k.owner && <span className="ml-1.5 text-xs font-normal text-ink-3">{k.owner.displayName} (@{k.owner.username})</span>}
            </div>
            <div className="text-xs text-ink-3">
              <span className="text-ink-2">{scopeSummary(k.kind, k.scopes)}</span> · {k.envs === "*" ? (k.kind === "user" ? "All your environments" : "All environments") : k.envs.join(", ")}
            </div>
            <div className="text-xs text-ink-3">
              <RelativeTime value={k.createdAt} prefix="created" /> · {k.lastUsedAt ? <RelativeTime value={k.lastUsedAt} prefix="last used" /> : "never used"}
            </div>
          </div>
          <div className="flex items-center gap-1">
            {onEdit && <IconButton label={`Edit ${k.name}`} icon={<Pencil className="size-4" />} onClick={() => onEdit(k)} />}
            <IconButton label={`Revoke ${k.name}`} icon={<Trash2 className="size-4" />} loading={revoking === k.id} onClick={() => onRevoke(k)} />
          </div>
        </div>
      ))}
    </div>
  );
}

// --- section (list + create/edit/revoke) -------------------------------------------

/**
 * A kind of key's whole UI: the list, a create button, the editor and the
 * one-time reveal. `endpoint`: "/api-keys" (management) or "/me/api-keys".
 */
export function ApiKeysSection({
  kind,
  endpoint,
  keys,
  loading,
  error,
  envChoices,
  envsLoading,
}: {
  kind: ApiKeyKind;
  endpoint: string;
  keys: PublicApiKey[] | undefined;
  loading?: boolean;
  error?: unknown;
  /** Environments a chosen list can pick from (a user's own, or every one). */
  envChoices: { name: string; detail?: string }[] | undefined;
  envsLoading?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [editing, setEditing] = useState<PublicApiKey | "new" | null>(null);
  const revoke = useMutation({
    mutationFn: (k: PublicApiKey) => api<{ ok: true }>(`${endpoint}/${encodeURIComponent(k.id)}`, { method: "DELETE" }),
    onSuccess: (_, k) => toast.success(`${k.name} revoked`),
    onError: (e) => toast.error("Could not revoke the key", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: [endpoint] }),
  });
  const askRevoke = async (k: PublicApiKey) => {
    const ok = await confirm({
      title: `Revoke ${k.name}?`,
      body: "Requests with this key fail right away, and its open event streams close within 15 seconds. This can't be undone.",
      confirmLabel: "Revoke key",
      danger: true,
    });
    if (ok) revoke.mutate(k);
  };

  return (
    <div>
      <div className="flex items-end justify-between gap-3 mb-2">
        <p className="text-xs text-ink-3">A key is shown once, when it's created. It only opens the developer API, never the dashboard.</p>
        <Button size="sm" variant={keys?.length ? "secondary" : "primary"} icon={<Plus className="size-4" />} onClick={() => setEditing("new")}>
          Create key
        </Button>
      </div>
      <ApiKeyList
        keys={keys}
        loading={loading}
        error={error}
        empty={kind === "user" ? "You have no API keys yet." : "No management keys yet."}
        onEdit={(k) => setEditing(k)}
        onRevoke={(k) => void askRevoke(k)}
        revoking={revoke.isPending ? revoke.variables?.id : undefined}
      />
      {editing && (
        <ApiKeyEditor
          kind={kind}
          endpoint={endpoint}
          existing={editing === "new" ? undefined : editing}
          envChoices={envChoices}
          envsLoading={envsLoading}
          onClose={() => setEditing(null)}
          onSaved={() => qc.invalidateQueries({ queryKey: [endpoint] })}
        />
      )}
    </div>
  );
}

// --- editor -----------------------------------------------------------------------

const GROUPS = [...new Set(SCOPE_INFO.map((s) => s.group))];

export function ApiKeyEditor({
  kind,
  endpoint,
  existing,
  envChoices,
  envsLoading,
  onClose,
  onSaved,
}: {
  kind: ApiKeyKind;
  endpoint: string;
  existing?: PublicApiKey;
  envChoices: { name: string; detail?: string }[] | undefined;
  envsLoading?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const presets = PRESETS[kind];
  const [name, setName] = useState(existing?.name ?? "");
  const [envMode, setEnvMode] = useState<"all" | "some">(existing ? (existing.envs === "*" ? "all" : "some") : kind === "user" ? "all" : "some");
  const [picked, setPicked] = useState<string[]>(existing && existing.envs !== "*" ? existing.envs : []);
  const [scopes, setScopes] = useState<Scope[]>(existing?.scopes ?? presets[0].scopes);
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const preset = matchPreset(kind, scopes);
  const implied = useMemo(() => new Set(scopes.flatMap((s) => IMPLIES[s] ?? [])), [scopes]);
  const usesEnvs = scopes.some((s) => s.startsWith("envs:") || s.startsWith("threads:"));

  const save = useMutation({
    mutationFn: () => {
      const body = { name, envs: envMode === "all" ? "*" : picked, scopes };
      return existing
        ? api<PublicApiKey>(`${endpoint}/${encodeURIComponent(existing.id)}`, { method: "PATCH", body }).then(() => null)
        : api<CreatedApiKey>(endpoint, { body });
    },
    onSuccess: (r) => {
      onSaved();
      if (r) setCreated(r);
      else {
        toast.success(`${name.trim()} updated`);
        onClose();
      }
    },
  });
  const canSave = !!name.trim() && scopes.length > 0 && (envMode === "all" || picked.length > 0) && !save.isPending;

  const toggle = (s: Scope, on: boolean) => setScopes((cur) => normalizeScopes(kind, on ? [...cur, s] : cur.filter((x) => x !== s)));

  if (created) return <CreatedKeyModal created={created} onClose={onClose} />;

  return (
    <Modal
      open
      width="max-w-2xl"
      onClose={onClose}
      title={existing ? `Edit ${existing.name}` : kind === "user" ? "Create an API key" : "Create a management key"}
      subtitle={
        kind === "user"
          ? "Your key works only in environments you own, and its model use counts towards your usage limits."
          : "Management keys can also run the dashboard's admin functions. Their model use is counted in usage statistics, but never limited."
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={() => save.mutate()}>
            {existing ? "Save" : "Create key"}
          </Button>
        </>
      }
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) save.mutate();
        }}
      >
        <Field label="Name" hint="What uses it, e.g. CI, a bot, or your laptop.">
          <input className={inputClass} autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="CI" />
        </Field>

        <div className="space-y-2">
          <div className="text-[13px] font-medium">Permissions</div>
          <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Preset">
            {presets.map((p) => {
              const active = preset?.id === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setScopes(p.scopes)}
                  className={cx(
                    "rounded-lg border px-3 py-2.5 text-left transition-colors",
                    active ? "border-accent bg-accent-wash" : "border-line hover:bg-surface-2",
                  )}
                >
                  <div className="flex items-center gap-1.5 text-[13px] font-medium">
                    {active && <Check className="size-3.5 text-accent" />}
                    {p.label}
                  </div>
                  <div className="mt-0.5 text-xs text-ink-3 leading-snug">{p.description}</div>
                </button>
              );
            })}
          </div>
          <details className="group rounded-lg border border-line" open={!preset}>
            <summary className="cursor-pointer select-none px-3 py-2 text-[13px]">
              {preset ? "Customize" : <span className="font-medium">Custom permissions</span>}
              <span className="ml-2 text-xs text-ink-3">{scopes.length} of {SCOPE_INFO.filter((s) => s.kinds.includes(kind)).length}</span>
            </summary>
            <div className="divide-y divide-line border-t border-line">
              {GROUPS.map((g) => {
                const items = SCOPE_INFO.filter((s) => s.group === g && s.kinds.includes(kind));
                if (!items.length) return null;
                return (
                  <fieldset key={g} className="px-3 py-2">
                    <legend className="sr-only">{g}</legend>
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-3 mb-1">{g}</div>
                    {items.map((s) => {
                      const on = scopes.includes(s.scope);
                      const locked = implied.has(s.scope);
                      return (
                        <label key={s.scope} className={cx("flex items-start gap-2.5 py-1 text-[13px]", locked ? "cursor-default" : "cursor-pointer")}>
                          <input type="checkbox" className="mt-0.5" checked={on} disabled={locked} onChange={(e) => toggle(s.scope, e.target.checked)} />
                          <span className="min-w-0">
                            <span className="font-medium">{s.label}</span> <code className="text-[11px] text-ink-3">{s.scope}</code>
                            {locked && (
                              <span className="ml-1 inline-flex items-center gap-0.5 text-[11px] text-ink-3">
                                <Lock className="size-3" /> included
                              </span>
                            )}
                            <span className="block text-xs text-ink-3">{s.description}</span>
                          </span>
                        </label>
                      );
                    })}
                  </fieldset>
                );
              })}
            </div>
          </details>
          {scopes.length === 0 && <p className="text-xs text-warning">Choose at least one permission.</p>}
        </div>

        <div className="space-y-2">
          <div className="text-[13px] font-medium">Environments</div>
          <Segmented
            label="Environments"
            value={envMode}
            onChange={setEnvMode}
            options={[
              { value: "all", label: kind === "user" ? "All mine, including new ones" : "All, including new ones" },
              { value: "some", label: "Chosen ones" },
            ]}
          />
          {!usesEnvs && <p className="text-xs text-ink-3">These permissions don't use environments, so this only matters if you add some later.</p>}
          {kind === "management" && scopes.includes("envs:admin") && envMode === "some" && (
            <p className="text-xs text-ink-3">Only a key that covers every environment can create new ones.</p>
          )}
          {envMode === "some" &&
            (envChoices ? (
              envChoices.length === 0 ? (
                <p className="text-xs text-ink-3">{kind === "user" ? "You don't own any environments yet." : "There are no environments yet."}</p>
              ) : (
                <div className="rounded-lg border border-line divide-y divide-line max-h-48 overflow-y-auto">
                  {envChoices.map((e) => (
                    <label key={e.name} className="flex items-center gap-3 px-3 py-2 text-[13px] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={picked.includes(e.name)}
                        onChange={(ev) => setPicked((p) => (ev.target.checked ? [...p, e.name] : p.filter((x) => x !== e.name)))}
                      />
                      <span className="font-mono">{e.name}</span>
                      {e.detail && <span className="text-xs text-ink-3">{e.detail}</span>}
                    </label>
                  ))}
                </div>
              )
            ) : envsLoading ? (
              <Spinner />
            ) : null)}
        </div>

        {scopes.includes("threads:write") && (
          <Notice tone="warning">A key that can run agents starts them with full access in its environments, like someone using T3 Code there.</Notice>
        )}
        {save.error && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}

// --- one-time reveal ----------------------------------------------------------------

function CreatedKeyModal({ created, onClose }: { created: CreatedApiKey; onClose: () => void }) {
  const base = `${window.location.origin}/api/v1`;
  const { scopes } = created.apiKey;
  const snippets: { title: string; code: string }[] = [];
  if (scopes.includes("models")) {
    snippets.push({
      title: "OpenAI SDK (Python)",
      code: `from openai import OpenAI\nclient = OpenAI(base_url="${base}/cpa/openai", api_key="$T3M_KEY")\nclient.chat.completions.create(model="gpt-5.5", messages=[{"role": "user", "content": "Hi"}])`,
    });
    snippets.push({
      title: "Claude Code / Anthropic SDK",
      code: `export ANTHROPIC_BASE_URL=${base}/cpa/anthropic\nexport ANTHROPIC_AUTH_TOKEN=$T3M_KEY\nclaude`,
    });
  }
  if (scopes.includes("envs:read") || scopes.includes("threads:read")) {
    snippets.push({ title: "curl", code: `curl -H "Authorization: Bearer $T3M_KEY" \\\n  ${base}/envs` });
  } else if (!scopes.includes("models")) {
    snippets.push({ title: "curl", code: `curl -H "Authorization: Bearer $T3M_KEY" \\\n  ${base}/me` });
  }
  return (
    <Modal
      open
      width="max-w-2xl"
      onClose={onClose}
      title="Copy your API key"
      subtitle="It won't be shown again. If you lose it, revoke it and create another."
      footer={<Button variant="primary" onClick={onClose}>Done</Button>}
    >
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <input className={cx(inputClass, "font-mono text-xs")} readOnly value={created.key} onFocus={(e) => e.currentTarget.select()} aria-label="API key" />
          <CopyButton text={created.key} />
        </div>
        {snippets.map((s) => (
          <div key={s.title}>
            <div className="mb-1 flex items-center justify-between">
              <div className="text-xs font-medium text-ink-2">{s.title}</div>
              <CopyButton text={s.code.replaceAll("$T3M_KEY", created.key)} label="Copy with key" />
            </div>
            <pre className="overflow-x-auto rounded-lg bg-surface-2 p-3 text-xs font-mono text-ink-2">{s.code}</pre>
          </div>
        ))}
        <p className="text-xs text-ink-3">
          The snippets use <span className="font-mono">$T3M_KEY</span> for the key. See <span className="font-mono">docs/developer-api.md</span> for every endpoint.
        </p>
      </div>
    </Modal>
  );
}
