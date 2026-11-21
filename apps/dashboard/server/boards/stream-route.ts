import type { BoardStore } from "./store.js";
import type { BoardDeps } from "./rows.js";
import type { BoardsApiOptions } from "./routes.js";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { type AuthEnv } from "../auth.js";
import { allow, defineRoutes } from "../http/policy.js";
import { sseClosers } from "../runtime/shutdown.js";

export function registerBoardStream(api: Hono<AuthEnv>, store: BoardStore, deps: BoardDeps, opts: BoardsApiOptions): void {
  /** Live updates. Resumes from Last-Event-ID (or ?after=); sends `reset` when the client must refetch. */
  defineRoutes(api).get("/:key/stream", allow("user"), async (c) => {
    const boardId = await store.boardIdOf(c.req.param("key"));
    const raw = c.req.header("last-event-id") ?? c.req.query("after");
    const after = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : deps.streams.seq(boardId);
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let finish!: () => void;
      const closed = new Promise<void>((r) => (finish = r));
      const unregisterClose = sseClosers.register(() => { finish(); void stream.close().catch(() => undefined); });
      let chain = Promise.resolve();
      const write = (msg: { event: string; data: string; id?: string }) => {
        chain = chain.then(() => stream.writeSSE(msg)).catch(() => finish());
      };
      stream.onAbort(() => finish());
      const missed = deps.streams.since(boardId, after);
      if (missed === null) write({ event: "reset", data: "{}", id: String(deps.streams.seq(boardId)) });
      else for (const e of missed) write({ event: "board", data: JSON.stringify(e.event), id: String(e.seq) });
      const unsubscribe = deps.streams.subscribe(boardId, (e) => {
        write({ event: "board", data: JSON.stringify(e.event), id: String(e.seq) });
      });
      const ping = setInterval(() => {
        chain = chain.then(() => stream.write(": ping\n\n")).then(() => undefined).catch(() => finish());
      }, opts.pingMs ?? 20_000);
      const end = setTimeout(() => finish(), opts.streamMs ?? 10 * 60_000);
      try {
        await closed;
        await chain;
      } finally {
        unregisterClose();
        clearInterval(ping);
        clearTimeout(end);
        unsubscribe();
      }
    });
  });

}
