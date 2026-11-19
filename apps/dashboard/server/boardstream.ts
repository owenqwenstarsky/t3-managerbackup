/**
 * Live board updates: in-process pub/sub, one sequence per board. There is one
 * dashboard process, so no LISTEN/NOTIFY is needed. Each board keeps its last
 * events so a reconnecting client (Last-Event-ID) gets what it missed; one that
 * fell further behind is told to refetch.
 */
import type { BoardEvent } from "./shared/boards.js";

const KEEP = 500;

export interface StreamedEvent {
  seq: number;
  event: BoardEvent;
}

type Listener = (e: StreamedEvent) => void;

interface Channel {
  seq: number;
  recent: StreamedEvent[];
  listeners: Set<Listener>;
}

export class BoardStreams {
  private readonly channels = new Map<string, Channel>();

  private channel(boardId: string): Channel {
    let ch = this.channels.get(boardId);
    if (!ch) {
      // Sequences start from the clock so a dashboard restart never reuses an id a client still holds.
      ch = { seq: Date.now(), recent: [], listeners: new Set() };
      this.channels.set(boardId, ch);
    }
    return ch;
  }

  seq(boardId: string): number {
    return this.channel(boardId).seq;
  }

  publish(boardId: string, event: BoardEvent): void {
    const ch = this.channel(boardId);
    const e = { seq: ++ch.seq, event };
    ch.recent.push(e);
    if (ch.recent.length > KEEP) ch.recent.splice(0, ch.recent.length - KEEP);
    for (const l of ch.listeners) {
      try {
        l(e);
      } catch {
        // a broken subscriber must not stop the others
      }
    }
  }

  /**
   * Events after `after`, or null when they're no longer kept (the client must refetch).
   * An `after` from the future (another dashboard run) also means refetch.
   */
  since(boardId: string, after: number): StreamedEvent[] | null {
    const ch = this.channel(boardId);
    if (after > ch.seq) return null;
    if (after === ch.seq) return [];
    const first = ch.recent[0];
    if (!first || first.seq > after + 1) return null;
    return ch.recent.filter((e) => e.seq > after);
  }

  subscribe(boardId: string, fn: Listener): () => void {
    const ch = this.channel(boardId);
    ch.listeners.add(fn);
    return () => ch.listeners.delete(fn);
  }

  listenerCount(boardId: string): number {
    return this.channels.get(boardId)?.listeners.size ?? 0;
  }
}

export const boardStreams = new BoardStreams();
