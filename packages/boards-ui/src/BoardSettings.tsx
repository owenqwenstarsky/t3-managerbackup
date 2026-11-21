import { ArchivePolicy } from "./CardExtras";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { AUTOMATION_LABELS, CATEGORY_LABELS, STATUS_CATEGORIES, sameThreadModel, type BoardAutomation, type BoardDetail, type FieldKind, type StatusCategory, type ThreadModel, type ThreadModels } from "@t3m/boards-core";
import type { BoardEnvironment as EnvSummary } from "./client";
import { removedWithCards } from "@t3m/boards-core";
import { COLOR_NAMES, boardKey, colorVar, useModelCatalog } from "./data";
import { modelProblem } from "@t3m/boards-core";
import { useApi } from "./context";
import { confirmDiscard, useUnsavedChangesGuard } from "./hooks";
import { errorMessage, useConfirm, useToast } from "./feedback";
import { Button, Field, IconButton, Modal, Segmented, Select, Toggle, cx, inputClass } from "./ui";
import { ModelPicker } from "./ModelPicker";

type Tab = "general" | "models" | "statuses" | "fields" | "automation";

type Draft<T> = [T | null, (v: T | null) => void];

/** Admin settings for one board: name, statuses, custom fields, automation, delete. */
export function BoardSettings({ board, onClose, onDeleted }: { board: BoardDetail; onClose: () => void; onDeleted: () => void }) {
  const [tab, setTab] = useState<Tab>("general");
  const confirm = useConfirm();
  // Each tab's unsaved edits live here (null = nothing changed), so switching tabs keeps them.
  const general = useState<GeneralDraft | null>(null);
  const statuses = useState<StatusesDraft | null>(null);
  const fields = useState<FieldDraft[] | null>(null);
  const models = useState<ThreadModels | null>(null);
  const dirty =
    (models[0] !== null && modelsDirty(models[0], board)) ||
    (general[0] !== null && generalDirty(general[0], board)) ||
    (statuses[0] !== null && JSON.stringify(statuses[0].list) !== JSON.stringify(statusRows(board))) ||
    (fields[0] !== null && JSON.stringify(fields[0]) !== JSON.stringify(fieldRows(board)));
  useUnsavedChangesGuard(dirty, "Your board settings changes aren't saved. Discard them?");
  const close = async () => {
    if (await confirmDiscard(confirm)) onClose();
  };
  return (
    <Modal open onClose={() => void close()} title={`${board.title} settings`} subtitle={`Board ${board.key}. Changes apply to everyone right away.`} width="max-w-2xl">
      <div className="mb-4">
        <Segmented
          label="Settings section"
          value={tab}
          onChange={setTab}
          options={[
            { value: "general", label: "General" },
            { value: "models", label: "Models" },
            { value: "statuses", label: "Statuses" },
            { value: "fields", label: "Fields" },
            { value: "automation", label: "Automation" },
          ]}
        />
      </div>
      {tab === "general" && <General board={board} onDeleted={onDeleted} draft={general} />}
      {tab === "models" && <Models board={board} draft={models} />}
      {tab === "statuses" && <Statuses board={board} draft={statuses} />}
      {tab === "fields" && <Fields board={board} draft={fields} />}
      {tab === "automation" && <Automation board={board} />}
    </Modal>
  );
}

function useSave(board: BoardDetail) {
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  /** Saves and returns the board as the server now has it (null on failure). */
  const save = async (
    path: string,
    method: "PATCH" | "PUT",
    body: unknown,
    done: string | ((filled: number) => string) = "Saved",
  ): Promise<BoardDetail | null> => {
    setSaving(true);
    try {
      // A board PATCH also says how many cards it gave the default repository.
      const { filled = 0, ...next } = await api<BoardDetail & { filled?: number }>(`/boards/${board.key}${path}`, { method, body });
      qc.setQueryData(boardKey(board.key), next);
      void qc.invalidateQueries({ queryKey: ["boards"] });
      toast.success(typeof done === "function" ? done(filled) : done);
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

interface GeneralDraft {
  title: string;
  description: string;
  repo: string;
  /** Also give the repository to the cards that have none. */
  fill: boolean;
}
const generalDirty = (d: GeneralDraft, board: BoardDetail) =>
  d.title.trim() !== board.title || d.description !== board.description || d.repo.trim() !== (board.defaultRepo ?? "") || (d.fill && !!d.repo.trim());

function General({ board, onDeleted, draft: [draft, setDraft] }: { board: BoardDetail; onDeleted: () => void; draft: Draft<GeneralDraft> }) {
  const api = useApi();
  const { save, saving } = useSave(board);
  const confirm = useConfirm();
  const toast = useToast();
  const qc = useQueryClient();
  const current = draft ?? { title: board.title, description: board.description, repo: board.defaultRepo ?? "", fill: false };
  const { title, description, repo, fill } = current;
  const edit = (change: Partial<GeneralDraft>) => setDraft({ ...current, ...change });
  const dirty = generalDirty(current, board);
  const blank = board.items.filter((i) => !i.repo).length;
  return (
    <div className="space-y-4">
      <Field label="Name">
        <input value={title} onChange={(e) => edit({ title: e.target.value })} maxLength={300} className={inputClass} />
      </Field>
      <Field label="Description" hint="Markdown. Shown on the boards list and under the board's name.">
        <textarea
          value={description}
          onChange={(e) => edit({ description: e.target.value })}
          maxLength={2000}
          rows={3}
          className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
        />
      </Field>
      <Field label="Repository" hint="New cards start with this, and it picks the T3 project an agent works in. A card can still name another.">
        <input value={repo} onChange={(e) => edit({ repo: e.target.value })} maxLength={300} placeholder="owner/name" className={inputClass} />
      </Field>
      {repo.trim() !== "" && blank > 0 && (
        <label className="flex items-center gap-2 text-[13px] text-ink">
          <input type="checkbox" checked={fill} onChange={(e) => edit({ fill: e.target.checked })} className="size-4 accent-[var(--accent)]" />
          Also set it on the {blank} {blank === 1 ? "card that has" : "cards that have"} no repository
        </label>
      )}
      <ArchivePolicy board={board} />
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
              setDraft(null);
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
        <Button variant="primary" loading={saving} disabled={!dirty || !title.trim()} onClick={async () => {
            const saved = await save("", "PATCH", { title: title.trim(), description, defaultRepo: repo.trim(), fillEmptyRepos: fill && !!repo.trim() }, (n) =>
              n ? `Saved, and set the repository on ${n} ${n === 1 ? "card" : "cards"}` : "Saved",
            );
            if (saved) setDraft(null);
          }}>
          Save
        </Button>
      </div>
    </div>
  );
}

const modelsDirty = (d: ThreadModels, board: BoardDetail) =>
  !sameThreadModel(d.plan, board.threadModels.plan) || !sameThreadModel(d.implement, board.threadModels.implement);

/** Default models for threads started from the board's cards. */
function Models({ board, draft: [draft, setDraft] }: { board: BoardDetail; draft: Draft<ThreadModels> }) {
  const api = useApi();
  const { save, saving } = useSave(board);
  const envsQ = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const [env, setEnv] = useState("");
  const envs = envsQ.data ?? [];
  const chosenEnv = env || envs.find((e) => e.dockerState === "running")?.name || envs[0]?.name || "";
  const catalog = useModelCatalog(board.key, chosenEnv);
  const current = draft ?? board.threadModels;
  const set = (side: keyof ThreadModels, v: ThreadModel | null) => setDraft({ ...current, [side]: v });
  const problem = modelProblem(current.plan) ?? modelProblem(current.implement);
  return (
    <div className="space-y-4">
      <p className="text-[13px] leading-relaxed text-ink-2">
        Plan and Run start the card's thread with these. Whoever starts a thread can still pick others for that card. Implement switches the planning thread to the
        implementing model; Run without plan uses the implementing model from the start.
      </p>
      <Field label="Read models from" hint="Environments can offer different providers and models; the list comes from this one's T3 Code.">
        <Select
          label="Read models from"
          className="w-full"
          value={chosenEnv}
          onChange={setEnv}
          options={envs.length ? envs.map((e) => ({ value: e.name, label: `${e.name}${e.dockerState === "running" ? "" : ` (${e.dockerState})`}` })) : [{ value: "", label: "No environments" }]}
        />
      </Field>
      <ModelPicker label="Planning" value={current.plan} onChange={(v) => set("plan", v)} catalog={catalog.data} loading={catalog.isLoading} />
      <ModelPicker
        label="Implementing"
        value={current.implement}
        onChange={(v) => set("implement", v)}
        catalog={catalog.data}
        loading={catalog.isLoading}
        nullLabel="Same as planning (Run: environment default)"
      />
      <div className="flex justify-end border-t border-line pt-4">
        <Button
          variant="primary"
          loading={saving}
          disabled={!modelsDirty(current, board) || !!problem}
          onClick={async () => {
            if (await save("", "PATCH", { threadModels: current }, "Default models saved")) setDraft(null);
          }}
        >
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

interface StatusesDraft {
  list: StatusDraft[];
  /** Removed status id → where its cards go ("" = the server's default: same category). */
  moveTo: Record<string, string>;
}
const statusRows = (board: BoardDetail): StatusDraft[] =>
  [...board.statuses].sort((a, b) => a.position - b.position).map((s) => ({ id: s.id, name: s.name, color: s.color, category: s.category }));

function Statuses({ board, draft: [draft, setDraft] }: { board: BoardDetail; draft: Draft<StatusesDraft> }) {
  const { save, saving } = useSave(board);
  const confirm = useConfirm();
  const initial = statusRows(board);
  const list = draft?.list ?? initial;
  const moveTo = draft?.moveTo ?? {};
  const setList = (next: StatusDraft[]) => setDraft({ list: next, moveTo });
  const dirty = JSON.stringify(list) !== JSON.stringify(initial);
  const counts = (id?: string) => (id ? board.items.filter((i) => i.statusId === id).length : 0);
  const removed = removedWithCards(board, list.map((s) => s.id));
  const targets = list.filter((s): s is StatusDraft & { id: string } => !!s.id);
  const remove = async (i: number) => {
    const s = list[i];
    const n = counts(s.id);
    if (
      n > 0 &&
      !(await confirm({
        title: `Remove ${s.name || "this status"}?`,
        body: `${n} ${n === 1 ? "card is" : "cards are"} in it. After removing it, choose below where ${n === 1 ? "it goes" : "they go"}, then save.`,
        confirmLabel: "Remove status",
        danger: true,
      }))
    )
      return;
    setList(list.filter((_, j) => j !== i));
  };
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
                <IconButton label={`Remove ${s.name || "status"}`} icon={<Trash2 className="size-4" />} disabled={list.length === 1} onClick={() => void remove(i)} />
              </div>
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <ColorPicker label={`${s.name} colour`} value={s.color} onChange={(color) => set(i, { color })} />
              {s.id && <span className="text-xs text-ink-3">{counts(s.id)} {counts(s.id) === 1 ? "card" : "cards"}</span>}
            </div>
          </li>
        ))}
      </ul>
      {removed.length > 0 && (
        <div className="space-y-2 rounded-xl border border-line bg-surface-2/50 p-2.5">
          {removed.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
              <span className="flex-1">
                Move {r.count} {r.count === 1 ? "card" : "cards"} from removed <b className="font-medium text-ink">{r.name}</b> to
              </span>
              <Select
                label={`Where ${r.name}'s cards go`}
                value={moveTo[r.id] && targets.some((t) => t.id === moveTo[r.id]) ? moveTo[r.id] : ""}
                onChange={(v) => setDraft({ list, moveTo: { ...moveTo, [r.id]: v } })}
                options={[{ value: "", label: "First status of the same category" }, ...targets.map((t) => ({ value: t.id, label: t.name || "(unnamed)" }))]}
              />
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-2">
        <Button icon={<Plus className="size-4" />} disabled={list.length >= 20} onClick={() => setList([...list, { name: "", color: "gray", category: "in_progress" }])}>
          Add status
        </Button>
        <Button
          variant="primary"
          loading={saving}
          disabled={!dirty || list.some((s) => !s.name.trim())}
          onClick={async () => {
            const chosen = Object.fromEntries(removed.flatMap((r) => (moveTo[r.id] && targets.some((t) => t.id === moveTo[r.id]) ? [[r.id, moveTo[r.id]]] : [])));
            const body = { statuses: list.map((s) => ({ ...s, name: s.name.trim() })), ...(Object.keys(chosen).length ? { moveTo: chosen } : {}) };
            // Saved: start again from the board the server answered with, so new rows get their ids.
            if (await save("/statuses", "PUT", body, "Statuses saved")) setDraft(null);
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

const fieldRows = (board: BoardDetail): FieldDraft[] =>
  [...board.fields].sort((a, b) => a.position - b.position).map((f) => ({ id: f.id, name: f.name, kind: f.kind, options: f.options.map((o) => ({ ...o })) }));

function Fields({ board, draft: [draft, setDraft] }: { board: BoardDetail; draft: Draft<FieldDraft[]> }) {
  const { save, saving } = useSave(board);
  const initial = fieldRows(board);
  const list = draft ?? initial;
  const setList = setDraft;
  const dirty = JSON.stringify(list) !== JSON.stringify(initial);
  const set = (i: number, patch: Partial<FieldDraft>) => setList(list.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const swap = (i: number, j: number) => {
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    setList(next);
  };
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
              <div className="flex">
                <IconButton label="Move up" icon={<ArrowUp className="size-4" />} disabled={i === 0} onClick={() => swap(i, i - 1)} />
                <IconButton label="Move down" icon={<ArrowDown className="size-4" />} disabled={i === list.length - 1} onClick={() => swap(i, i + 1)} />
                <IconButton label={`Remove ${f.name || "field"}`} icon={<Trash2 className="size-4" />} onClick={() => setList(list.filter((_, j) => j !== i))} />
              </div>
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
            const ok = await save(
              "/fields",
              "PUT",
              { fields: list.map((f) => ({ ...(f.id ? { id: f.id } : {}), name: f.name.trim(), kind: f.kind, ...(f.kind === "select" ? { options: f.options.map((o) => ({ ...o, name: o.name.trim() })) } : {}) })) },
              "Fields saved",
            );
            // Saved: start again from the board the server answered with, so new rows get their ids.
            if (ok) setDraft(null);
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
