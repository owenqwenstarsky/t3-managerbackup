import { useQuery } from "@tanstack/react-query";
import { Bot, FilterX, RefreshCw, ScrollText, Search } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AuditEntry, PublicUser } from "../../../server/shared/types";
import { errorMessage, useToast } from "../components/feedback";
import { Button, Card, CopyButton, EmptyState, Field, Modal, Notice, PageHeader, RelativeTime, SectionTitle, Select, Skeleton, StatusBadge, cx, inputClass } from "../components/ui";
import { api } from "../lib/api";
import {
  AUDIT_CATEGORIES,
  EMPTY_FILTERS,
  MAX_RETENTION_DAYS,
  SYSTEM_ACTOR,
  auditEnv,
  auditFilterParams,
  auditOutcome,
  hasAuditFilters,
  readAuditFilters,
  useAuditLog,
  useAuditSettings,
  useSaveAuditSettings,
  type AuditCategory,
  type AuditFilters,
} from "../lib/audit";
import { useDocumentTitle, useHashParams } from "../lib/hooks";

/** Admin page: who did what, from sign-ins and settings changes to agents' git pushes. */
export function AuditPage() {
  useDocumentTitle("Audit log");
  const [params, setParams] = useHashParams();
  const filters = readAuditFilters(params);
  const setFilters = (patch: Partial<AuditFilters>) => setParams(auditFilterParams({ ...filters, ...patch }));
  const log = useAuditLog(filters);
  const [open, setOpen] = useState<AuditEntry | null>(null);
  const entries = useMemo(() => log.data?.pages.flatMap((p) => p.entries) ?? [], [log.data]);
  const filtered = hasAuditFilters(filters);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Audit log"
        description="Sign-ins, admin changes and what agents did through the hub, newest first."
        actions={
          <Button icon={<RefreshCw className="size-4" />} loading={log.isRefetching && !log.isFetchingNextPage} onClick={() => void log.refetch()}>
            Refresh
          </Button>
        }
      />

      <FilterBar filters={filters} onChange={setFilters} onClear={() => setParams(auditFilterParams(EMPTY_FILTERS))} />

      {log.isLoading ? (
        <Card className="p-5 space-y-2" aria-busy="true">
          {Array.from({ length: 8 }, (_, i) => (
            <Skeleton key={i} className="h-9" />
          ))}
        </Card>
      ) : log.error && !entries.length ? (
        <Notice
          tone="critical"
          title="Could not load the audit log"
          action={
            <Button size="sm" onClick={() => void log.refetch()}>
              Retry
            </Button>
          }
        >
          {errorMessage(log.error)}
        </Notice>
      ) : entries.length === 0 ? (
        <EmptyState
          icon={<ScrollText className="size-6" />}
          title={filtered ? "No entries match these filters" : "Nothing recorded yet"}
          action={
            filtered ? (
              <Button icon={<FilterX className="size-4" />} onClick={() => setParams(auditFilterParams(EMPTY_FILTERS))}>
                Clear filters
              </Button>
            ) : undefined
          }
        >
          {filtered ? "Try a wider date range or another category." : "Sign-ins, admin changes and agent actions show up here as they happen."}
        </EmptyState>
      ) : (
        <Card className={cx("p-5 min-w-0 transition-opacity", log.isPlaceholderData && "opacity-60")}>
          <AuditTable entries={entries} onOpen={setOpen} />
          <AuditCards entries={entries} onOpen={setOpen} />
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-ink-3">
              {entries.length.toLocaleString()} {entries.length === 1 ? "entry" : "entries"}
              {log.hasNextPage ? " shown" : ""}
            </span>
            {log.hasNextPage && (
              <Button size="sm" loading={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
                Load more
              </Button>
            )}
          </div>
          {log.error && (
            <div className="mt-3">
              <Notice tone="critical" title="Could not load more entries">
                {errorMessage(log.error)}
              </Notice>
            </div>
          )}
        </Card>
      )}

      <RetentionCard />

      <EntryDetail entry={open} onClose={() => setOpen(null)} />
    </div>
  );
}

// --- filters -----------------------------------------------------------------------

function FilterBar({ filters, onChange, onClear }: { filters: AuditFilters; onChange: (p: Partial<AuditFilters>) => void; onClear: () => void }) {
  const users = useQuery({ queryKey: ["users"], queryFn: () => api<PublicUser[]>("/users") });
  const actorOptions = useMemo(() => {
    const opts = [
      { value: "", label: "Everyone" },
      { value: SYSTEM_ACTOR, label: "System/agents" },
      ...[...(users.data ?? [])].sort((a, b) => a.username.localeCompare(b.username)).map((u) => ({ value: u.id, label: u.username })),
    ];
    // A link may name someone who has since been deleted: keep the filter visible rather than silently showing "Everyone".
    if (filters.actor && !opts.some((o) => o.value === filters.actor)) opts.push({ value: filters.actor, label: users.isLoading ? "Loading…" : "Unknown user" });
    return opts;
  }, [users.data, users.isLoading, filters.actor]);

  // The target search waits for a pause in typing, so each keystroke isn't a request.
  const [target, setTarget] = useState(filters.target);
  useEffect(() => setTarget(filters.target), [filters.target]);
  useEffect(() => {
    if (target === filters.target) return;
    const t = window.setTimeout(() => onChange({ target }), 350);
    return () => window.clearTimeout(t);
    // onChange is rebuilt every render; only the typed text should restart the timer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  return (
    <Card className="p-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)_auto_auto]">
        <Field label="Category">
          <Select<AuditCategory>
            className="w-full"
            label="Category"
            value={filters.cat}
            onChange={(cat) => onChange({ cat })}
            options={AUDIT_CATEGORIES.map((c) => ({ value: c.id, label: c.label }))}
          />
        </Field>
        <Field label="Actor">
          <Select className="w-full" label="Actor" value={filters.actor} onChange={(actor) => onChange({ actor })} options={actorOptions} />
        </Field>
        <Field label="Target">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <input
              type="search"
              className={cx(inputClass, "pl-8")}
              placeholder="Environment, user, repo…"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onChange({ target });
              }}
            />
          </div>
        </Field>
        <Field label="From">
          <input type="date" className={cx(inputClass, "lg:w-40")} value={filters.from} max={filters.to || undefined} onChange={(e) => onChange({ from: e.target.value })} />
        </Field>
        <Field label="To">
          <input type="date" className={cx(inputClass, "lg:w-40")} value={filters.to} min={filters.from || undefined} onChange={(e) => onChange({ to: e.target.value })} />
        </Field>
      </div>
      {hasAuditFilters(filters) && (
        <div className="mt-3 flex justify-end">
          <Button size="sm" variant="ghost" icon={<FilterX className="size-4" />} onClick={onClear}>
            Clear filters
          </Button>
        </div>
      )}
    </Card>
  );
}

// --- entries -----------------------------------------------------------------------

/** The action as a monospace chip. Agent actions (`hub.*`) get the accent and a bot icon so they stand apart from people's. */
function ActionChip({ entry }: { entry: AuditEntry }) {
  const agent = entry.action.startsWith("hub.");
  const env = agent ? auditEnv(entry) : null;
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      <code
        className={cx(
          "inline-flex min-w-0 items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-xs break-all",
          agent ? "border-accent/30 bg-accent-wash text-accent" : "border-line bg-surface-2 text-ink-2",
        )}
      >
        {agent && <Bot className="size-3.5 shrink-0" aria-label="Agent action" />}
        {entry.action}
      </code>
      {env && <span className="truncate text-xs text-ink-3" title={`Environment ${env}`}>{env}</span>}
    </span>
  );
}

function Actor({ entry }: { entry: AuditEntry }) {
  return entry.actor ? <span className="text-ink">{entry.actor.username}</span> : <span className="text-ink-3">System</span>;
}

function Outcome({ entry }: { entry: AuditEntry }) {
  const o = auditOutcome(entry);
  if (!o) return null;
  return <StatusBadge tone={o.ok ? "good" : "critical"} label={o.label} />;
}

function AuditTable({ entries, onOpen }: { entries: AuditEntry[]; onOpen: (e: AuditEntry) => void }) {
  const anyOutcome = entries.some((e) => auditOutcome(e));
  return (
    <div className="hidden md:block overflow-x-auto -mx-5">
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-left text-ink-3 border-b border-line">
            <th className="font-medium py-2 pl-5 pr-3 w-28">Time</th>
            <th className="font-medium py-2 px-3">Actor</th>
            <th className="font-medium py-2 px-3">Action</th>
            <th className="font-medium py-2 px-3">Target</th>
            {anyOutcome && <th className="font-medium py-2 pl-3 pr-5">Outcome</th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id} onClick={() => onOpen(e)} className="border-b border-line last:border-0 cursor-pointer hover:bg-surface-2 align-top">
              <td className="py-2.5 pl-5 pr-3 text-ink-2 whitespace-nowrap">
                <RelativeTime value={e.at} />
              </td>
              <td className="py-2.5 px-3 whitespace-nowrap max-w-40 truncate">
                <Actor entry={e} />
              </td>
              <td className="py-2.5 px-3">
                {/* The button makes the row reachable from the keyboard; the row click covers the mouse. */}
                <button
                  type="button"
                  className="max-w-full rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                  aria-label={`Details of ${e.action}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onOpen(e);
                  }}
                >
                  <ActionChip entry={e} />
                </button>
              </td>
              <td className="py-2.5 px-3 text-ink-2 max-w-72 truncate" title={e.target ?? undefined}>
                {e.target ?? <span className="text-ink-3">–</span>}
              </td>
              {anyOutcome && (
                <td className="py-2.5 pl-3 pr-5">
                  <Outcome entry={e} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Narrow screens: one card per entry instead of a table that would scroll sideways. */
function AuditCards({ entries, onOpen }: { entries: AuditEntry[]; onOpen: (e: AuditEntry) => void }) {
  return (
    <ul className="md:hidden -mx-2 divide-y divide-line">
      {entries.map((e) => (
        <li key={e.id}>
          <button type="button" onClick={() => onOpen(e)} className="w-full rounded-lg px-2 py-3 text-left hover:bg-surface-2">
            <div className="flex items-start justify-between gap-2">
              <ActionChip entry={e} />
              <Outcome entry={e} />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-3">
              <Actor entry={e} />
              <span aria-hidden>·</span>
              <RelativeTime value={e.at} />
            </div>
            {e.target && <div className="mt-1 text-[13px] text-ink-2 break-all">{e.target}</div>}
          </button>
        </li>
      ))}
    </ul>
  );
}

function EntryDetail({ entry, onClose }: { entry: AuditEntry | null; onClose: () => void }) {
  if (!entry) return null;
  const json = JSON.stringify(entry.detail ?? null, null, 2);
  const env = auditEnv(entry);
  const rows: [string, ReactNode][] = [
    ["Time", <span key="t">{new Date(entry.at).toLocaleString()} · <RelativeTime value={entry.at} /></span>],
    ["Actor", entry.actor ? `${entry.actor.username} (${entry.actor.id})` : "System"],
    ["Action", <ActionChip key="a" entry={entry} />],
    ["Target", entry.target ?? "–"],
  ];
  if (env) rows.push(["Environment", env]);
  const outcome = auditOutcome(entry);
  if (outcome) rows.push(["Outcome", <Outcome key="o" entry={entry} />]);
  rows.push(["Entry", `#${entry.id}`]);
  return (
    <Modal open onClose={onClose} title="Audit entry" subtitle={entry.action} width="max-w-2xl">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-ink-3">{k}</dt>
            <dd className="min-w-0 break-words text-ink">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-5 flex items-center justify-between gap-3">
        <h4 className="text-[13px] font-medium">Detail</h4>
        <CopyButton text={json} label="Copy JSON" />
      </div>
      <pre className="mt-2 max-h-[50vh] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed text-ink-2">
        {json}
      </pre>
    </Modal>
  );
}

// --- retention ---------------------------------------------------------------------

function RetentionCard() {
  const toast = useToast();
  const settings = useAuditSettings();
  const save = useSaveAuditSettings();
  const [draft, setDraft] = useState<string | null>(null);
  const saved = settings.data?.retentionDays;
  const value = draft ?? (saved !== undefined ? String(saved) : "");
  const n = Number(value);
  const valid = value.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= MAX_RETENTION_DAYS;
  const dirty = saved !== undefined && valid && n !== saved;

  const submit = () => {
    if (!dirty) return;
    save.mutate(
      { retentionDays: n },
      {
        onSuccess: (r) => {
          setDraft(null);
          toast.success("Retention saved", r.retentionDays === 0 ? "Entries are kept forever." : `Entries older than ${r.retentionDays} days are deleted.`);
        },
        onError: (e) => toast.error("Could not save retention", errorMessage(e)),
      },
    );
  };

  return (
    <Card className="p-5">
      <SectionTitle title="Retention" subtitle="How long entries are kept. Older entries are deleted once an hour." />
      {settings.isLoading ? (
        <Skeleton className="h-9 w-64" />
      ) : settings.error ? (
        <Notice tone="critical" title="Could not load the retention setting">
          {errorMessage(settings.error)}
        </Notice>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-48">
              <Field label="Keep entries for (days)">
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={MAX_RETENTION_DAYS}
                  step={1}
                  className={cx(inputClass, !valid && "border-critical")}
                  aria-invalid={!valid || undefined}
                  aria-describedby="audit-retention-hint"
                  value={value}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </Field>
            </div>
            <Button type="submit" variant="primary" disabled={!dirty} loading={save.isPending}>
              Save
            </Button>
            {draft !== null && draft !== String(saved) && (
              <Button type="button" variant="ghost" onClick={() => setDraft(null)}>
                Reset
              </Button>
            )}
          </div>
          <p id="audit-retention-hint" className={cx("mt-2 text-xs", valid ? "text-ink-3" : "text-critical-ink")}>
            {valid ? `0 keeps entries forever. At most ${MAX_RETENTION_DAYS.toLocaleString()} days (about ten years).` : `Enter a whole number from 0 to ${MAX_RETENTION_DAYS.toLocaleString()}.`}
          </p>
        </form>
      )}
    </Card>
  );
}
