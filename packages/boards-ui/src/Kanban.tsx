import { useBoardsClient } from "./context";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Lock, MoreHorizontal, Plus } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { rankBetween, type BoardDetail, type BoardItem, type BoardStatus } from "@t3m/boards-core";
import { columnItems, usePatchItem } from "./data";
import { errorMessage, useToast } from "./feedback";
import { Menu, cx, inputClass } from "./ui";
import { Avatar, CardBadges, LabelChip, PriorityIcon, StatusDot } from "./bits";

interface Props {
  board: BoardDetail;
  items: BoardItem[];
  onOpen: (id: string) => void;
  onCreate: (statusId: string, title: string) => Promise<void>;
}

type Drop = { statusId: string; index: number };

/** Columns by status. Drag cards between and within columns, or use each card's menu / Alt+arrows. */
export function Kanban({ board, items, onOpen, onCreate }: Props) {
  const { canWrite } = useBoardsClient().capabilities;
  const patchItem = usePatchItem();
  const qc = useQueryClient();
  const toast = useToast();
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const [announce, setAnnounce] = useState("");
  const dragActive = useRef(false);
  const statuses = [...board.statuses].sort((a, b) => a.position - b.position);

  // A drag that ends anywhere (dropped outside a column, cancelled with Escape) clears the drag state.
  useEffect(() => {
    if (!dragging) return;
    const end = () => {
      dragActive.current = false;
      setDragging(null);
      setDrop(null);
    };
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => {
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", end);
    };
  }, [dragging]);

  /** Moves a card to `index` in a column (index among the column's visible cards, without the card itself). */
  const move = async (item: BoardItem, statusId: string, index: number) => {
    if (!canWrite) return;
    const col = columnItems(items, statusId).filter((i) => i.id !== item.id);
    const after = col[index - 1] ?? null;
    const before = col[index] ?? null;
    if (item.statusId === statusId) {
      const cur = columnItems(items, statusId);
      const at = cur.findIndex((i) => i.id === item.id);
      if (cur[at - 1]?.id === after?.id && cur[at + 1]?.id === before?.id) return;
    }
    let rank = item.rank;
    try {
      rank = after && before && after.rank >= before.rank ? rankBetween(after.rank, null) : rankBetween(after?.rank ?? null, before?.rank ?? null);
    } catch {
      // keep the old rank for the optimistic view; the server decides
    }
    const status = statuses.find((s) => s.id === statusId);
    setAnnounce(`${item.ref} moved to ${status?.name ?? "column"}, position ${index + 1}`);
    try {
      await patchItem(
        qc,
        board.key,
        item,
        { ...(statusId !== item.statusId ? { statusId } : {}), move: after ? { afterId: after.id } : before ? { beforeId: before.id } : { afterId: null } },
        { statusId, rank },
      );
    } catch (e) {
      toast.error(`Could not move ${item.ref}`, errorMessage(e));
    }
  };

  const onKeyMove = (e: KeyboardEvent, item: BoardItem) => {
    if (!e.altKey) return;
    const si = statuses.findIndex((s) => s.id === item.statusId);
    const col = columnItems(items, item.statusId);
    const at = col.findIndex((i) => i.id === item.id);
    if (e.key === "ArrowUp" && at > 0) void move(item, item.statusId, at - 1);
    else if (e.key === "ArrowDown" && at < col.length - 1) void move(item, item.statusId, at + 1);
    else if (e.key === "ArrowLeft" && si > 0) void move(item, statuses[si - 1].id, 0);
    else if (e.key === "ArrowRight" && si < statuses.length - 1) void move(item, statuses[si + 1].id, 0);
    else return;
    e.preventDefault();
    // The card re-renders in its new place (often a new column): keep the keyboard on it.
    requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(item.id)}"]`)?.focus({ preventScroll: false })));
  };

  const dropIndex = (e: DragEvent<HTMLElement>): number => {
    const cards = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-card-id]")].filter((el) => el.dataset.cardId !== dragging);
    const y = e.clientY;
    const i = cards.findIndex((el) => {
      const r = el.getBoundingClientRect();
      return y < r.top + r.height / 2;
    });
    return i < 0 ? cards.length : i;
  };

  return (
    <>
      <div className="sr-only" aria-live="polite">
        {announce}
      </div>
      <div className="-mx-4 sm:-mx-6 overflow-x-auto px-4 sm:px-6 pb-4">
        <div className="flex min-h-[60vh] gap-3">
          {statuses.map((s) => {
            const col = columnItems(items, s.id);
            // The dragged card stays rendered (faded) so its dragend still fires; drop positions skip it.
            let shownIndex = 0;
            const visibleCount = col.filter((i) => i.id !== dragging).length;
            const target = drop?.statusId === s.id ? drop.index : -1;
            return (
              <section
                key={s.id}
                aria-label={`${s.name}, ${col.length} cards`}
                className={cx("flex w-[280px] shrink-0 flex-col rounded-xl border border-line bg-surface-2/60", target >= 0 && "border-accent/50")}
                onDragOver={(e) => {
                  if (!dragging) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const index = dropIndex(e);
                  if (drop?.statusId !== s.id || drop.index !== index) setDrop({ statusId: s.id, index });
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop((d) => (d?.statusId === s.id ? null : d));
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = e.dataTransfer.getData("text/x-t3m-card") || dragging;
                  const item = items.find((i) => i.id === id);
                  const index = dropIndex(e);
                  setDrop(null);
                  setDragging(null);
                  dragActive.current = false;
                  if (item) void move(item, s.id, index);
                }}
              >
                <header className="flex items-center gap-2 px-3 pt-3 pb-2">
                  <StatusDot status={s} />
                  <h3 className="truncate text-[13px] font-semibold">{s.name}</h3>
                  <span className="tabular text-xs text-ink-3">{col.length}</span>
                </header>
                <div className="flex flex-1 flex-col gap-2 px-2 pb-2">
                  {col.map((item) => {
                    const i = item.id === dragging ? -1 : shownIndex++;
                    return (
                      <div key={item.id}>
                        {i >= 0 && target === i && <DropLine />}
                        <KanbanCard
                          item={item}
                          board={board}
                          statuses={statuses}
                          dragging={dragging === item.id}
                          onOpen={() => onOpen(item.id)}
                          onDragStart={(e) => {
                            e.dataTransfer.setData("text/x-t3m-card", item.id);
                            e.dataTransfer.effectAllowed = "move";
                            // Let the browser take its drag image before the card fades.
                            dragActive.current = true;
                            requestAnimationFrame(() => dragActive.current && setDragging(item.id));
                          }}
                          onDragEnd={() => {
                            dragActive.current = false;
                            setDragging(null);
                            setDrop(null);
                          }}
                          onKeyDown={(e) => onKeyMove(e, item)}
                          onMove={(statusId, index) => void move(item, statusId, index)}
                          position={col.findIndex((c) => c.id === item.id)}
                          columnSize={col.length}
                        />
                      </div>
                    );
                  })}
                  {target === visibleCount && <DropLine />}
                  {canWrite && <QuickAdd status={s} onCreate={onCreate} />}
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </>
  );
}

function DropLine() {
  return <div aria-hidden className="mb-2 h-0.5 rounded-full bg-accent" />;
}

function KanbanCard({
  item,
  board,
  statuses,
  dragging,
  onOpen,
  onDragStart,
  onDragEnd,
  onKeyDown,
  onMove,
  position,
  columnSize,
}: {
  item: BoardItem;
  board: BoardDetail;
  statuses: BoardStatus[];
  dragging: boolean;
  onOpen: () => void;
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  onKeyDown: (e: KeyboardEvent) => void;
  onMove: (statusId: string, index: number) => void;
  position: number;
  columnSize: number;
}) {
  const { canWrite } = useBoardsClient().capabilities;
  const assignee = board.users.find((u) => u.id === item.assigneeId);
  const si = statuses.findIndex((s) => s.id === item.statusId);
  return (
    <div
      data-card-id={item.id}
      draggable={canWrite}
      role="button"
      tabIndex={0}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        } else onKeyDown(e);
      }}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight"
      aria-label={`${item.ref}: ${item.title}. Alt and arrow keys move it.`}
      className={cx(
        "group card relative cursor-grab p-2.5 shadow-sm outline-none transition hover:border-line-strong focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing",
        dragging && "opacity-40",
      )}
    >
      <div className="relative space-y-1.5">
        <div className="flex items-start gap-2 pr-6">
          <span className="font-mono text-[11px] text-ink-3">{item.ref}</span>
          {item.blockedBy?.length ? (
            <span className="inline-flex items-center gap-0.5 text-[11px] font-medium" style={{ color: "var(--warning)" }} title={`Blocked by ${item.blockedBy.join(", ")}`}>
              <Lock className="size-3" aria-hidden />
              <span className="sr-only">Blocked by</span>
              {item.blockedBy.join(", ")}
            </span>
          ) : null}
          <span
            className="absolute -top-1.5 -right-1.5 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Menu
              label={`Move ${item.ref}`}
              icon={<MoreHorizontal className="size-4" />}
              items={canWrite ? [
                position > 0 && { label: "Move up", icon: <ArrowUp className="size-4" />, onClick: () => onMove(item.statusId, position - 1) },
                position < columnSize - 1 && { label: "Move down", icon: <ArrowDown className="size-4" />, onClick: () => onMove(item.statusId, position + 1) },
                si > 0 && { label: `Move to ${statuses[si - 1].name}`, icon: <ArrowLeft className="size-4" />, onClick: () => onMove(statuses[si - 1].id, 0) },
                si < statuses.length - 1 && { label: `Move to ${statuses[si + 1].name}`, icon: <ArrowRight className="size-4" />, onClick: () => onMove(statuses[si + 1].id, 0) },
                ...statuses
                  .filter((s, i) => s.id !== item.statusId && Math.abs(i - si) > 1)
                  .map((s) => ({ label: `Move to ${s.name}`, icon: <StatusDot status={s} className="m-0.5" />, onClick: () => onMove(s.id, 0) })),
              ] : []}
            />
          </span>
        </div>
        <div className="text-[13.5px] leading-snug font-medium text-ink break-words">{item.title}</div>
        <CardBadges item={item} />
        {(item.priority !== "none" || item.labels.length > 0 || assignee) && (
          <div className="flex items-center gap-1.5 pt-0.5">
            {item.priority !== "none" && <PriorityIcon priority={item.priority} />}
            <div className="flex min-w-0 flex-1 flex-wrap gap-1">
              {item.labels.slice(0, 3).map((l) => (
                <LabelChip key={l} label={l} />
              ))}
              {item.labels.length > 3 && <span className="text-[11px] text-ink-3">+{item.labels.length - 3}</span>}
            </div>
            <Avatar user={assignee} />
          </div>
        )}
      </div>
    </div>
  );
}

function QuickAdd({ status, onCreate }: { status: BoardStatus; onCreate: (statusId: string, title: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  // Back to typing the next card once the last one is in.
  useEffect(() => {
    if (open && !busy) ref.current?.focus();
  }, [open, busy]);
  if (!open)
    return (
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          requestAnimationFrame(() => ref.current?.focus());
        }}
        className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-[13px] text-ink-3 hover:bg-surface hover:text-ink"
      >
        <Plus className="size-4" /> Add card
      </button>
    );
  const submit = async () => {
    if (!title.trim()) return setOpen(false);
    setBusy(true);
    try {
      await onCreate(status.id, title.trim());
      setTitle("");
    } catch {
      // onCreate already showed the error; keep the title so it can be retried.
    } finally {
      setBusy(false);
    }
  };
  return (
    <input
      ref={ref}
      value={title}
      readOnly={busy}
      aria-busy={busy}
      onChange={(e) => setTitle(e.target.value)}
      onBlur={() => !title.trim() && !busy && setOpen(false)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !busy) void submit();
        if (e.key === "Escape") {
          setTitle("");
          setOpen(false);
        }
      }}
      placeholder={`New card in ${status.name}… (Enter)`}
      aria-label={`New card title in ${status.name}`}
      className={inputClass}
    />
  );
}
