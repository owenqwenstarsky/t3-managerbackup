import { useMemo } from "react";
import { reconnectDelay, type BoardEvent } from "@t3m/boards-core";
import type { BoardsClient } from "@t3m/boards-ui";
import { api } from "./api";
import { useMe } from "./session";

/** Cookie-authenticated dashboard transport. EventSource preserves Last-Event-ID on reconnect. */
export function useBoardsClient(): BoardsClient {
  const me = useMe();
  return useMemo(() => ({
    scope: `dashboard:${me.id}`,
    viewer: me,
    capabilities: { canWrite: true, canAdmin: me.role === "admin", refine: true, inbox: true },
    request: api,
    subscribe: subscribeBoard,
  }), [me]);
}

export const subscribeBoard: BoardsClient["subscribe"] = (key, onEvent, after) => {
      let es: EventSource | undefined;
      let timer: number | undefined;
      let attempt = 0;
      let stopped = false;
      let cursor = after;
      let opened = false;
      const connect = () => {
        if (stopped) return;
        onEvent({ type: "connection", state: "connecting" });
        const src = new EventSource(`/api/boards/${encodeURIComponent(key)}/stream${cursor !== undefined ? `?after=${cursor}` : ""}`);
        es = src;
        src.onopen = () => {
          if (stopped) return;
          attempt = 0;
          onEvent({ type: "connection", state: "live" });
          if (opened) onEvent({ type: "reset" });
          opened = true;
        };
        src.onerror = () => {
          if (stopped) return;
          if (src.readyState !== EventSource.CLOSED) return onEvent({ type: "connection", state: "connecting" });
          onEvent({ type: "connection", state: "offline" });
          src.close();
          if (!stopped) timer = window.setTimeout(connect, reconnectDelay(attempt++));
        };
        src.addEventListener("reset", () => { if (!stopped) onEvent({ type: "reset" }); });
        src.addEventListener("board", (msg) => {
          if (stopped) return;
          const event = msg as MessageEvent<string>;
          const seq = Number(event.lastEventId);
          if (Number.isFinite(seq) && event.lastEventId) cursor = seq;
          onEvent(JSON.parse(event.data) as BoardEvent);
        });
      };
      connect();
      return () => { stopped = true; window.clearTimeout(timer); es?.close(); };
};
