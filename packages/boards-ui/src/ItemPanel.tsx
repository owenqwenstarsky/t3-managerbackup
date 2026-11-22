import { TextCell } from "./BoardTable";
import { useBoardsClient, useBoardsKit } from "./context";
import { isBoardsError } from "./client";
import { MarkdownEditor } from "./ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bot, ExternalLink, Eye, Link2, MoreHorizontal, Pencil, Play, Wand, Square, Trash2, X, Zap } from "lucide-react";
import { Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ACTIVE_REVIEW_STATES, BOARD_LIMITS, PRIORITIES, type Activity, type BoardDetail, type BoardItem, type BoardItemDetail, type BoardLink, type CustomValue, type ItemPatch, type ReviewInfo } from "@t3m/boards-core";
import { PRIORITY_LABELS, applyItem, conflictItem, itemKey, usePatchItem } from "./data";
import { editVersion, type EditStart, activityValue } from "@t3m/boards-core";
import { useApi } from "./context";
import { useFormat } from "./format";
import { confirmDiscard, useUnsavedChangesGuard } from "./hooks";
import { useMe } from "./context";
import { errorMessage, useConfirm, useToast } from "./feedback";
import { Sheet, Button, CopyButton, Menu, Notice, Skeleton, Spinner, StatusBadge, cx, inputClass, type Tone } from "./ui";
import { Avatar, DateInput, LabelChip, Markdown, PriorityIcon, Section, StatusDot, linkIcon, linkLabel } from "./bits";
import { DepsSection, TranscriptButton, VerdictLine } from "./CardExtras";
import { PlanSection } from "./PlanSection";
import { RefineDialog } from "./RefineDialog";

export { Markdown, Section } from "./bits";

/** The card panel: fields, description, plan, links and activity. */
export function ItemPanel({ board, itemId, onClose }: { board: BoardDetail; itemId: string; onClose: () => void }) {
  const { canWrite, canAdmin, refine } = useBoardsClient().capabilities;
  const kit = useBoardsKit();
  const patchItem = usePatchItem();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const me = useMe();
  const detail = useQuery({ queryKey: itemKey(itemId), staleTime: 0, queryFn: () => api<BoardItemDetail>(`/boards/items/${itemId}`) });
  const item = isBoardsError(detail.error) && detail.error.status === 404 ? undefined : detail.data;
  const panelRef = useRef<HTMLDivElement>(null);
  const [editingBody, setEditingBody] = useState(false);
  // The description and version Refine started from: kept while the dialog is open, so someone
  // else's edit meanwhile neither restarts it nor gets overwritten (saving answers 409).
  const [refining, setRefining] = useState<{ body: string; version: number } | null>(null);
  // Whatever had focus when the card opened (its card on the board, a table row): focus returns there.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);

  /** Closes the panel, asking first if a description, comment or plan change isn't saved. */
  const close = async () => {
    if (await confirmDiscard(confirm)) onClose();
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (kit.panelHandlesEscape) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || editingBody) return;
      // Leave Escape to open menus, dialogs and inputs inside the panel.
      if ([...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].some((d) => d !== panelRef.current)) return;
      const t = e.target as HTMLElement;
      if (t.closest('[role="menu"]') || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return;
      void closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingBody, kit.panelHandlesEscape]);
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      const back = opener && opener !== document.body && document.contains(opener) ? opener : document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(itemId)}"]`);
      back?.focus({ preventScroll: true });
    };
  }, [itemId, opener]);

  /**
   * Saves a change; true when it was saved. Content edits (title, description, repository,
   * fields) pass `content`: true for the card's current contentVersion, or the version the
   * edit started from, so a concurrent edit by someone else answers 409 instead of being overwritten.
   */
  const edit = async (patch: ItemPatch, content: boolean | number = false): Promise<boolean> => {
    if (!item) return false;
    try {
      const contentVersion = typeof content === "number" ? content : item.contentVersion;
      await patchItem(qc, board.key, item, content !== false ? { ...patch, contentVersion } : patch);
      void qc.invalidateQueries({ queryKey: itemKey(item.id) });
      return true;
    } catch (e) {
      toast.error(conflictItem(e) ? `Someone else changed ${item.ref}` : `Could not update ${item.ref}`, errorMessage(e));
      // The 409 already put the current card on the board; the panel also needs its description and activity.
      void qc.invalidateQueries({ queryKey: itemKey(item.id) });
      return false;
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

  const link = new URL(kit.cardHref(board.key, itemId), window.location.href).href;

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/25 sm:bg-black/10" onClick={() => void close()} aria-hidden />
      <Sheet
        onRequestClose={() => void close()}
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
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
                  disabled: !canWrite || (!canAdmin && item.createdBy !== me.id),
                  hint: me.role !== "admin" && item.createdBy !== me.id ? "Only its creator or an admin" : undefined,
                  onClick: async () => {
                    if (await confirm({ title: `Delete ${item.ref}?`, body: "Its description, plan, links and activity are deleted too. Threads and PRs are left alone.", confirmLabel: "Delete", danger: true }))
                      remove.mutate();
                  },
                },
              ]}
            />
          )}
          <button onClick={() => void close()} className="rounded-md p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label="Close card">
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
              <fieldset disabled={!canWrite}><TitleField item={item} onSave={(title, version) => edit({ title }, version ?? true)} /></fieldset>
              {item.warnings.map((w) => (
                <Notice key={w} tone="warning" title={w}>
                  One card should end in one pull request. Close or unlink the extra one.
                </Notice>
              ))}
              <fieldset disabled={!canWrite}><Properties board={board} item={item} onEdit={edit} /></fieldset>
              <Section
                title="Description"
                action={
                  canWrite && !editingBody && (
                    <div className="flex items-center gap-1">
                      {refine && board.refine && item.body.trim() && (
                        <Button size="sm" variant="ghost" icon={<Wand className="size-3.5" />} onClick={() => setRefining({ body: item.body, version: item.contentVersion })} title="Tidy the wording and structure with the small model; you check it before it's used">
                          Refine
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" />} onClick={() => setEditingBody(true)}>
                        Edit
                      </Button>
                    </div>
                  )
                }
              >
                {refining && !editingBody && (
                  <RefineDialog
                    itemId={item.id}
                    text={refining.body}
                    onReplace={(body) => edit({ body }, refining.version)}
                    onClose={() => setRefining(null)}
                  />
                )}
                {editingBody ? (
                  <BodyEditor
                    item={item}
                    canRefine={refine && !!board.refine}
                    fresh={!detail.isFetching}
                    onCancel={() => setEditingBody(false)}
                    onSave={async (body, contentVersion) => {
                      const ok = await edit({ body }, contentVersion);
                      if (ok) setEditingBody(false);
                      return ok;
                    }}
                  />
                ) : item.body.trim() ? (
                  <Markdown text={item.body} />
                ) : (
                  <button type="button" onClick={() => setEditingBody(true)} className="w-full rounded-lg border border-dashed border-line px-3 py-4 text-left text-sm text-ink-3 hover:border-line-strong hover:text-ink">
                    Add a description: what should happen, and how you'll know it's done.
                  </button>
                )}
              </Section>
              <PlanSection board={board} item={item} />
              <DepsSection board={board} item={item} />
              <ReviewSection board={board} item={item} />
              <CardLinks board={board} item={item} />
              <ActivityList board={board} item={item} />
            </div>
          )}
        </div>
      </Sheet>
    </>
  );
}

function TitleField({ item, onSave }: { item: BoardItem; onSave: (title: string, version: number | undefined) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [start, setStart] = useState<EditStart | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight + 2}px`; }
  }, [draft, item.title]);
  const commit = async () => {
    const title = draft?.trim();
    setStart(null);
    if (title && title !== item.title) await onSave(title, editVersion(start, { value: item.title, version: item.contentVersion }));
    setDraft(null);
  };
  return <textarea ref={ref} aria-label="Title" value={draft ?? item.title} rows={1} maxLength={BOARD_LIMITS.title}
    onChange={(e) => { if (draft === null) setStart({ value: item.title, version: item.contentVersion }); setDraft(e.target.value.replace(/\n/g, " ")); }}
    onBlur={() => void commit()}
    onKeyDown={(e) => {
      if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
      if (e.key === "Escape") { setDraft(null); setStart(null); const el = e.currentTarget; requestAnimationFrame(() => el.blur()); }
    }}
    className="field-sizing-content w-full resize-none rounded-lg border border-transparent bg-transparent px-1.5 py-1 text-lg font-semibold leading-snug text-ink outline-none hover:border-line focus:border-accent"
  />;
}

const propRow = "grid grid-cols-[110px_1fr] items-center gap-2 min-h-8";
const propSelect = "h-8 w-full rounded-md border border-transparent bg-transparent px-1.5 text-[13px] text-ink outline-none hover:border-line focus:border-accent cursor-pointer";

function Properties({ board, item, onEdit }: { board: BoardDetail; item: BoardItemDetail; onEdit: (p: ItemPatch, content?: boolean | number) => Promise<boolean> }) {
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
            {item.assigneeId && !assignee && <option value={item.assigneeId}>(disabled user)</option>}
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
          version={item.contentVersion}
          value={item.repo ?? ""}
          placeholder="owner/name, or a Gitea URL"
          onSave={(v, version) => onEdit({ repo: v || null }, version ?? true)}
        />
      </div>
      {board.fields.map((f) => {
        const v = item.custom[f.id] ?? null;
        const save = (next: CustomValue, version = item.contentVersion) => onEdit({ custom: { [f.id]: next } }, version);
        return (
          <div key={f.id} className={propRow}>
            <span className="truncate px-1.5 text-ink-3" title={f.name}>
              {f.name}
            </span>
            {f.kind === "select" ? (
              <select aria-label={f.name} value={(v as string) ?? ""} onChange={(e) => void save(e.target.value || null)} className={propSelect}>
                <option value="">—</option>
                {f.options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            ) : f.kind === "date" ? (
              <DateInput label={f.name} value={(v as string) ?? ""} version={item.contentVersion} onSave={(d, version) => void save(d, version)} className={propSelect} />
            ) : (
              <PropText label={f.name} version={item.contentVersion} value={v === null ? "" : String(v)} numeric={f.kind === "number"} placeholder="—" onSave={(s, version) => save(s === "" ? null : f.kind === "number" ? Number(s) : s, version)} />
            )}
          </div>
        );
      })}
    </div>
  );
}

function PropText(props: Omit<Parameters<typeof TextCell>[0], "className">) {
  return <TextCell {...props} className={cx(propSelect, "cursor-text placeholder:text-ink-3")} />;
}

function LabelsEditor({ labels, known, onChange }: { labels: string[]; known: string[]; onChange: (l: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const full = labels.length >= BOARD_LIMITS.labels;
  const add = () => {
    const parts = draft.split(",").map((s) => s.trim().slice(0, BOARD_LIMITS.label)).filter(Boolean);
    const next = [...new Set([...labels, ...parts])];
    if (next.length > BOARD_LIMITS.labels) return; // the hint says why; keep the text
    setDraft("");
    if (next.length > labels.length) onChange(next);
  };
  const listId = "t3m-known-labels";
  const over = [...new Set([...labels, ...draft.split(",").map((s) => s.trim()).filter(Boolean)])].length > BOARD_LIMITS.labels;
  return (
    <div className="flex flex-wrap items-center gap-1 px-1.5 py-1">
      {labels.map((l) => (
        <LabelChip key={l} label={l} onRemove={() => onChange(labels.filter((x) => x !== l))} />
      ))}
      <input
        aria-label="Add a label"
        list={listId}
        value={draft}
        maxLength={BOARD_LIMITS.label}
        placeholder={full ? "" : labels.length ? "" : "Add labels…"}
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
      {(full || over) && (
        <span className="w-full text-xs text-ink-3">A card can have up to {BOARD_LIMITS.labels} labels. Remove one to add another.</span>
      )}
      <datalist id={listId}>
        {known.filter((k) => !labels.includes(k)).map((k) => (
          <option key={k} value={k} />
        ))}
      </datalist>
    </div>
  );
}

function BodyEditor({
  item,
  canRefine,
  fresh,
  onSave,
  onCancel,
}: {
  item: BoardItemDetail;
  /** A small model is set up: offer Refine on the draft. */
  canRefine: boolean;
  /** The card detail isn't being re-read right now (its body matches its contentVersion). */
  fresh: boolean;
  onSave: (body: string, contentVersion: number) => Promise<boolean>;
  onCancel: () => void;
}) {
  // The description and content version this edit started from: saving sends that version,
  // so someone else's edit in the meantime answers 409 instead of being overwritten.
  const [base, setBase] = useState({ body: item.body, version: item.contentVersion });
  const [draft, setDraft] = useState(item.body);
  const [saving, setSaving] = useState(false);
  const [refining, setRefining] = useState(false);
  const theirs = item.body !== base.body;
  useEffect(() => {
    // Another content edit (a title, a field) moved the version but left the description alone: carry on from it.
    if (fresh && !theirs && item.contentVersion !== base.version) setBase({ body: base.body, version: item.contentVersion });
  }, [fresh, theirs, item.contentVersion, base]);
  useUnsavedChangesGuard(draft !== base.body, "Your description changes aren't saved. Discard them?");
  return (
    <div className="space-y-2">
      {theirs && (
        <Notice
          tone="warning"
          title="Someone else changed the description"
          action={
            <Button
              size="sm"
              onClick={() => {
                setBase({ body: item.body, version: item.contentVersion });
                setDraft(item.body);
              }}
            >
              Load their version
            </Button>
          }
        >
          Saving now would be refused. Copy what you need, then load their version and edit on top of it.
        </Notice>
      )}
      <Suspense fallback={<Skeleton className="h-[320px]" />}>
        <MarkdownEditor label="Description" value={draft} onChange={setDraft} maxLength={BOARD_LIMITS.body} height={320} placeholder="What should happen, and how will you know it's done?" />
      </Suspense>
      {refining && (
        <RefineDialog
          itemId={item.id}
          text={draft}
          replaceLabel="Use refined text"
          onReplace={(body) => {
            setDraft(body);
            return true;
          }}
          onClose={() => setRefining(false)}
        />
      )}
      <div className="flex justify-end gap-2">
        {canRefine && (
          <Button size="sm" variant="ghost" className="mr-auto" icon={<Wand className="size-3.5" />} disabled={!draft.trim() || saving} onClick={() => setRefining(true)}>
            Refine
          </Button>
        )}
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
              await onSave(draft, base.version);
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

export function CardLinks({ board, item }: { board: BoardDetail; item: BoardItemDetail }) {
  const { canWrite } = useBoardsClient().capabilities;
  const kit = useBoardsKit();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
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
                  {l.role === "reviewer" && " · audits the PR"}
                  {l.env && ` · ${l.env}`}
                  {l.kind === "thread" && l.watching && (
                    <span className="ml-1.5 inline-flex items-center gap-0.5" title="T3 Code wakes this thread when someone else changes the card">
                      <Eye className="size-3" /> watching
                    </span>
                  )}
                </div>
              </div>
              {l.kind === "thread" && l.threadId && <TranscriptButton item={item} link={l} />}
              {l.url && (l.kind !== "thread" || !kit.canOpenThread || kit.canOpenThread(l)) && (
                <a href={l.url} onClick={l.kind === "thread" ? (e) => { e.preventDefault(); kit.openThread(l); } : undefined} target="_blank" rel="noreferrer" className="rounded-md p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label={`Open ${linkLabel(l)}`}>
                  <ExternalLink className="size-3.5" />
                </a>
              )}
              <button
                type="button"
                onClick={async () => {
                  if (
                    l.primary &&
                    l.kind === "thread" &&
                    !(await confirm({
                      title: "Unlink the card's thread?",
                      body: "The card forgets its thread and its plan state, so you can plan or run it again in a new thread. The thread itself keeps running.",
                      confirmLabel: "Unlink",
                      danger: true,
                    }))
                  )
                    return;
                  if (
                    l.role === "reviewer" &&
                    !(await confirm({
                      title: "Unlink the review bot's thread?",
                      body: "The bot stops reviewing this PR and its thread is settled. Run review starts a new review.",
                      confirmLabel: "Unlink",
                      danger: true,
                    }))
                  )
                    return;
                  remove.mutate(l);
                }}
                disabled={!canWrite || remove.isPending}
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
          <input disabled={!canWrite} aria-label="Link a Gitea issue or pull request" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Paste a Gitea issue or PR address" className={cx(inputClass, "pl-8")} />
        </div>
        <Button type="submit" loading={add.isPending} disabled={!canWrite || !url.trim()}>
          Link
        </Button>
      </form>
    </Section>
  );
}

const REVIEW_STATE: Record<ReviewInfo["state"], { tone: Tone; label: string }> = {
  auditing: { tone: "info", label: "Auditing" },
  idle: { tone: "good", label: "Waiting for new commits" },
  ending: { tone: "info", label: "Finishing" },
  settled: { tone: "good", label: "Done: PR merged" },
  closed: { tone: "neutral", label: "PR closed" },
  stopped: { tone: "neutral", label: "Stopped" },
  failed: { tone: "critical", label: "Failed" },
};

/** The review bot on this card: what it's doing, and Run review / Stop. */
function ReviewSection({ board, item }: { board: BoardDetail; item: BoardItemDetail }) {
  const { canWrite } = useBoardsClient().capabilities;
  const api = useApi();
  const { ago } = useFormat();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const r = item.review;
  const hasOpenPr = item.links.some((l) => l.kind === "pull_request" && l.state === "open");
  const active = !!r && ACTIVE_REVIEW_STATES.includes(r.state);
  const act = useMutation({
    mutationFn: (what: "run" | "stop") => api<BoardItemDetail>(`/boards/items/${item.id}/review${what === "stop" ? "/stop" : ""}`, { method: "POST" }),
    onSuccess: (next, what) => {
      qc.setQueryData(itemKey(item.id), next);
      applyItem(qc, board.key, next);
      toast.success(what === "stop" ? "Review bot stopped" : active ? "Asked for a full re-audit" : "Review started");
    },
    onError: (e) => toast.error("Couldn't do that", errorMessage(e)),
  });
  // Nothing to show: no review yet, and the bot can't start one here.
  if (!r && !(board.reviewBot && hasOpenPr)) return null;
  const name = r?.bot ?? board.reviewBot?.name ?? "Review bot";
  const state = r ? REVIEW_STATE[r.state] : null;
  const prNum = r?.prUrl.match(/\/(\d+)$/)?.[1];
  return (
    <Section
      title={name}
      action={
        <div className="flex gap-1.5">
          {(hasOpenPr || active) && board.reviewBot && r?.state !== "ending" && (
            <Button size="sm" variant="ghost" icon={<Play className="size-3.5" />} loading={act.isPending && act.variables === "run"} disabled={!canWrite} onClick={() => act.mutate("run")}>
              {active ? "Re-audit" : "Run review"}
            </Button>
          )}
          {active && r?.state !== "ending" && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Square className="size-3.5" />}
              disabled={!canWrite} loading={act.isPending && act.variables === "stop"}
              onClick={async () => {
                if (await confirm({ title: `Stop ${name}?`, body: "Its running turn is interrupted and its thread settled. It won't review this PR again until someone presses Run review.", confirmLabel: "Stop" }))
                  act.mutate("stop");
              }}
            >
              Stop
            </Button>
          )}
        </div>
      }
    >
      {r && state ? (
        <div className="space-y-2 rounded-xl border border-line px-3 py-2.5 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={state.tone} label={state.label} />
            <span className="text-xs text-ink-3">
              {r.rounds} {r.rounds === 1 ? "audit" : "audits"}
              {r.auditedSha && <> · last at <code className="font-mono">{r.auditedSha.slice(0, 7)}</code></>}
              {` · ${r.env}`} · {ago(r.updatedAt)}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            <a href={r.prUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">
              PR{prNum ? ` #${prNum}` : ""}
            </a>
            {r.threadUrl && (
              <a href={r.threadUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                Open the review thread
              </a>
            )}
            {!r.canPush && <span className="text-ink-3">Fork PR: suggests fixes in comments</span>}
          </div>
          <VerdictLine review={r} />
          {r.lastError && <p className="text-xs text-critical-ink">{r.lastError}</p>}
        </div>
      ) : (
        <p className="text-[13px] text-ink-3">{name} reviews this card's PR once the card is in review. Run review starts it now.</p>
      )}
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
  if (a.kind === "agent" && a.role === "reviewer")
    return (
      <span className="inline-flex items-center gap-1 font-medium text-ink" title={a.env ? `Review bot in ${a.env}` : "Review bot"}>
        <Bot className="size-3" /> {a.name} <span className="font-normal text-ink-3">(review bot)</span>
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

function describe(a: Activity, board: BoardDetail): ReactNode {
  const d = a.data as Record<string, unknown>;
  const fmt = (v: unknown) => activityValue(board, a.kind === "field_change" ? String(d.field) : "", v);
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
      return <>started implementing plan v{String(d.version ?? "?")}{d.model ? ` on ${String(d.model)}` : ""}</>;
    case "run":
      return (
        <>
          started {d.mode === "plan" ? "planning" : "a thread"}
          {d.env ? ` in ${String(d.env)}` : ""}
          {d.project ? ` · ${String(d.project)}` : ""}
          {d.model ? ` · ${String(d.model)}` : ""}
        </>
      );
    case "comment":
      return "commented";
    default:
      return a.kind;
  }
}

export function ActivityList({ board, item }: { board: BoardDetail; item: BoardItemDetail }) {
  const { canWrite } = useBoardsClient().capabilities;
  const api = useApi();
  const { ago, dateTime } = useFormat();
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
          // Only people get their avatar; an agent acting in someone's environment gets a bot.
          const user = a.actor.kind === "user" && a.actor.userId ? board.users.find((u) => u.id === a.actor.userId) : undefined;
          const withBody = a.kind === "comment" || a.kind === "plan_feedback";
          return (
            <li key={a.id} className="flex gap-2.5 text-[13px]">
              <div className="mt-0.5">{user ? <Avatar user={user} /> : <span className="grid size-5 place-items-center rounded-full bg-surface-2 text-ink-3">{a.actor.kind === "system" ? <Zap className="size-3" /> : <Bot className="size-3" />}</span>}</div>
              <div className="min-w-0 flex-1">
                <div className="text-ink-2">
                  {actorLabel(a.actor)} {describe(a, board)} <span className="text-ink-3" title={dateTime(Date.parse(a.at))}>· {ago(a.at)}</span>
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
          if (text.trim() && !send.isPending) send.mutate(text.trim());
        }}
      >
        <textarea disabled={!canWrite}
          aria-label="Comment"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim() && !send.isPending) {
              e.preventDefault();
              send.mutate(text.trim());
            }
          }}
          maxLength={BOARD_LIMITS.comment}
          rows={3}
          placeholder="Leave a comment (Markdown, Ctrl+Enter to post)"
          className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-accent focus:ring-2 focus:ring-accent/20"
        />
        <div className="flex justify-end">
          <Button type="submit" size="sm" variant="primary" loading={send.isPending} disabled={!canWrite || !text.trim()}>
            Comment
          </Button>
        </div>
      </form>
      {send.isPending && <Spinner className="sr-only" />}
    </Section>
  );
}
