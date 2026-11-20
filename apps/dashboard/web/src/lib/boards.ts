import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { byRank, type BoardDetail, type BoardEvent, type BoardItem, type BoardItemDetail, type ItemPatch, type ModelCatalog } from "../../../server/shared/boards";
import { ApiError, api } from "./api";
import { PRIORITY_NAMES, reconnectDelay, rollbackCard } from "./boardlogic";

export const boardKey = (key: string) => ["board", key] as const;
export const itemKey = (id: string) => ["board-item", id] as const;

/**
 * The providers and models `env` offers, for the model pickers. A failure comes back as a catalog
 * with `error` (the pickers switch to typed fields), never as a query error.
 */
export function useModelCatalog(board: string, env: string | null | undefined) {
  return useQuery({
    queryKey: ["board-models", board, env],
    enabled: !!env,
    staleTime: 60_000,
    retry: false,
    queryFn: () =>
      api<ModelCatalog>(`/boards/${encodeURIComponent(board)}/models?env=${encodeURIComponent(env ?? "")}`).catch(
        (e: unknown): ModelCatalog => ({ providers: [], error: e instanceof Error ? e.message : String(e) }),
      ),
  });
}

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

/** A board, kept current by its event stream (reconnecting with backoff if it drops). */
export function useBoard(key: string | null) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: boardKey(key ?? ""), enabled: !!key, queryFn: () => api<BoardDetail>(`/boards/${encodeURIComponent(key!)}`) });
  const [stream, setStream] = useState<StreamState>("connecting");
  const loaded = !!query.data;
  useEffect(() => {
    if (!key || !loaded) return;
    let es: EventSource | null = null;
    let timer: number | undefined;
    let attempt = 0;
    let stopped = false;
    const connect = (reconnect: boolean) => {
      const seq = qc.getQueryData<BoardDetail>(boardKey(key))?.seq;
      const src = new EventSource(`/api/boards/${encodeURIComponent(key)}/stream${seq !== undefined ? `?after=${seq}` : ""}`);
      es = src;
      setStream("connecting");
      src.onopen = () => {
        setStream("live");
        attempt = 0;
        // Events may have been missed while the stream was closed: read the board again.
        if (reconnect) void qc.invalidateQueries({ queryKey: boardKey(key) });
        reconnect = false;
      };
      src.onerror = () => {
        if (src.readyState !== EventSource.CLOSED) return setStream("connecting");
        setStream("offline");
        src.close();
        if (stopped) return;
        timer = window.setTimeout(() => connect(true), reconnectDelay(attempt++));
      };
      src.addEventListener("reset", () => void qc.invalidateQueries({ queryKey: boardKey(key) }));
      src.addEventListener("board", (msg) => {
        const e = JSON.parse((msg as MessageEvent<string>).data) as BoardEvent;
        if (e.type === "item") {
          // The open card panel shows activity, which the snapshot doesn't carry: re-read it,
          // unless the panel already has this change (e.g. the answer to our own edit).
          const cached = qc.getQueryData<BoardItemDetail>(itemKey(e.item.id));
          const stale = !!cached && cached.version < e.item.version;
          applyItem(qc, key, e.item);
          if (stale) void qc.invalidateQueries({ queryKey: itemKey(e.item.id) });
        } else if (e.type === "item.deleted") applyItem(qc, key, { id: e.id, deleted: true });
        else void qc.invalidateQueries({ queryKey: boardKey(key) });
      });
    };
    connect(false);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      es?.close();
    };
  }, [key, loaded, qc]);
  return { ...query, stream };
}

/** The current card a 409 answer carries, if any. */
export function conflictItem(e: unknown): BoardItem | null {
  if (!(e instanceof ApiError) || e.status !== 409) return null;
  const item = (e.data as { item?: BoardItem } | undefined)?.item;
  return item && typeof item === "object" && typeof item.id === "string" ? item : null;
}

/** PATCHes a card, applying it to the cache first (and rolling back that card on failure). */
export async function patchItem(qc: QueryClient, boardKeyStr: string, item: BoardItem, patch: ItemPatch, optimistic?: Partial<BoardItem>): Promise<BoardItem> {
  const before = qc.getQueryData<BoardDetail>(boardKey(boardKeyStr))?.items.find((i) => i.id === item.id);
  if (optimistic) qc.setQueryData<BoardDetail>(boardKey(boardKeyStr), (b) => (b ? { ...b, items: b.items.map((i) => (i.id === item.id ? { ...i, ...optimistic } : i)) } : b));
  try {
    const next = await api<BoardItem>(`/boards/items/${item.id}`, { method: "PATCH", body: patch });
    applyItem(qc, boardKeyStr, next);
    return next;
  } catch (e) {
    if (before && optimistic) qc.setQueryData<BoardDetail>(boardKey(boardKeyStr), (b) => (b ? rollbackCard(b, before, optimistic) : b));
    // A conflict answer carries the current card: show it.
    const current = conflictItem(e);
    if (current) applyItem(qc, boardKeyStr, current);
    else if (e instanceof ApiError && e.status === 409) void qc.invalidateQueries({ queryKey: boardKey(boardKeyStr) });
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

export const PRIORITY_LABELS: Record<string, string> = PRIORITY_NAMES;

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
