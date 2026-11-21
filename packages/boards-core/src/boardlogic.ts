// Pure helpers for the Boards UI (no React, no fetch), so they can be unit-tested.
import type { BoardDetail, BoardItem } from "./boards.js";

export const PRIORITY_NAMES: Record<string, string> = { none: "No priority", low: "Low", medium: "Medium", high: "High", urgent: "Urgent" };

/** A table cell's sort value; `null` is an empty cell. */
export type SortValue = string | number | null;

/**
 * Orders two sort values for a column sorted in `dir`. Empty cells always go last,
 * whatever the direction. 0 means "tie" (the caller breaks it by rank).
 */
export function compareSortValues(x: SortValue, y: SortValue, dir: 1 | -1): number {
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  if (x === y) return 0;
  return (x < y ? -1 : 1) * dir;
}

/**
 * After a failed optimistic change to one card, puts back only the fields that
 * change touched, from the card as it was before. Other cards and any newer copy
 * of this card (an event that already brought the server's truth) are left alone.
 */
export function rollbackCard(board: BoardDetail, before: BoardItem, optimistic: Partial<BoardItem>): BoardDetail {
  let changed = false;
  const items = board.items.map((i) => {
    if (i.id !== before.id || i.version > before.version) return i;
    const restored: BoardItem = { ...i };
    for (const k of Object.keys(optimistic) as (keyof BoardItem)[]) (restored as unknown as Record<string, unknown>)[k] = before[k];
    changed = true;
    return restored;
  });
  return changed ? { ...board, items } : board;
}

/** A value in a card's activity ("changed X from A to B"), with option ids and priorities named. */
export function activityValue(board: Pick<BoardDetail, "fields"> | readonly { name: string; kind: string; options: readonly { id: string; name: string }[] }[], field: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "nothing";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "nothing";
  if (field === "priority" && typeof v === "string") return PRIORITY_NAMES[v] ?? v;
  const fields = "fields" in board ? board.fields : board;
  const f = fields.find((x) => x.name === field && x.kind === "select");
  if (f && typeof v === "string") return f.options.find((o) => o.id === v)?.name ?? "a removed option";
  return String(v);
}

/** Hash params that belong to one open board: cleared when leaving it or opening another. */
export const BOARD_PARAMS = ["b", "item", "view", "q", "assignee", "label", "priority"] as const;

/** A patch for useHashParams that clears every board param, then applies `next`. */
export function boardParamsPatch(next: Partial<Record<(typeof BOARD_PARAMS)[number], string>> = {}): Record<string, string | undefined> {
  const patch: Record<string, string | undefined> = {};
  for (const k of BOARD_PARAMS) patch[k] = next[k];
  return patch;
}

/** Delay before the next stream reconnect attempt (1s, 2s, 4s… up to 30s). */
export function reconnectDelay(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
}

/** Cards to move when statuses are removed: removed id → card count (only removed statuses that have cards). */
export function removedWithCards(board: Pick<BoardDetail, "items" | "statuses">, keptIds: readonly (string | undefined)[]): { id: string; name: string; count: number }[];
export function removedWithCards(statuses: readonly { id: string; name: string }[], items: readonly { statusId: string }[], keptIds: readonly (string | undefined)[]): { id: string; name: string; count: number }[];
export function removedWithCards(input: Pick<BoardDetail, "items" | "statuses"> | readonly { id: string; name: string }[], itemsOrKept: readonly { statusId: string }[] | readonly (string | undefined)[], ids?: readonly (string | undefined)[]): { id: string; name: string; count: number }[] {
  const board = "items" in input ? input : { statuses: input, items: itemsOrKept as readonly { statusId: string }[] };
  const keptIds = ids ?? itemsOrKept as readonly (string | undefined)[];
  const kept = new Set(keptIds.filter(Boolean));
  return board.statuses
    .filter((s) => !kept.has(s.id))
    .map((s) => ({ id: s.id, name: s.name, count: board.items.filter((i) => i.statusId === s.id).length }))
    .filter((s) => s.count > 0);
}
