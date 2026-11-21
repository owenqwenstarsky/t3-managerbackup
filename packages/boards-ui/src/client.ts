import type { BoardDetail, BoardEvent, BoardUser } from "@t3m/boards-core";

export interface BoardEnvironment { name: string; dockerState: string }
export interface BoardsRequest { method?: string; body?: unknown }
export type StreamState = "connecting" | "live" | "offline";
export type BoardsUpdate = BoardEvent | { type: "snapshot"; board: BoardDetail } | { type: "reset" } | { type: "connection"; state: StreamState };
export interface BoardsClient {
  /** Cache identity: include the account and environment so their data never crosses. */
  scope: string;
  viewer: BoardUser & { role: "admin" | "user" };
  capabilities: { canWrite: boolean; canAdmin: boolean; refine: boolean; inbox: boolean; readOnlyReason?: string };
  /**
   * Dashboard-relative routes, including /boards/*, /envs and /me/inbox. Hosts map these
   * to fixed HTTP or IPC operations. Content edits carry contentVersion (or version);
   * a 409 throws BoardsError with the current card in data.item.
   */
  request: <T>(path: string, init?: BoardsRequest) => Promise<T>;
  subscribe: (boardKey: string, onEvent: (event: BoardsUpdate) => void, after?: number) => () => void;
}

export class BoardsError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly data?: unknown) { super(message); }
}

/** Structural so the dashboard's existing ApiError and IPC errors keep their status/data. */
export function isBoardsError(error: unknown): error is BoardsError {
  return error instanceof Error && "status" in error && typeof error.status === "number";
}
