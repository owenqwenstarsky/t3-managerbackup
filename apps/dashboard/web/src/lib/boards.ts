import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { byRank, type BoardDetail, type BoardEvent, type BoardItem, type BoardItemDetail, type ItemPatch } from "../../../server/shared/boards";
import { ApiError, api } from "./api";

export const boardKey = (key: string) => ["board", key] as const;
export const itemKey = (id: string) => ["board-item", id] as const;

/** Colour tokens stored on statuses, options and labels → theme variables. */
export const COLOR_VARS: Record<string, string> = {
  gray: "var(--s-other)",
  blue: "var(--s1)",
  orange: "var(--s2)",
  teal: "var(--s3)",
  yellow: "var(--s4)",
  pink: "var(--s5)",
  green: "var(--s6)",
  purple: "var(--s7)",
  red: "var(--s8)",
};
export const COLOR_NAMES = Object.keys(COLOR_VARS);
export const colorVar = (c: string) => COLOR_VARS[c] ?? COLOR_VARS.gray;

/** Puts one card into a cached board (or removes it). */
export function applyItem(qc: QueryClient, key: string, item: BoardItem | { id: string; deleted: true }): void {
  qc.setQueryData<BoardDetail>(boardKey(key), (b) => {
    if (!b) return b;
    const rest = b.items.filter((i) => i.id !== item.id);
    if ("deleted" in item) return { ...b, items: rest };
    const prev = b.items.find((i) => i.id === item.id);
    // An older snapshot (an event that raced a mutation's answer) never replaces a newer one.
    if (prev && prev.version > item.version) return b;
    return { ...b, items: [...rest, item] };
  });
  if ("deleted" in item) qc.removeQueries({ queryKey: itemKey(item.id) });
  else
    qc.setQueryData<BoardItemDetail>(itemKey(item.id), (d) => {
      if (!d || d.version > item.version) return d;
      return { ...d, ...item };
    });
}

export type StreamState = "connecting" | "live" | "offline";

/** A board, kept current by its event stream. */
export function useBoard(key: string | null) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: boardKey(key ?? ""), enabled: !!key, queryFn: () => api<BoardDetail>(`/boards/${encodeURIComponent(key!)}`) });
  const [stream, setStream] = useState<StreamState>("connecting");
  const loaded = !!query.data;
  useEffect(() => {
    if (!key || !loaded) return;
    const seq = qc.getQueryData<BoardDetail>(boardKey(key))?.seq;
    const es = new EventSource(`/api/boards/${encodeURIComponent(key)}/stream${seq !== undefined ? `?after=${seq}` : ""}`);
    setStream("connecting");
    es.onopen = () => setStream("live");
    es.onerror = () => setStream(es.readyState === EventSource.CLOSED ? "offline" : "connecting");
    es.addEventListener("reset", () => void qc.invalidateQueries({ queryKey: boardKey(key) }));
    es.addEventListener("board", (msg) => {
      const e = JSON.parse((msg as MessageEvent<string>).data) as BoardEvent;
      if (e.type === "item") {
        applyItem(qc, key, e.item);
        // The open card panel shows activity, which the snapshot doesn't carry.
        void qc.invalidateQueries({ queryKey: itemKey(e.item.id) });
      } else if (e.type === "item.deleted") applyItem(qc, key, { id: e.id, deleted: true });
      else void qc.invalidateQueries({ queryKey: boardKey(key) });
    });
    return () => es.close();
  }, [key, loaded, qc]);
  return { ...query, stream };
}

/** PATCHes a card, applying it to the cache first (and rolling back on failure). */
export async function patchItem(qc: QueryClient, boardKeyStr: string, item: BoardItem, patch: ItemPatch, optimistic?: Partial<BoardItem>): Promise<BoardItem> {
  const before = qc.getQueryData<BoardDetail>(boardKey(boardKeyStr));
  if (optimistic) qc.setQueryData<BoardDetail>(boardKey(boardKeyStr), (b) => (b ? { ...b, items: b.items.map((i) => (i.id === item.id ? { ...i, ...optimistic } : i)) } : b));
  try {
    const next = await api<BoardItem>(`/boards/items/${item.id}`, { method: "PATCH", body: patch });
    applyItem(qc, boardKeyStr, next);
    return next;
  } catch (e) {
    if (before && optimistic) qc.setQueryData(boardKey(boardKeyStr), before);
    // A conflict answer carries the current card: show it.
    if (e instanceof ApiError && e.status === 409) void qc.invalidateQueries({ queryKey: boardKey(boardKeyStr) });
    throw e;
  }
}

export function columnItems(items: BoardItem[], statusId: string): BoardItem[] {
  return items.filter((i) => i.statusId === statusId).sort(byRank);
}

// --- filters (kept in the URL) -------------------------------------------------------

export interface BoardFilter {
  q: string;
  assignee: string;
  label: string;
  priority: string;
}

export function matches(item: BoardItem, f: BoardFilter, meId: string): boolean {
  if (f.q) {
    const q = f.q.toLowerCase();
    const hay = `${item.ref} ${item.title} ${item.labels.join(" ")} ${item.repo ?? ""}`.toLowerCase();
    if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
  }
  if (f.assignee === "me" && item.assigneeId !== meId) return false;
  if (f.assignee === "none" && item.assigneeId) return false;
  if (f.assignee && !["me", "none"].includes(f.assignee) && item.assigneeId !== f.assignee) return false;
  if (f.label && !item.labels.includes(f.label)) return false;
  if (f.priority && item.priority !== f.priority) return false;
  return true;
}

export const PRIORITY_LABELS: Record<string, string> = { none: "No priority", low: "Low", medium: "Medium", high: "High", urgent: "Urgent" };

/** Remembers a per-viewer setting (column visibility, view) in localStorage when it's available. */
export function useLocalSetting<T>(name: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(name);
      return raw ? (JSON.parse(raw) as T) : initial;
    } catch {
      return initial;
    }
  });
  return [
    v,
    (next: T) => {
      setV(next);
      try {
        localStorage.setItem(name, JSON.stringify(next));
      } catch {
        // storage unavailable
      }
    },
  ];
}
