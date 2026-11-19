import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bot, ExternalLink, Link2, MoreHorizontal, Pencil, Trash2, X, Zap } from "lucide-react";
import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { BOARD_LIMITS, PRIORITIES, type Activity, type BoardDetail, type BoardItem, type BoardItemDetail, type BoardLink, type CustomValue, type ItemPatch } from "../../../../server/shared/boards";
import { PRIORITY_LABELS, applyItem, itemKey, patchItem } from "../../lib/boards";
import { api } from "../../lib/api";
import { ago, dateTime } from "../../lib/format";
import { useUnsavedChangesGuard } from "../../lib/hooks";
import { useMe } from "../../lib/session";
import { errorMessage, useConfirm, useToast } from "../feedback";
import { Button, CopyButton, Menu, Notice, Skeleton, Spinner, cx, inputClass } from "../ui";
import { Avatar, LabelChip, PriorityIcon, StatusDot, linkIcon, linkLabel } from "./bits";

const MarkdownEditor = lazy(() => import("../MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })));

export interface PlanSectionProps {
  board: BoardDetail;
  item: BoardItemDetail;
}

/** The card panel: fields, description, plan, links and activity. */
export function ItemPanel({ board, itemId, onClose, planSection }: { board: BoardDetail; itemId: string; onClose: () => void; planSection?: (p: PlanSectionProps) => ReactNode }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const me = useMe();
  const detail = useQuery({ queryKey: itemKey(itemId), queryFn: () => api<BoardItemDetail>(`/boards/items/${itemId}`) });
  const item = detail.data;
  const panelRef = useRef<HTMLDivElement>(null);
  const [editingBody, setEditingBody] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || editingBody) return;
      // Leave Escape to open menus, dialogs and inputs inside the panel.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const t = e.target as HTMLElement;
      if (t.closest('[role="menu"]') || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, editingBody]);
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, [itemId]);

  const edit = async (patch: ItemPatch, needsVersion = false) => {
    if (!item) return;
    try {
      await patchItem(qc, board.key, item, needsVersion ? { ...patch, version: item.version } : patch);
      void qc.invalidateQueries({ queryKey: itemKey(item.id) });
    } catch (e) {
      toast.error(`Could not update ${item.ref}`, errorMessage(e));
      void qc.invalidateQueries({ queryKey: itemKey(item.id) });
    }
  };

  const remove = useMutation({
    mutationFn: () => api(`/boards/items/${itemId}`, { method: "DELETE" }),
    onSuccess: () => {
      applyItem(qc, board.key, { id: itemId, deleted: true });
      toast.success(`${item?.ref ?? "Card"} deleted`);
      onClose();
    },
    onError: (e) => toast.error("Could not delete the card", errorMessage(e)),
  });

  const link = `${window.location.origin}${window.location.pathname}#/boards?b=${board.key}&item=${itemId}`;

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/25 sm:bg-black/10" onClick={onClose} aria-hidden />
      <aside
        ref={panelRef}
        tabIndex={-1}
        aria-label={item ? `${item.ref}: ${item.title}` : "Card"}
        className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-line bg-surface shadow-2xl outline-none sm:w-[min(680px,92vw)]"
      >
        <header className="flex items-center gap-2 border-b border-line px-4 py-2.5">
          <span className="font-mono text-xs text-ink-3">{item?.ref ?? "…"}</span>
          <span className="flex-1" />
          <CopyButton text={link} label="Copy link" />
          {item && (
            <Menu
              label="More actions"
              icon={<MoreHorizontal className="size-4" />}
              items={[
                {
                  label: "Delete card",
                  icon: <Trash2 className="size-4" />,
                  danger: true,
                  disabled: me.role !== "admin" && item.createdBy !== me.id,
                  hint: me.role !== "admin" && item.createdBy !== me.id ? "Only its creator or an admin" : undefined,
                  onClick: async () => {
                    if (await confirm({ title: `Delete ${item.ref}?`, body: "Its description, plan, links and activity are deleted too. Threads and PRs are left alone.", confirmLabel: "Delete", danger: true }))
                      remove.mutate();
                  },
                },
              ]}
            />
          )}
          <button onClick={onClose} className="rounded-md p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label="Close card">
            <X className="size-4" />
          </button>
        </header>
        <div className="flex-1 overflow-y-auto">
          {!item ? (
            detail.error ? (
              <div className="p-5">
                <Notice tone="critical" title="Could not load the card">
                  {errorMessage(detail.error)}
                </Notice>
              </div>
            ) : (
              <div className="space-y-3 p-5">
                <Skeleton className="h-7 w-3/4" />
                <Skeleton className="h-24" />
                <Skeleton className="h-40" />
              </div>
            )
          ) : (
            <div className="space-y-6 p-5">
              <TitleField item={item} onSave={(title) => void edit({ title }, true)} />
              {item.warnings.map((w) => (
                <Notice key={w} tone="warning" title={w}>
                  One card should end in one pull request. Close or unlink the extra one.
                </Notice>
              ))}
              <Properties board={board} item={item} onEdit={edit} />
              <Section title="Description" action={!editingBody && <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" />} onClick={() => setEditingBody(true)}>Edit</Button>}>
                {editingBody ? (
                  <BodyEditor item={item} onCancel={() => setEditingBody(false)} onSave={async (body) => {
                    await edit({ body }, true);
                    setEditingBody(false);
                  }} />
                ) : item.body.trim() ? (
                  <Markdown text={item.body} />
                ) : (
                  <button type="button" onClick={() => setEditingBody(true)} className="w-full rounded-lg border border-dashed border-line px-3 py-4 text-left text-sm text-ink-3 hover:border-line-strong hover:text-ink">
                    Add a description: what should happen, and how you'll know it's done.
                  </button>
                )}
              </Section>
              {planSection ? planSection({ board, item }) : item.planMd ? (
                <Section title={`Plan v${item.plan.version}`}>
                  <Markdown text={item.planMd} />
                </Section>
              ) : null}
              <Links board={board} item={item} />
              <ActivityList board={board} item={item} />
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

export function Section({ title, action, children }: { title: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex min-h-8 items-center gap-2">
        <h3 className="text-[13px] font-semibold text-ink">{title}</h3>
        <span className="flex-1" />
        {action}
      </div>
      {children}
    </section>
  );
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md-preview">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}

function TitleField({ item, onSave }: { item: BoardItem; onSave: (t: string) => void }) {
  const [draft, setDraft] = useState(item.title);
  useEffect(() => setDraft(item.title), [item.title]);
  const commit = () => {
    const t = draft.trim();
    if (!t) return setDraft(item.title);
    if (t !== item.title) onSave(t);
  };
  return (
    <textarea
      aria-label="Title"
      value={draft}
      rows={1}
      maxLength={BOARD_LIMITS.title}
      onChange={(e) => setDraft(e.target.value.replace(/\n/g, " "))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          (e.target as HTMLTextAreaElement).blur();
        }
        if (e.key === "Escape") {
          setDraft(item.title);
          (e.target as HTMLTextAreaElement).blur();
        }
      }}
      className="field-sizing-content w-full resize-none rounded-lg border border-transparent bg-transparent px-1.5 py-1 text-lg font-semibold leading-snug text-ink outline-none hover:border-line focus:border-accent"
    />
  );
}

const propRow = "grid grid-cols-[110px_1fr] items-center gap-2 min-h-8";
const propSelect = "h-8 w-full rounded-md border border-transparent bg-transparent px-1.5 text-[13px] text-ink outline-none hover:border-line focus:border-accent cursor-pointer";

function Properties({ board, item, onEdit }: { board: BoardDetail; item: BoardItemDetail; onEdit: (p: ItemPatch, needsVersion?: boolean) => Promise<void> }) {
  const statuses = [...board.statuses].sort((a, b) => a.position - b.position);
  const status = statuses.find((s) => s.id === item.statusId);
  const assignee = board.users.find((u) => u.id === item.assigneeId);
  return (
    <div className="space-y-0.5 rounded-xl border border-line p-2 text-[13px]">
      <div className={propRow}>
        <span className="px-1.5 text-ink-3">Status</span>
        <div className="flex items-center gap-1.5 pl-1.5">
          <StatusDot status={status} />
          <select aria-label="Status" value={item.statusId} onChange={(e) => void onEdit({ statusId: e.target.value })} className={propSelect}>
            {statuses.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className={propRow}>
        <span className="px-1.5 text-ink-3">Assignee</span>
        <div className="flex items-center gap-1.5 pl-1.5">
          <Avatar user={assignee} />
          <select aria-label="Assignee" value={item.assigneeId ?? ""} onChange={(e) => void onEdit({ assigneeId: e.target.value || null })} className={propSelect}>
            <option value="">Unassigned</option>
            {board.users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.displayName}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className={propRow}>
        <span className="px-1.5 text-ink-3">Priority</span>
        <div className="flex items-center gap-1.5 pl-1.5">
          <PriorityIcon priority={item.priority} />
          <select aria-label="Priority" value={item.priority} onChange={(e) => void onEdit({ priority: e.target.value as BoardItem["priority"] })} className={propSelect}>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABELS[p]}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className={propRow}>
        <span className="px-1.5 text-ink-3">Labels</span>
        <LabelsEditor labels={item.labels} known={[...new Set(board.items.flatMap((i) => i.labels))].sort()} onChange={(labels) => void onEdit({ labels })} />
      </div>
      <div className={propRow}>
        <span className="px-1.5 text-ink-3">Repository</span>
        <PropText
          label="Repository"
          value={item.repo ?? ""}
          placeholder="owner/name, or a Gitea URL"
          onSave={(v) => void onEdit({ repo: v || null }, true)}
        />
      </div>
      {board.fields.map((f) => {
        const v = item.custom[f.id] ?? null;
        const save = (next: CustomValue) => void onEdit({ custom: { [f.id]: next } }, true);
        return (
          <div key={f.id} className={propRow}>
            <span className="truncate px-1.5 text-ink-3" title={f.name}>
              {f.name}
            </span>
            {f.kind === "select" ? (
              <select aria-label={f.name} value={(v as string) ?? ""} onChange={(e) => save(e.target.value || null)} className={propSelect}>
                <option value="">—</option>
                {f.options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            ) : f.kind === "date" ? (
              <input type="date" aria-label={f.name} value={(v as string) ?? ""} onChange={(e) => save(e.target.value || null)} className={propSelect} />
            ) : (
              <PropText label={f.name} value={v === null ? "" : String(v)} numeric={f.kind === "number"} placeholder="—" onSave={(s) => save(s === "" ? null : f.kind === "number" ? Number(s) : s)} />
            )}
          </div>
        );
      })}
    </div>
  );
}

function PropText({ value, onSave, label, placeholder, numeric }: { value: string; onSave: (v: string) => void; label: string; placeholder?: string; numeric?: boolean }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <input
      aria-label={label}
      value={draft}
      placeholder={placeholder}
      inputMode={numeric ? "decimal" : undefined}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const v = draft.trim();
        if (v === value) return;
        if (numeric && v !== "" && !Number.isFinite(Number(v))) return setDraft(value);
        onSave(v);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          setDraft(value);
          (e.target as HTMLInputElement).blur();
        }
      }}
      className={cx(propSelect, "cursor-text placeholder:text-ink-3")}
    />
  );
}

function LabelsEditor({ labels, known, onChange }: { labels: string[]; known: string[]; onChange: (l: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const parts = draft.split(",").map((s) => s.trim()).filter(Boolean);
    setDraft("");
    if (parts.length) onChange([...new Set([...labels, ...parts])].slice(0, BOARD_LIMITS.labels));
  };
  const listId = "t3m-known-labels";
  return (
    <div className="flex flex-wrap items-center gap-1 px-1.5 py-1">
      {labels.map((l) => (
        <LabelChip key={l} label={l} onRemove={() => onChange(labels.filter((x) => x !== l))} />
      ))}
      <input
        aria-label="Add a label"
        list={listId}
        value={draft}
        placeholder={labels.length ? "" : "Add labels…"}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && !draft && labels.length) onChange(labels.slice(0, -1));
        }}
        onBlur={add}
        className="h-6 min-w-24 flex-1 bg-transparent text-[13px] outline-none placeholder:text-ink-3"
      />
      <datalist id={listId}>
        {known.filter((k) => !labels.includes(k)).map((k) => (
          <option key={k} value={k} />
        ))}
      </datalist>
    </div>
  );
}

function BodyEditor({ item, onSave, onCancel }: { item: BoardItemDetail; onSave: (body: string) => Promise<void>; onCancel: () => void }) {
  const [draft, setDraft] = useState(item.body);
  const [saving, setSaving] = useState(false);
  useUnsavedChangesGuard(draft !== item.body);
  return (
    <div className="space-y-2">
      <Suspense fallback={<Skeleton className="h-[320px]" />}>
        <MarkdownEditor label="Description" value={draft} onChange={setDraft} maxLength={BOARD_LIMITS.body} height={320} placeholder="What should happen, and how will you know it's done?" />
      </Suspense>
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          disabled={draft.length > BOARD_LIMITS.body}
          onClick={async () => {
            setSaving(true);
            try {
              await onSave(draft);
            } finally {
              setSaving(false);
            }
          }}
        >
          Save
        </Button>
      </div>
    </div>
  );
}

function Links({ board, item }: { board: BoardDetail; item: BoardItemDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [url, setUrl] = useState("");
  const add = useMutation({
    mutationFn: (u: string) => api<BoardItem>(`/boards/items/${item.id}/links`, { body: { url: u } }),
    onSuccess: (next) => {
      applyItem(qc, board.key, next);
      void qc.invalidateQueries({ queryKey: itemKey(item.id) });
      setUrl("");
    },
    onError: (e) => toast.error("Could not link it", errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (l: BoardLink) => api<BoardItem>(`/boards/items/${item.id}/links/${l.id}`, { method: "DELETE" }),
    onSuccess: (next) => {
      applyItem(qc, board.key, next);
      void qc.invalidateQueries({ queryKey: itemKey(item.id) });
    },
    onError: (e) => toast.error("Could not remove the link", errorMessage(e)),
  });
  return (
    <Section title="Links">
      {item.links.length > 0 && (
        <ul className="mb-2 divide-y divide-line rounded-xl border border-line">
          {item.links.map((l) => (
            <li key={l.id} className="flex items-center gap-2 px-3 py-2 text-[13px]">
              {linkIcon(l)}
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-ink">{l.title || l.url || "Thread"}</div>
                <div className="truncate text-xs text-ink-3">
                  {linkLabel(l)}
                  {l.primary && " · the card's thread"}
                  {l.env && ` · ${l.env}`}
                </div>
              </div>
              {l.url && (
                <a href={l.url} target="_blank" rel="noreferrer" className="rounded-md p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label={`Open ${linkLabel(l)}`}>
                  <ExternalLink className="size-3.5" />
                </a>
              )}
              <button
                type="button"
                onClick={() => remove.mutate(l)}
                disabled={remove.isPending}
                className="rounded-md p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink"
                aria-label={`Unlink ${linkLabel(l)}`}
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim()) add.mutate(url.trim());
        }}
      >
        <div className="relative flex-1">
          <Link2 className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-3" />
          <input aria-label="Link a Gitea issue or pull request" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Paste a Gitea issue or PR address" className={cx(inputClass, "pl-8")} />
        </div>
        <Button type="submit" loading={add.isPending} disabled={!url.trim()}>
          Link
        </Button>
      </form>
    </Section>
  );
}

function actorLabel(a: Activity["actor"]): ReactNode {
  if (a.kind === "system")
    return (
      <span className="inline-flex items-center gap-1 font-medium text-ink">
        <Zap className="size-3" /> Automation
      </span>
    );
  if (a.kind === "agent")
    return (
      <span className="inline-flex items-center gap-1 font-medium text-ink" title={a.env ? `Agent in ${a.env}` : undefined}>
        <Bot className="size-3" /> {a.name}'s agent{a.env ? ` (${a.env})` : ""}
      </span>
    );
  return <span className="font-medium text-ink">{a.name}</span>;
}

function fmt(v: unknown): string {
  if (v === null || v === undefined || v === "") return "nothing";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "nothing";
  return String(v);
}

function describe(a: Activity): ReactNode {
  const d = a.data as Record<string, unknown>;
  switch (a.kind) {
    case "created":
      return "created this card";
    case "field_change":
      if (d.field === "description") return "edited the description";
      return (
        <>
          changed {String(d.field)} from <b className="font-medium text-ink">{fmt(d.from)}</b> to <b className="font-medium text-ink">{fmt(d.to)}</b>
        </>
      );
    case "status_change":
      return (
        <>
          moved this from <b className="font-medium text-ink">{fmt(d.from)}</b> to <b className="font-medium text-ink">{fmt(d.to)}</b>
          {d.reason ? <span className="text-ink-3"> · {String(d.reason)}</span> : null}
        </>
      );
    case "link":
      return (
        <>
          {d.action === "removed" ? "unlinked" : "linked"} {d.kind === "pull_request" ? "a PR" : d.kind === "issue" ? "an issue" : "a thread"}
          {d.title ? <>: <span className="text-ink">{String(d.title)}</span></> : d.url ? <>: <span className="break-all">{String(d.url)}</span></> : null}
          {d.lookupError ? (
            <span className="ml-1 inline-flex items-center gap-1 text-ink-3" title={String(d.lookupError)}>
              <AlertTriangle className="size-3" style={{ color: "var(--warning)" }} /> couldn't read it from Gitea
            </span>
          ) : null}
        </>
      );
    case "plan":
      return <>wrote plan v{String(d.version)}</>;
    case "plan_feedback":
      return "asked for changes to the plan";
    case "implement":
      return <>started implementing plan v{String(d.version ?? "?")}</>;
    case "run":
      return <>started {d.mode === "plan" ? "planning" : "a thread"}{d.env ? ` in ${String(d.env)}` : ""}{d.project ? ` · ${String(d.project)}` : ""}</>;
    case "comment":
      return "commented";
    default:
      return a.kind;
  }
}

function ActivityList({ board, item }: { board: BoardDetail; item: BoardItemDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState("");
  const send = useMutation({
    mutationFn: (body: string) => api<BoardItem>(`/boards/items/${item.id}/comments`, { body: { body } }),
    onSuccess: (next) => {
      applyItem(qc, board.key, next);
      void qc.invalidateQueries({ queryKey: itemKey(item.id) });
      setText("");
    },
    onError: (e) => toast.error("Could not post the comment", errorMessage(e)),
  });
  useUnsavedChangesGuard(text.trim().length > 0, "Your comment isn't posted yet. Leave anyway?");
  return (
    <Section title="Activity">
      <ol className="space-y-3">
        {item.activity.map((a) => {
          const user = a.actor.userId ? board.users.find((u) => u.id === a.actor.userId) : undefined;
          const withBody = a.kind === "comment" || a.kind === "plan_feedback";
          return (
            <li key={a.id} className="flex gap-2.5 text-[13px]">
              <div className="mt-0.5">{user ? <Avatar user={user} /> : <span className="grid size-5 place-items-center rounded-full bg-surface-2 text-ink-3">{a.actor.kind === "system" ? <Zap className="size-3" /> : <Bot className="size-3" />}</span>}</div>
              <div className="min-w-0 flex-1">
                <div className="text-ink-2">
                  {actorLabel(a.actor)} {describe(a)} <span className="text-ink-3" title={dateTime(Date.parse(a.at))}>· {ago(a.at)}</span>
                </div>
                {withBody && typeof a.data.body === "string" && (
                  <div className="mt-1.5 rounded-xl border border-line bg-surface-2/50 px-3 py-2">
                    <Markdown text={a.data.body} />
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <form
        className="mt-4 space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) send.mutate(text.trim());
        }}
      >
        <textarea
          aria-label="Comment"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) send.mutate(text.trim());
          }}
          maxLength={BOARD_LIMITS.comment}
          rows={3}
          placeholder="Leave a comment (Markdown, Ctrl+Enter to post)"
          className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-accent focus:ring-2 focus:ring-accent/20"
        />
        <div className="flex justify-end">
          <Button type="submit" size="sm" variant="primary" loading={send.isPending} disabled={!text.trim()}>
            Comment
          </Button>
        </div>
      </form>
      {send.isPending && <Spinner className="sr-only" />}
    </Section>
  );
}
