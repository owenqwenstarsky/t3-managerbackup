import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { type BoardDetail, type BoardItem, type BoardItemDetail, type ItemPatch, type ModelCatalog } from "@t3m/boards-core";
import { isBoardsError, type BoardsClient, type StreamState } from "./client";
import { useApi, useBoardsClient } from "./context";
import { rollbackCard } from "@t3m/boards-core";

export const boardKey = (key: string) => ["board", key] as const;
export const itemKey = (id: string) => ["board-item", id] as const;

/**
 * The providers and models `env` offers, for the model pickers. A failure comes back as a catalog
 * with `error` (the pickers switch to typed fields), never as a query error.
 */
export function useModelCatalog(board: string, env: string | null | undefined) {
  const api = useApi();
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

/** A polling snapshot follows the same version rules as SSE, including cards that disappeared. */
export function applySnapshot(qc: QueryClient, key: string, next: BoardDetail): void {
  const previous = qc.getQueryData<BoardDetail>(boardKey(key));
  const ids = new Set(next.items.map((item) => item.id));
  qc.setQueryData<BoardDetail>(boardKey(key), {
    ...next,
    items: next.items.map((item) => {
      const before = previous?.items.find((i) => i.id === item.id);
      return before && before.version > item.version ? before : item;
    }),
  });
  // A missing card may be archived rather than deleted. Re-read it without dropping an open draft.
  for (const item of previous?.items ?? []) if (!ids.has(item.id)) void qc.invalidateQueries({ queryKey: itemKey(item.id) });
  for (const item of next.items) {
    const cached = qc.getQueryData<BoardItemDetail>(itemKey(item.id));
    if (cached && cached.version < item.version) void qc.invalidateQueries({ queryKey: itemKey(item.id) });
  }
}

export type { StreamState } from "./client";

/** A board, kept current by its event stream (reconnecting with backoff if it drops). */
export function useBoard(key: string | null) {
  const client = useBoardsClient();
  const api = useApi();
  const qc = useQueryClient();
  const query = useQuery({ queryKey: boardKey(key ?? ""), enabled: !!key, queryFn: () => api<BoardDetail>(`/boards/${encodeURIComponent(key!)}`) });
  const [stream, setStream] = useState<StreamState>("connecting");
  const loaded = !!query.data;
  useEffect(() => {
    if (!key || !loaded) return;
    return client.subscribe(key, (e) => {
      if (e.type === "snapshot") return applySnapshot(qc, key, e.board);
      if (e.type === "connection") return setStream(e.state);
      if (e.type === "reset") {
        void qc.invalidateQueries({ queryKey: boardKey(key) });
        void qc.invalidateQueries({ queryKey: ["board-item"] });
      } else if (e.type === "item") {
        const cached = qc.getQueryData<BoardItemDetail>(itemKey(e.item.id));
        const stale = !!cached && cached.version < e.item.version;
        applyItem(qc, key, e.item);
        if (stale) void qc.invalidateQueries({ queryKey: itemKey(e.item.id) });
      } else if (e.type === "item.deleted") applyItem(qc, key, { id: e.id, deleted: true });
      else void qc.invalidateQueries({ queryKey: boardKey(key) });
    }, qc.getQueryData<BoardDetail>(boardKey(key))?.seq);

  }, [key, loaded, qc, client]);
  return { ...query, stream };
}

/** The current card a 409 answer carries, if any. */
export function conflictItem(e: unknown): BoardItem | null {
  if (!isBoardsError(e) || e.status !== 409) return null;
  const item = (e.data as { item?: BoardItem } | undefined)?.item;
  return item && typeof item === "object" && typeof item.id === "string" ? item : null;
}

/** PATCHes a card, applying it to the cache first (and rolling back that card on failure). */
export async function patchItem(client: BoardsClient, qc: QueryClient, boardKeyStr: string, item: BoardItem, patch: ItemPatch, optimistic?: Partial<BoardItem>): Promise<BoardItem> {
  if (!client.capabilities.canWrite) throw new Error(client.capabilities.readOnlyReason ?? "Boards are read-only");
  const before = qc.getQueryData<BoardDetail>(boardKey(boardKeyStr))?.items.find((i) => i.id === item.id);
  if (optimistic) qc.setQueryData<BoardDetail>(boardKey(boardKeyStr), (b) => (b ? { ...b, items: b.items.map((i) => (i.id === item.id ? { ...i, ...optimistic } : i)) } : b));
  try {
    const next = await client.request<BoardItem>(`/boards/items/${item.id}`, { method: "PATCH", body: patch });
    applyItem(qc, boardKeyStr, next);
    return next;
  } catch (e) {
    if (before && optimistic) qc.setQueryData<BoardDetail>(boardKey(boardKeyStr), (b) => (b ? rollbackCard(b, before, optimistic) : b));
    // A conflict answer carries the current card: show it.
    const current = conflictItem(e);
    if (current) applyItem(qc, boardKeyStr, current);
    else if (isBoardsError(e) && e.status === 409) void qc.invalidateQueries({ queryKey: boardKey(boardKeyStr) });
    throw e;
  }
}

export { columnItems, matches, type BoardFilter } from "@t3m/boards-core";
export { PRIORITY_NAMES as PRIORITY_LABELS } from "@t3m/boards-core";

export function usePatchItem() {
  const client = useBoardsClient();
  return (qc: QueryClient, key: string, item: BoardItem, patch: ItemPatch, optimistic?: Partial<BoardItem>) => patchItem(client, qc, key, item, patch, optimistic);
}

export function useInbox(refetchInterval = 30_000) {
  const client = useBoardsClient();
  return useQuery({ queryKey: ["inbox"], queryFn: () => client.request<import("@t3m/boards-core").Inbox>("/me/inbox"), enabled: client.capabilities.inbox, refetchInterval });
}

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
