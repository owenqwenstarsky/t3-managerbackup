import { useBoardsClient } from "./context";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Columns3 } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { PRIORITIES, byRank, type BoardDetail, type BoardField, type BoardItem, type CustomValue, type ItemPatch } from "@t3m/boards-core";
import { editVersion, type EditStart, compareSortValues, type SortValue } from "@t3m/boards-core";
import { PRIORITY_LABELS, conflictItem, usePatchItem, useLocalSetting } from "./data";
import { useFormat } from "./format";
import { errorMessage, useToast } from "./feedback";
import { Button, cx } from "./ui";
import { CardBadges, DateInput, LabelChip, PriorityIcon, StatusDot } from "./bits";

type ColId = "status" | "assignee" | "priority" | "labels" | "repo" | "links" | "updated" | `f:${string}`;
type SortKey = "rank" | "ref" | "title" | ColId;

const cellInput = "h-7 w-full min-w-0 rounded-md border border-transparent bg-transparent px-1.5 text-[13px] text-ink outline-none hover:border-line focus:border-accent focus:bg-surface";

/** Spreadsheet view: sortable columns, inline edits, show/hide columns (remembered per board in this browser). */
export function BoardTable({ board, items, onOpen }: { board: BoardDetail; items: BoardItem[]; onOpen: (id: string) => void }) {
  const { canWrite } = useBoardsClient().capabilities;
  const patchItem = usePatchItem();
  const pickerButton = useRef<HTMLDivElement>(null);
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

  /** Saves a cell; false when it was refused (the cell then shows the card's current value again). */
  const edit = async (item: BoardItem, patch: ItemPatch): Promise<boolean> => {
    try {
      await patchItem(qc, board.key, item, patch);
      return true;
    } catch (e) {
      toast.error(conflictItem(e) ? `Someone else changed ${item.ref}` : `Could not update ${item.ref}`, errorMessage(e));
      return false;
    }
  };

  // Empty cells are null and always sort last.
  const value = (i: BoardItem, k: SortKey): SortValue => {
    if (k === "ref") return i.number;
    if (k === "title") return i.title.toLowerCase();
    if (k === "status") return statuses.findIndex((s) => s.id === i.statusId);
    if (k === "assignee") return board.users.find((u) => u.id === i.assigneeId)?.displayName.toLowerCase() ?? (i.assigneeId ? "￿" : null);
    if (k === "priority") return -PRIORITIES.indexOf(i.priority);
    if (k === "labels") return i.labels.join(",") || null;
    if (k === "repo") return i.repo || null;
    if (k === "updated") return -Date.parse(i.updatedAt);
    if (k === "links") return -i.links.length;
    if (k.startsWith("f:")) {
      const v = i.custom[k.slice(2)];
      return v === null || v === undefined || v === "" ? null : typeof v === "number" ? v : v.toLowerCase();
    }
    return 0;
  };
  const rows = [...items].sort((a, b) => {
    if (sort.key === "rank") return statuses.findIndex((s) => s.id === a.statusId) - statuses.findIndex((s) => s.id === b.statusId) || byRank(a, b);
    return compareSortValues(value(a, sort.key), value(b, sort.key), sort.dir) || byRank(a, b) * sort.dir;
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
        <div ref={pickerButton} className="relative">
          <Button size="sm" variant="ghost" icon={<Columns3 className="size-4" />} aria-expanded={picker} onClick={() => setPicker((p) => !p)}>
            Columns
          </Button>
          {picker && (
            <ColumnPicker
              anchor={pickerButton}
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
                    <fieldset disabled={!canWrite} className="contents"><Cell board={board} item={item} col={c} onEdit={(p) => edit(item, p)} /></fieldset>
                  </td>
                ))}
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={shown.length + 2} className="px-3 py-10 text-center text-ink-3">
                  {board.items.length ? "No cards match." : "No cards yet. Add one with New card."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** The column list, in a portal so the table card's overflow doesn't clip it. */
function ColumnPicker({
  anchor,
  columns,
  hidden,
  onChange,
  onClose,
}: {
  anchor: RefObject<HTMLDivElement | null>;
  columns: { id: string; label: string }[];
  hidden: string[];
  onChange: (h: string[]) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor]);
  useEffect(() => {
    // A mousedown on the Columns button is left to its own click (which toggles), so it doesn't close and reopen.
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && !anchor.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [onClose, anchor]);
  return createPortal(
    <div
      ref={ref}
      role="group"
      aria-label="Visible columns"
      style={{ top: pos?.top ?? 0, right: pos?.right ?? 0, visibility: pos ? undefined : "hidden" }}
      className="fixed z-50 max-h-[70vh] w-56 overflow-y-auto card p-1.5 shadow-xl"
    >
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
    </div>,
    document.body,
  );
}

function Cell({ board, item, col, onEdit }: { board: BoardDetail; item: BoardItem; col: { id: ColId; label: string; field?: BoardField }; onEdit: (p: ItemPatch) => Promise<boolean> }) {
  const { canWrite } = useBoardsClient().capabilities;
  const { ago } = useFormat();
  const statuses = [...board.statuses].sort((a, b) => a.position - b.position);
  switch (col.id) {
    case "status": {
      const s = statuses.find((x) => x.id === item.statusId);
      return (
        <div className="flex items-center gap-1 pl-1.5">
          <StatusDot status={s} />
          <select disabled={!canWrite} aria-label={`Status of ${item.ref}`} value={item.statusId} onChange={(e) => void onEdit({ statusId: e.target.value })} className={cx(cellInput, "cursor-pointer")}>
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
        <select disabled={!canWrite} aria-label={`Assignee of ${item.ref}`} value={item.assigneeId ?? ""} onChange={(e) => void onEdit({ assigneeId: e.target.value || null })} className={cx(cellInput, "cursor-pointer")}>
          <option value="">Unassigned</option>
          {item.assigneeId && !board.users.some((u) => u.id === item.assigneeId) && <option value={item.assigneeId}>(disabled user)</option>}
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
          <select disabled={!canWrite} aria-label={`Priority of ${item.ref}`} value={item.priority} onChange={(e) => void onEdit({ priority: e.target.value as BoardItem["priority"] })} className={cx(cellInput, "cursor-pointer")}>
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
      return <TextCell label={`Repository of ${item.ref}`} value={item.repo ?? ""} version={item.contentVersion} onSave={(v, version) => onEdit({ contentVersion: version, repo: v || null })} />;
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
      const save = (next: CustomValue, version = item.contentVersion) => onEdit({ contentVersion: version, custom: { [f.id]: next } });
      if (f.kind === "select")
        return (
          <select disabled={!canWrite} aria-label={`${f.name} of ${item.ref}`} value={(v as string) ?? ""} onChange={(e) => void save(e.target.value || null)} className={cx(cellInput, "cursor-pointer")}>
            <option value="">—</option>
            {f.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        );
      if (f.kind === "date")
        return <DateInput label={`${f.name} of ${item.ref}`} value={(v as string) ?? ""} version={item.contentVersion} onSave={(d, version) => void save(d, version)} className={cellInput} />;
      return (
        <TextCell
          label={`${f.name} of ${item.ref}`}
          version={item.contentVersion}
          value={v === null ? "" : String(v)}
          numeric={f.kind === "number"}
          onSave={(s, version) => save(s === "" ? null : f.kind === "number" ? Number(s) : s, version)}
        />
      );
    }
  }
}

/** Saves on blur or Enter; Escape (or a refused save) goes back to the card's value. */
export function TextCell({
  value,
  version,
  onSave,
  label,
  numeric,
  disabled,
  placeholder,
  className = cellInput,
}: {
  value: string;
  /** The card's content version, for a content field: the save gets `editVersion`'s. */
  version?: number | undefined;
  onSave: (v: string, version: number | undefined) => Promise<boolean>;
  label: string;
  numeric?: boolean;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [start, setStart] = useState<EditStart | null>(null);
  const commit = () => {
    if (draft === null) return;
    const v = draft.trim();
    setStart(null);
    if (v === value || (numeric && v !== "" && !Number.isFinite(Number(v)))) {
      setDraft(null);
      return;
    }
    void onSave(v, editVersion(start, { value, version })).then(() => setDraft(null));
  };
  return (
    <input
      aria-label={label}
      value={draft ?? value}
      disabled={disabled}
      placeholder={placeholder}
      inputMode={numeric ? "decimal" : undefined}
      onChange={(e) => {
        if (draft === null) setStart({ value, version });
        setDraft(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          e.stopPropagation();
          setDraft(null);
          setStart(null);
          requestAnimationFrame(() => (e.target as HTMLInputElement).blur());
        }
      }}
      className={cx(
        className,
        numeric && "text-right tabular-nums",
        disabled && "pointer-events-none",
      )}
    />
  );
}

