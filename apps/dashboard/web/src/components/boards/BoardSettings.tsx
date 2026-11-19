import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { AUTOMATION_LABELS, CATEGORY_LABELS, STATUS_CATEGORIES, type BoardAutomation, type BoardDetail, type FieldKind, type StatusCategory } from "../../../../server/shared/boards";
import { COLOR_NAMES, boardKey, colorVar } from "../../lib/boards";
import { api } from "../../lib/api";
import { errorMessage, useConfirm, useToast } from "../feedback";
import { Button, Field, IconButton, Modal, Segmented, Select, Toggle, cx, inputClass } from "../ui";

type Tab = "general" | "statuses" | "fields" | "automation";

/** Admin settings for one board: name, statuses, custom fields, automation, delete. */
export function BoardSettings({ board, onClose, onDeleted }: { board: BoardDetail; onClose: () => void; onDeleted: () => void }) {
  const [tab, setTab] = useState<Tab>("general");
  return (
    <Modal open onClose={onClose} title={`${board.title} settings`} subtitle={`Board ${board.key}. Changes apply to everyone right away.`} width="max-w-2xl">
      <div className="mb-4">
        <Segmented
          label="Settings section"
          value={tab}
          onChange={setTab}
          options={[
            { value: "general", label: "General" },
            { value: "statuses", label: "Statuses" },
            { value: "fields", label: "Fields" },
            { value: "automation", label: "Automation" },
          ]}
        />
      </div>
      {tab === "general" && <General board={board} onDeleted={onDeleted} />}
      {tab === "statuses" && <Statuses board={board} />}
      {tab === "fields" && <Fields board={board} />}
      {tab === "automation" && <Automation board={board} />}
    </Modal>
  );
}

function useSave(board: BoardDetail) {
  const qc = useQueryClient();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  /** Saves and returns the board as the server now has it (null on failure). */
  const save = async (path: string, method: "PATCH" | "PUT", body: unknown, done = "Saved"): Promise<BoardDetail | null> => {
    setSaving(true);
    try {
      const next = await api<BoardDetail>(`/boards/${board.key}${path}`, { method, body });
      qc.setQueryData(boardKey(board.key), next);
      void qc.invalidateQueries({ queryKey: ["boards"] });
      toast.success(done);
      return next;
    } catch (e) {
      toast.error("Could not save", errorMessage(e));
      return null;
    } finally {
      setSaving(false);
    }
  };
  return { save, saving };
}

function General({ board, onDeleted }: { board: BoardDetail; onDeleted: () => void }) {
  const { save, saving } = useSave(board);
  const confirm = useConfirm();
  const toast = useToast();
  const qc = useQueryClient();
  const [title, setTitle] = useState(board.title);
  const [description, setDescription] = useState(board.description);
  const dirty = title !== board.title || description !== board.description;
  return (
    <div className="space-y-4">
      <Field label="Name">
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} className={inputClass} />
      </Field>
      <Field label="Description" hint="Shown on the boards list.">
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={2000}
          rows={3}
          className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
        />
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
        <Button
          variant="ghost"
          className="text-critical-ink"
          icon={<Trash2 className="size-4" />}
          onClick={async () => {
            const ok = await confirm({
              title: `Delete ${board.title}?`,
              body: `All ${board.items.length} cards, their plans, links and activity are deleted for everyone. Threads and PRs are left alone. This can't be undone.`,
              confirmLabel: "Delete board",
              danger: true,
            });
            if (!ok) return;
            try {
              await api(`/boards/${board.key}`, { method: "DELETE" });
              qc.removeQueries({ queryKey: boardKey(board.key) });
              void qc.invalidateQueries({ queryKey: ["boards"] });
              toast.success(`${board.title} deleted`);
              onDeleted();
            } catch (e) {
              toast.error("Could not delete the board", errorMessage(e));
            }
          }}
        >
          Delete board
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty || !title.trim()} onClick={() => void save("", "PATCH", { title: title.trim(), description })}>
          Save
        </Button>
      </div>
    </div>
  );
}

function ColorPicker({ value, onChange, label }: { value: string; onChange: (c: string) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1">
      {COLOR_NAMES.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          aria-label={c}
          title={c}
          onClick={() => onChange(c)}
          className={cx("size-5 rounded-full border-2 transition", value === c ? "border-ink" : "border-transparent")}
          style={{ background: colorVar(c) }}
        />
      ))}
    </div>
  );
}

interface StatusDraft {
  id?: string;
  name: string;
  color: string;
  category: StatusCategory;
}

const statusDrafts = (board: BoardDetail): StatusDraft[] =>
  [...board.statuses].sort((a, b) => a.position - b.position).map((s) => ({ id: s.id, name: s.name, color: s.color, category: s.category }));

function Statuses({ board }: { board: BoardDetail }) {
  const { save, saving } = useSave(board);
  const initial = statusDrafts(board);
  const [list, setList] = useState<StatusDraft[]>(initial);
  const dirty = JSON.stringify(list) !== JSON.stringify(initial);
  const counts = (id?: string) => (id ? board.items.filter((i) => i.statusId === id).length : 0);
  const set = (i: number, patch: Partial<StatusDraft>) => setList(list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const swap = (i: number, j: number) => {
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    setList(next);
  };
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-ink-3">
        Columns, left to right. Automation moves cards by <b className="font-medium text-ink-2">category</b>, so you can rename columns freely. Cards in a removed status move to
        the first status of the same category.
      </p>
      <ul className="space-y-2">
        {list.map((s, i) => (
          <li key={s.id ?? `new-${i}`} className="rounded-xl border border-line p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <input aria-label="Status name" value={s.name} maxLength={60} onChange={(e) => set(i, { name: e.target.value })} className={cx(inputClass, "w-44 flex-1")} />
              <Select<StatusCategory>
                label="Category"
                value={s.category}
                onChange={(category) => set(i, { category })}
                options={STATUS_CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABELS[c] }))}
              />
              <div className="flex">
                <IconButton label="Move up (earlier column)" icon={<ArrowUp className="size-4" />} disabled={i === 0} onClick={() => swap(i, i - 1)} />
                <IconButton label="Move down (later column)" icon={<ArrowDown className="size-4" />} disabled={i === list.length - 1} onClick={() => swap(i, i + 1)} />
                <IconButton label={`Remove ${s.name || "status"}`} icon={<Trash2 className="size-4" />} disabled={list.length === 1} onClick={() => setList(list.filter((_, j) => j !== i))} />
              </div>
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <ColorPicker label={`${s.name} colour`} value={s.color} onChange={(color) => set(i, { color })} />
              {s.id && <span className="text-xs text-ink-3">{counts(s.id)} {counts(s.id) === 1 ? "card" : "cards"}</span>}
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap justify-between gap-2">
        <Button icon={<Plus className="size-4" />} disabled={list.length >= 20} onClick={() => setList([...list, { name: "", color: "gray", category: "in_progress" }])}>
          Add status
        </Button>
        <Button
          variant="primary"
          loading={saving}
          disabled={!dirty || list.some((s) => !s.name.trim())}
          onClick={async () => {
            // Take the saved statuses (with the new ones' ids), or saving again would add them twice.
            const next = await save("/statuses", "PUT", { statuses: list.map((s) => ({ ...s, name: s.name.trim() })) }, "Statuses saved");
            if (next) setList(statusDrafts(next));
          }}
        >
          Save statuses
        </Button>
      </div>
    </div>
  );
}

interface FieldDraft {
  id?: string;
  name: string;
  kind: FieldKind;
  options: { id?: string; name: string; color: string }[];
}

const KIND_LABELS: Record<FieldKind, string> = { text: "Text", number: "Number", select: "Single select", date: "Date" };

const fieldDrafts = (board: BoardDetail): FieldDraft[] => board.fields.map((f) => ({ id: f.id, name: f.name, kind: f.kind, options: f.options.map((o) => ({ ...o })) }));

function Fields({ board }: { board: BoardDetail }) {
  const { save, saving } = useSave(board);
  const initial = fieldDrafts(board);
  const [list, setList] = useState<FieldDraft[]>(initial);
  const dirty = JSON.stringify(list) !== JSON.stringify(initial);
  const set = (i: number, patch: Partial<FieldDraft>) => setList(list.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-ink-3">
        Every card has status, assignee, priority, labels and repository. Add your own fields here; they show on the card and as Table columns. A field's type can't change after
        it's saved.
      </p>
      {list.length === 0 && <p className="rounded-xl border border-dashed border-line px-3 py-4 text-sm text-ink-3">No custom fields yet.</p>}
      <ul className="space-y-2">
        {list.map((f, i) => (
          <li key={f.id ?? `new-${i}`} className="rounded-xl border border-line p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <input aria-label="Field name" value={f.name} maxLength={60} placeholder="Field name" onChange={(e) => set(i, { name: e.target.value })} className={cx(inputClass, "w-44 flex-1")} />
              <Select<FieldKind>
                label="Field type"
                value={f.kind}
                disabled={!!f.id}
                onChange={(kind) => set(i, { kind })}
                options={(Object.keys(KIND_LABELS) as FieldKind[]).map((k) => ({ value: k, label: KIND_LABELS[k] }))}
              />
              <IconButton label={`Remove ${f.name || "field"}`} icon={<Trash2 className="size-4" />} onClick={() => setList(list.filter((_, j) => j !== i))} />
            </div>
            {f.kind === "select" && (
              <div className="mt-2 space-y-1.5 border-l-2 border-line pl-3">
                {f.options.map((o, oi) => (
                  <div key={o.id ?? `o-${oi}`} className="flex flex-wrap items-center gap-2">
                    <input
                      aria-label="Option name"
                      value={o.name}
                      maxLength={60}
                      placeholder="Option"
                      onChange={(e) => set(i, { options: f.options.map((x, j) => (j === oi ? { ...x, name: e.target.value } : x)) })}
                      className={cx(inputClass, "h-8 w-40 flex-1")}
                    />
                    <ColorPicker label={`${o.name} colour`} value={o.color} onChange={(color) => set(i, { options: f.options.map((x, j) => (j === oi ? { ...x, color } : x)) })} />
                    <IconButton label={`Remove option ${o.name}`} icon={<Trash2 className="size-4" />} onClick={() => set(i, { options: f.options.filter((_, j) => j !== oi) })} />
                  </div>
                ))}
                <Button size="sm" variant="ghost" icon={<Plus className="size-4" />} onClick={() => set(i, { options: [...f.options, { name: "", color: COLOR_NAMES[(f.options.length + 1) % COLOR_NAMES.length] }] })}>
                  Add option
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap justify-between gap-2">
        <Button icon={<Plus className="size-4" />} disabled={list.length >= 30} onClick={() => setList([...list, { name: "", kind: "text", options: [] }])}>
          Add field
        </Button>
        <Button
          variant="primary"
          loading={saving}
          disabled={!dirty || list.some((f) => !f.name.trim() || (f.kind === "select" && f.options.some((o) => !o.name.trim())))}
          onClick={async () => {
            const next = await save(
              "/fields",
              "PUT",
              { fields: list.map((f) => ({ ...(f.id ? { id: f.id } : {}), name: f.name.trim(), kind: f.kind, ...(f.kind === "select" ? { options: f.options.map((o) => ({ ...o, name: o.name.trim() })) } : {}) })) },
              "Fields saved",
            );
            // New fields and options get their ids from the server: without them, saving again would add them twice.
            if (next) setList(fieldDrafts(next));
          }}
        >
          Save fields
        </Button>
      </div>
    </div>
  );
}

function Automation({ board }: { board: BoardDetail }) {
  const { save } = useSave(board);
  const [pending, setPending] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-ink-3">
        Cards move on their own as their thread and pull request change. Planning never moves a card. If someone moved a card by hand in the last 10 minutes, automation leaves it
        alone. Every automatic move shows in the card's activity.
      </p>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {(Object.keys(AUTOMATION_LABELS) as (keyof BoardAutomation)[]).map((k) => (
          <li key={k} className="flex items-center gap-3 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-ink">{AUTOMATION_LABELS[k].label}</div>
              <div className="text-xs text-ink-3">{AUTOMATION_LABELS[k].hint}</div>
            </div>
            <Toggle
              label={AUTOMATION_LABELS[k].label}
              checked={board.automation[k]}
              pending={pending === k}
              onChange={async (v) => {
                setPending(k);
                await save("", "PATCH", { automation: { [k]: v } }, v ? "Rule turned on" : "Rule turned off");
                setPending(null);
              }}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
