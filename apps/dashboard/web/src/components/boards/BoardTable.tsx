import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Columns3 } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { PRIORITIES, byRank, type BoardDetail, type BoardField, type BoardItem, type CustomValue, type ItemPatch } from "../../../../server/shared/boards";
import { PRIORITY_LABELS, patchItem, useLocalSetting } from "../../lib/boards";
import { ago } from "../../lib/format";
import { errorMessage, useToast } from "../feedback";
import { Button, cx } from "../ui";
import { CardBadges, LabelChip, PriorityIcon, StatusDot } from "./bits";

type ColId = "status" | "assignee" | "priority" | "labels" | "repo" | "links" | "updated" | `f:${string}`;
type SortKey = "rank" | "ref" | "title" | ColId;

const cellInput = "h-7 w-full min-w-0 rounded-md border border-transparent bg-transparent px-1.5 text-[13px] text-ink outline-none hover:border-line focus:border-accent focus:bg-surface";

/** Spreadsheet view: sortable columns, inline edits, show/hide columns (remembered per board in this browser). */
export function BoardTable({ board, items, onOpen }: { board: BoardDetail; items: BoardItem[]; onOpen: (id: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "rank", dir: 1 });
  const [hidden, setHidden] = useLocalSetting<string[]>(`t3m-board-cols:${board.key}`, ["repo"]);
  const [picker, setPicker] = useState(false);
  const statuses = [...board.statuses].sort((a, b) => a.position - b.position);
  const columns: { id: ColId; label: string; field?: BoardField }[] = [
    { id: "status", label: "Status" },
    { id: "assignee", label: "Assignee" },
    { id: "priority", label: "Priority" },
    { id: "labels", label: "Labels" },
    { id: "repo", label: "Repository" },
    ...board.fields.map((f) => ({ id: `f:${f.id}` as ColId, label: f.name, field: f })),
    { id: "links", label: "Links" },
    { id: "updated", label: "Updated" },
  ];
  const shown = columns.filter((c) => !hidden.includes(c.id));

  const edit = async (item: BoardItem, patch: ItemPatch) => {
    try {
      await patchItem(qc, board.key, item, patch);
    } catch (e) {
      toast.error(`Could not update ${item.ref}`, errorMessage(e));
    }
  };

  const value = (i: BoardItem, k: SortKey): string | number => {
    if (k === "ref") return i.number;
    if (k === "title") return i.title.toLowerCase();
    if (k === "status") return statuses.findIndex((s) => s.id === i.statusId);
    if (k === "assignee") return board.users.find((u) => u.id === i.assigneeId)?.displayName.toLowerCase() ?? "￿";
    if (k === "priority") return -PRIORITIES.indexOf(i.priority);
    if (k === "labels") return i.labels.join(",") || "￿";
    if (k === "repo") return i.repo ?? "￿";
    if (k === "updated") return -Date.parse(i.updatedAt);
    if (k === "links") return -i.links.length;
    if (k.startsWith("f:")) {
      const v = i.custom[k.slice(2)];
      return v === null || v === undefined ? "￿" : typeof v === "number" ? v : v.toLowerCase();
    }
    return 0;
  };
  const rows = [...items].sort((a, b) => {
    if (sort.key === "rank") return statuses.findIndex((s) => s.id === a.statusId) - statuses.findIndex((s) => s.id === b.statusId) || byRank(a, b);
    const x = value(a, sort.key);
    const y = value(b, sort.key);
    return (x < y ? -1 : x > y ? 1 : byRank(a, b)) * sort.dir;
  });
  const header = (key: SortKey, label: string, cls = "") => {
    const active = sort.key === key;
    return (
      <th scope="col" aria-sort={active ? (sort.dir === 1 ? "ascending" : "descending") : "none"} className={cx("px-2 py-2 text-left font-medium", cls)}>
        <button
          type="button"
          onClick={() => setSort(active ? (sort.dir === 1 ? { key, dir: -1 } : { key: "rank", dir: 1 }) : { key, dir: 1 })}
          className="inline-flex items-center gap-1 rounded hover:text-ink"
        >
          {label}
          {active && (sort.dir === 1 ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
        </button>
      </th>
    );
  };

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center justify-end gap-2 border-b border-line px-3 py-2">
        <span className="text-xs text-ink-3">{rows.length} cards</span>
        <div className="relative">
          <Button size="sm" variant="ghost" icon={<Columns3 className="size-4" />} aria-expanded={picker} onClick={() => setPicker((p) => !p)}>
            Columns
          </Button>
          {picker && (
            <ColumnPicker
              columns={columns}
              hidden={hidden}
              onChange={setHidden}
              onClose={() => setPicker(false)}
            />
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-[13px]">
          <thead className="border-b border-line bg-surface-2/60 text-xs text-ink-3">
            <tr>
              {header("ref", "#", "w-20")}
              {header("title", "Title", "min-w-[240px]")}
              {shown.map((c) => (
                <Fragment key={c.id}>{header(c.id, c.label, "whitespace-nowrap")}</Fragment>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((item) => (
              <tr key={item.id} className="border-b border-line last:border-0 hover:bg-surface-2/50">
                <td className="px-2 py-1 font-mono text-[11px] text-ink-3 whitespace-nowrap">{item.ref}</td>
                <td className="px-2 py-1">
                  <button type="button" onClick={() => onOpen(item.id)} className="text-left font-medium text-ink hover:text-accent hover:underline">
                    {item.title}
                  </button>
                </td>
                {shown.map((c) => (
                  <td key={c.id} className="px-1 py-1 align-middle">
                    <Cell board={board} item={item} col={c} onEdit={(p) => void edit(item, p)} />
                  </td>
                ))}
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={shown.length + 2} className="px-3 py-10 text-center text-ink-3">
                  No cards match.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ColumnPicker({ columns, hidden, onChange, onClose }: { columns: { id: string; label: string }[]; hidden: string[]; onChange: (h: string[]) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [onClose]);
  return (
    <div ref={ref} role="group" aria-label="Visible columns" className="absolute right-0 z-30 mt-1 w-56 card p-1.5 shadow-xl">
      {columns.map((c) => (
        <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-surface-2">
          <input
            type="checkbox"
            checked={!hidden.includes(c.id)}
            onChange={(e) => onChange(e.target.checked ? hidden.filter((h) => h !== c.id) : [...hidden, c.id])}
            className="accent-[var(--accent)]"
          />
          {c.label}
        </label>
      ))}
    </div>
  );
}

function Cell({ board, item, col, onEdit }: { board: BoardDetail; item: BoardItem; col: { id: ColId; label: string; field?: BoardField }; onEdit: (p: ItemPatch) => void }) {
  const statuses = [...board.statuses].sort((a, b) => a.position - b.position);
  switch (col.id) {
    case "status": {
      const s = statuses.find((x) => x.id === item.statusId);
      return (
        <div className="flex items-center gap-1 pl-1.5">
          <StatusDot status={s} />
          <select aria-label={`Status of ${item.ref}`} value={item.statusId} onChange={(e) => onEdit({ statusId: e.target.value })} className={cx(cellInput, "cursor-pointer")}>
            {statuses.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </div>
      );
    }
    case "assignee":
      return (
        <select aria-label={`Assignee of ${item.ref}`} value={item.assigneeId ?? ""} onChange={(e) => onEdit({ assigneeId: e.target.value || null })} className={cx(cellInput, "cursor-pointer")}>
          <option value="">Unassigned</option>
          {board.users.map((u) => (
            <option key={u.id} value={u.id}>
              {u.displayName}
            </option>
          ))}
        </select>
      );
    case "priority":
      return (
        <div className="flex items-center gap-1 pl-1.5">
          <PriorityIcon priority={item.priority} />
          <select aria-label={`Priority of ${item.ref}`} value={item.priority} onChange={(e) => onEdit({ priority: e.target.value as BoardItem["priority"] })} className={cx(cellInput, "cursor-pointer")}>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABELS[p]}
              </option>
            ))}
          </select>
        </div>
      );
    case "labels":
      return (
        <div className="flex flex-wrap gap-1 px-1.5">
          {item.labels.map((l) => (
            <LabelChip key={l} label={l} />
          ))}
        </div>
      );
    case "repo":
      return <TextCell label={`Repository of ${item.ref}`} value={item.repo ?? ""} onSave={(v) => onEdit({ version: item.version, repo: v || null })} />;
    case "links":
      return (
        <div className="px-1.5">
          <CardBadges item={{ ...item, plan: { ...item.plan, state: "none" }, warnings: item.warnings }} />
        </div>
      );
    case "updated":
      return <span className="px-1.5 whitespace-nowrap text-xs text-ink-3">{ago(item.updatedAt)}</span>;
    default: {
      const f = col.field!;
      const v = item.custom[f.id] ?? null;
      const save = (next: CustomValue) => onEdit({ version: item.version, custom: { [f.id]: next } });
      if (f.kind === "select")
        return (
          <select aria-label={`${f.name} of ${item.ref}`} value={(v as string) ?? ""} onChange={(e) => save(e.target.value || null)} className={cx(cellInput, "cursor-pointer")}>
            <option value="">—</option>
            {f.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        );
      if (f.kind === "date")
        return <input type="date" aria-label={`${f.name} of ${item.ref}`} value={(v as string) ?? ""} onChange={(e) => save(e.target.value || null)} className={cellInput} />;
      return (
        <TextCell
          label={`${f.name} of ${item.ref}`}
          value={v === null ? "" : String(v)}
          numeric={f.kind === "number"}
          onSave={(s) => save(s === "" ? null : f.kind === "number" ? Number(s) : s)}
        />
      );
    }
  }
}

function TextCell({ value, onSave, label, numeric }: { value: string; onSave: (v: string) => void; label: string; numeric?: boolean }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const v = draft.trim();
    if (v === value) return;
    if (numeric && v !== "" && !Number.isFinite(Number(v))) {
      setDraft(value);
      return;
    }
    onSave(v);
  };
  return (
    <input
      aria-label={label}
      value={draft}
      inputMode={numeric ? "decimal" : undefined}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          setDraft(value);
          (e.target as HTMLInputElement).blur();
        }
      }}
      className={cx(cellInput, numeric && "tabular text-right")}
    />
  );
}
