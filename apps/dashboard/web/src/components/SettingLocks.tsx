import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState } from "react";
import type { CatalogEntry, LockSettings, LockSettingsResponse, SettingLock } from "../../../server/shared/types";
import { api } from "../lib/api";
import { errorMessage, useConfirm, useToast } from "./feedback";
import { Button, Card, Field, Modal, Notice, RelativeTime, SectionTitle, Select, Skeleton, Toggle, inputClass } from "./ui";
import { editorKind, enumValues, initialValue, parseEditorValue, settingLabel, settingSection } from "../lib/settingLocks";

const CodeEditor = lazy(() => import("./CodeEditor").then((m) => ({ default: m.CodeEditor })));
const identity = (entry: { scope: string; key: string }) => `${entry.scope}:${entry.key}`;
const route = (lock: { scope: string; key: string }) => `/settings/locks/${lock.scope}/${encodeURIComponent(lock.key)}`;
const scopeLabel = (scope: string) => scope === "client" ? "Every device" : "Every environment";
const compactValue = (value: unknown) => typeof value === "boolean" ? value ? "On" : "Off" : JSON.stringify(value);

export function SettingLocksCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useQuery({ queryKey: ["setting-locks"], queryFn: () => api<LockSettingsResponse>("/settings/locks"), refetchInterval: 15_000 });
  const [organization, setOrganization] = useState("");
  const [adding, setAdding] = useState(false);
  useEffect(() => { if (q.data) setOrganization(q.data.organization); }, [q.data?.organization]);
  const done = (result: LockSettings) => {
    qc.setQueryData<LockSettingsResponse>(["setting-locks"], (prev) => prev ? { ...prev, ...result } : undefined);
    void qc.invalidateQueries({ queryKey: ["setting-locks"] });
  };
  const save = useMutation({
    mutationFn: () => api<LockSettings>("/settings/lock-organization", { method: "PUT", body: { organization } }),
    onSuccess: (result) => { done(result); setOrganization(result.organization); toast.success("Lock organization saved"); },
    onError: (e) => toast.error("Could not save organization", errorMessage(e)),
  });
  const unlock = useMutation({
    mutationFn: (lock: SettingLock) => api<LockSettings>(route(lock), { method: "DELETE" }),
    onSuccess: (result) => { done(result); toast.success("Setting unlocked"); },
    onError: (e) => toast.error("Could not unlock setting", errorMessage(e)),
  });
  const clearCatalog = useMutation({
    mutationFn: () => api<LockSettingsResponse>("/settings/lock-catalog", { method: "DELETE" }),
    onSuccess: (result) => { qc.setQueryData(["setting-locks"], result); toast.success("Settings list cleared"); },
    onError: (e) => toast.error("Could not clear the settings list", errorMessage(e)),
  });
  const data = q.data;
  const available = data?.catalog?.entries.filter((entry) => !data.locks.some((lock) => identity(lock) === identity(entry))) ?? [];
  return (
    <Card id="section-locks" className="p-5 space-y-5">
      <SectionTitle title="Locked T3 Code settings" subtitle="Settings locked here apply to every environment. Nobody can change them in T3 Code, admins included, until unlocked. Admins can also lock from T3 Code with the lock button beside a setting." />
      {!data ? q.error ? <Notice tone="critical" title="Could not load locked settings" action={<Button size="sm" onClick={() => q.refetch()}>Retry</Button>}>{errorMessage(q.error)}</Notice> : <Skeleton className="h-28" /> : <>
        <Field label="Organization name" hint="Shown in T3 Code as 'Locked by …'.">
          <div className="flex gap-2">
            <input aria-label="Lock organization name" className={inputClass} maxLength={80} value={organization} onChange={(e) => setOrganization(e.target.value)} />
            <Button loading={save.isPending} disabled={!organization.trim() || organization.trim() === data.organization} onClick={() => save.mutate()}>Save</Button>
          </div>
        </Field>
        {!data.catalog && <Notice title="Settings catalog unavailable">No environment has reported its settings yet. Start an environment on a current image, or lock settings from T3 Code.</Notice>}
        {data.catalog && !data.catalog.fromAdmin && <Notice title="Settings list from a non-admin environment" action={<Button size="sm" loading={clearCatalog.isPending} onClick={() => clearCatalog.mutate()}>Clear</Button>}>No environment owned by an admin has reported its settings, so this list came from another environment. Clear it if it looks wrong; an admin-owned environment's report replaces it.</Notice>}
        {data.locks.length ? <div className="relative overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-ink-3"><tr>{["Setting", "Scope", "Value", "Locked by", "When", ""].map((heading, i) => <th key={i} className="px-2 py-2 font-medium">{heading || <span className="sr-only">Actions</span>}</th>)}</tr></thead>
            <tbody className="divide-y divide-line">{data.locks.map((lock) => {
              const entry = data.catalog?.entries.find((e) => identity(e) === identity(lock));
              const value = compactValue(lock.value);
              return <tr key={identity(lock)}>
                <td className="px-2 py-3 min-w-40"><div className="font-medium">{settingLabel(entry ?? lock)}</div><div className="text-xs text-ink-3">{settingSection(entry ?? lock)}</div><div className="text-xs text-ink-3 font-mono">{lock.key}</div></td>
                <td className="px-2 py-3"><span className="inline-block whitespace-nowrap rounded-md bg-surface-2 px-2 py-1 text-xs">{scopeLabel(lock.scope)}</span></td>
                <td className="px-2 py-3 max-w-56"><div className="max-w-48 truncate font-mono text-xs" title={value}>{value}</div>{lock.value !== null && typeof lock.value === "object" && <details className="text-xs text-ink-3"><summary className="cursor-pointer">Expand JSON</summary><pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(lock.value, null, 2)}</pre></details>}</td>
                <td className="px-2 py-3">{lock.lockedBy}</td>
                <td className="px-2 py-3 whitespace-nowrap text-xs text-ink-3"><RelativeTime value={lock.lockedAt} /></td>
                <td className="px-2 py-3"><Button size="sm" variant="ghost" disabled={unlock.isPending} onClick={async () => {
                  if (await confirm({ title: `Unlock ${settingLabel(entry ?? lock)}?`, body: "Everyone will be able to change this setting in T3 Code again.", confirmLabel: "Unlock" })) unlock.mutate(lock);
                }}>Unlock</Button></td>
              </tr>;
            })}</tbody>
          </table>
        </div> : <div className="rounded-xl border border-dashed border-line p-5 text-sm text-ink-2">No settings are locked. Use the lock button beside a setting in T3 Code to enforce its value for every environment, or choose a setting here.</div>}
        <Button onClick={() => setAdding(true)} disabled={!available.length || data.locks.length >= 500}>Lock a setting</Button>
        {data.catalog && !available.length && <p className="text-xs text-ink-3">Every reported setting is already locked.</p>}
        {adding && <LockSettingModal entries={available} onClose={() => setAdding(false)} onDone={(result) => { done(result); setAdding(false); }} />}
      </>}
    </Card>
  );
}

function LockSettingModal({ entries, onClose, onDone }: { entries: CatalogEntry[]; onClose(): void; onDone(result: LockSettings): void }) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const [draft, setDraft] = useState("");
  const entry = entries.find((e) => identity(e) === selected);
  const visible = entries.filter((e) => `${settingLabel(e)} ${e.key} ${settingSection(e)} ${scopeLabel(e.scope)}`.toLowerCase().includes(search.toLowerCase()));
  const groups = new Map<string, CatalogEntry[]>();
  for (const e of visible) {
    const group = `${scopeLabel(e.scope)} / ${settingSection(e)}`;
    groups.set(group, [...(groups.get(group) ?? []), e]);
  }
  const parsed = entry ? parseEditorValue(entry, draft) : { error: "Choose a setting" };
  const save = useMutation({
    mutationFn: () => api<LockSettings>(route(entry!), { method: "PUT", body: { value: parsed.value } }),
    onSuccess: onDone,
  });
  const kind = entry ? editorKind(entry.jsonSchema) : "json";
  const schema = (entry?.jsonSchema ?? {}) as Record<string, unknown>;
  const choices = entry ? enumValues(schema) : undefined;
  return <Modal open title="Lock a setting" subtitle="The chosen value applies to every environment until an admin unlocks it." onClose={() => { if (!save.isPending) onClose(); }} width="max-w-xl" footer={<>
    <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
    <Button loading={save.isPending} disabled={!entry || !!parsed.error} onClick={() => save.mutate()}>Lock setting</Button>
  </>}>
    <div className="space-y-4">
      <Field label="Find a setting"><input className={inputClass} aria-label="Search settings" placeholder="Search by name, section, or key" value={search} onChange={(e) => setSearch(e.target.value)} data-autofocus /></Field>
      <Field label="Setting">
        <select aria-label="Setting to lock" className={inputClass} value={selected} onChange={(e) => {
          setSelected(e.target.value);
          const next = entries.find((entry) => identity(entry) === e.target.value);
          setDraft(next ? initialValue(next) : "");
          save.reset();
        }}>
          <option value="">Choose a setting…</option>
          {entry && !visible.includes(entry) && <option value={selected}>{settingLabel(entry)}</option>}
          {[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, items]) => <optgroup key={group} label={group}>{items.sort((a, b) => settingLabel(a).localeCompare(settingLabel(b))).map((e) => <option key={identity(e)} value={identity(e)}>{settingLabel(e)} ({e.key})</option>)}</optgroup>)}
        </select>
        {!visible.length && <p className="mt-2 text-xs text-ink-3">No matching settings.</p>}
      </Field>
      {entry && <Field label={`Value for ${settingLabel(entry)}`} hint={typeof schema.description === "string" ? schema.description : undefined}>
        {kind === "enum" && <Select label="Locked value" className="w-full" value={draft} onChange={setDraft} options={[{ value: "", label: "Choose a value…" }, ...choices!.map((v) => ({ value: JSON.stringify(v), label: compactValue(v) }))]} />}
        {kind === "boolean" && <div className="flex items-center gap-3"><Toggle label="Locked value" checked={draft === "true"} onChange={(v) => setDraft(String(v))} /><span className="text-sm">{draft === "true" ? "On" : "Off"}</span></div>}
        {(kind === "number" || kind === "integer") && <input aria-label="Locked value" className={inputClass} type="number" step={kind === "integer" ? 1 : "any"} min={typeof schema.minimum === "number" ? schema.minimum : undefined} max={typeof schema.maximum === "number" ? schema.maximum : undefined} value={draft} onChange={(e) => setDraft(e.target.value)} />}
        {kind === "string" && <input aria-label="Locked value" className={inputClass} value={draft} onChange={(e) => setDraft(e.target.value)} />}
        {kind === "json" && <Suspense fallback={<Skeleton className="h-48" />}><CodeEditor filename="value.json" label="Locked value JSON" height={200} value={draft} onChange={setDraft} /></Suspense>}
        {parsed.error && <p role="alert" className="mt-2 text-xs text-critical">{parsed.error}</p>}
      </Field>}
      {save.error && <Notice tone="critical" title="Could not lock setting">{errorMessage(save.error)}</Notice>}
    </div>
  </Modal>;
}
