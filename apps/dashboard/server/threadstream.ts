import type { RuntimeSupervisor } from "./runtime/supervisor.js";
/**
 * Live thread events for the developer API's SSE endpoint.
 *
 * One poller per (environment, thread) reads the thread's timeline from T3
 * and publishes each read to its subscribers. Every subscriber keeps its own
 * state and diffs each read against it (diffThreadState), so subscribers that
 * joined at different positions each get exactly the events they're missing.
 */
import {
  ACTIVE_STATUSES,
  diffThreadState,
  emptyStreamState,
  nextReadPosition,
  pruneStreamState,
  type StreamEvent,
  type StreamState,
} from "./threadlogic.js";
import type { ApiItem, ApiThreadPage } from "./shared/types.js";

/** Reads one page of the activity timeline after `after` (exclusive; -1 = from the start). */
export type PageReader = (after: number, signal: AbortSignal) => Promise<ApiThreadPage>;

export type OutEvent = StreamEvent | { event: "error"; data: { error: string } };

export interface PollerTiming {
  activeMs: number;
  idleMs: number;
  maxBackoffMs: number;
  maxFailures: number;
  lingerMs: number;
}

export const DEFAULT_TIMING: PollerTiming = { activeMs: 750, idleMs: 4000, maxBackoffMs: 30_000, maxFailures: 5, lingerMs: 30_000 };
const MAX_PAGES_PER_TICK = 20;

interface Subscriber {
  start: number;
  /** Highest position this subscriber has been sent (for pruned items). */
  maxSeen: number;
  state: StreamState;
  send: (e: OutEvent) => void;
  close: () => void;
}

export class ThreadPoller {
  private readonly subs = new Set<Subscriber>();
  private state: StreamState = emptyStreamState();
  /** Highest position read so far. */
  private watermark: number;
  /** A new subscriber needs items from this position on (one full re-read). */
  private backfillAfter: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private linger: NodeJS.Timeout | null = null;
  private abort = new AbortController();
  private running = false;
  private failures = 0;
  private stopped = false;

  constructor(
    private readonly read: PageReader,
    startAfter: number,
    private readonly onIdle: () => void,
    private readonly timing: PollerTiming = DEFAULT_TIMING,
    private readonly supervisor?: RuntimeSupervisor,
  ) {
    this.watermark = startAfter;
  }

  private pending: Promise<void> = Promise.resolve();

  get subscriberCount(): number {
    return this.subs.size;
  }

  /** Adds a subscriber that wants items after `start`. Returns an unsubscribe function. */
  subscribe(start: number, send: (e: OutEvent) => void, close: () => void): () => void {
    const sub: Subscriber = { start, maxSeen: start, state: emptyStreamState(), send, close };
    this.subs.add(sub);
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    if (start < this.watermark) this.backfillAfter = Math.min(this.backfillAfter ?? Infinity, start);
    this.schedule(0);
    return () => this.unsubscribe(sub);
  }

  stop(): Promise<void> {
    if (this.stopped) return this.pending;
    this.stopped = true;
    for (const sub of this.subs) sub.close();
    this.subs.clear();
    this.abort.abort();
    if (this.timer) clearTimeout(this.timer);
    if (this.linger) clearTimeout(this.linger);
    return this.pending;
  }

  private unsubscribe(sub: Subscriber): void {
    if (!this.subs.delete(sub) || this.subs.size > 0 || this.stopped) return;
    this.linger = setTimeout(() => {
      if (this.subs.size === 0) {
        this.stop();
        this.onIdle();
      }
    }, this.timing.lingerMs);
  }

  private schedule(ms: number): void {
    if (this.stopped || this.subs.size === 0) return;
    if (this.running) {
      // A tick is in flight: it reschedules itself; a backfill waits for the next one.
      if (ms === 0 && this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.pending = this.tick();
      if (this.supervisor) this.supervisor.track(this.pending);
    }, ms);
  }

  private async tick(): Promise<void> {
    this.timer = null;
    if (this.stopped || this.subs.size === 0) return;
    this.running = true;
    let delay = this.timing.idleMs;
    try {
      const backfill = this.backfillAfter;
      this.backfillAfter = null;
      const after = backfill !== null ? Math.min(backfill, nextReadPosition(this.state, this.watermark)) : nextReadPosition(this.state, this.watermark);
      // Subscribers that join during the read get the next (backfill) tick, in order.
      const subs = [...this.subs];
      const read = await this.readFrom(after);
      this.failures = 0;
      for (const i of read.items) if (i.position > this.watermark) this.watermark = i.position;
      this.state = diffThreadState(this.state, read).state;
      for (const sub of subs) if (this.subs.has(sub)) this.publish(sub, read);
      const keepFrom = nextReadPosition(this.state, this.watermark) + 1;
      pruneStreamState(this.state, keepFrom);
      for (const sub of this.subs) pruneStreamState(sub.state, keepFrom);
      delay = ACTIVE_STATUSES.has(read.thread.status) ? this.timing.activeMs : this.timing.idleMs;
    } catch (e) {
      if (this.stopped) return;
      this.failures++;
      const message = (e as Error).message || "T3 Code did not answer";
      const status = (e as { status?: number }).status;
      if (status === 404 || this.failures >= this.timing.maxFailures) {
        this.fail(status === 404 ? message : `Stream stopped after ${this.failures} failed reads: ${message}`);
        return;
      }
      delay = Math.min(this.timing.activeMs * 2 ** this.failures, this.timing.maxBackoffMs);
    } finally {
      this.running = false;
    }
    this.schedule(this.backfillAfter !== null ? 0 : delay);
  }

  /** Reads every page after `after`. */
  private async readFrom(after: number): Promise<{ thread: ApiThreadPage["thread"]; runs: ApiThreadPage["runs"]; items: ApiItem[] }> {
    const items: ApiItem[] = [];
    let page = await this.read(after, this.abort.signal);
    items.push(...page.items);
    for (let n = 1; page.hasMore && page.nextPosition !== null && n < MAX_PAGES_PER_TICK; n++) {
      page = await this.read(page.nextPosition, this.abort.signal);
      items.push(...page.items);
    }
    return { thread: page.thread, runs: page.runs, items };
  }

  private publish(sub: Subscriber, read: { thread: ApiThreadPage["thread"]; runs: ApiThreadPage["runs"]; items: ApiItem[] }): void {
    // Skip items before its start, and settled items it was already sent and has since pruned.
    const items = read.items.filter((i) => i.position > sub.start && (sub.state.items.has(i.position) || i.position > sub.maxSeen));
    const { events, state } = diffThreadState(sub.state, { thread: read.thread, runs: read.runs, items });
    sub.state = state;
    for (const i of items) if (i.position > sub.maxSeen) sub.maxSeen = i.position;
    for (const e of events) sub.send(e);
  }

  private fail(error: string): void {
    for (const sub of this.subs) {
      sub.send({ event: "error", data: { error } });
      sub.close();
    }
    this.subs.clear();
    this.stop();
    this.onIdle();
  }
}

/** Open-stream limits. */
export const STREAM_LIMITS = { perKey: 10, total: 100 };

export class StreamLimitError extends Error {}

/** Pollers by (env, thread), shared by every subscriber, with open-stream limits. */
export class StreamRegistry {
  private readonly pollers = new Map<string, ThreadPoller>();
  private readonly openByKey = new Map<string, number>();
  private open = 0;
  private stopping?: Promise<void>;

  constructor(
    private readonly limits = STREAM_LIMITS,
    private readonly timing: PollerTiming = DEFAULT_TIMING,
    private readonly supervisor?: RuntimeSupervisor,
  ) {}

  /** Reserves a stream slot for `keyId`; call the returned release() when it closes. */
  acquire(keyId: string): () => void {
    if (this.stopping) throw new StreamLimitError("Server is shutting down");
    const mine = this.openByKey.get(keyId) ?? 0;
    if (mine >= this.limits.perKey) throw new StreamLimitError(`This key already has ${mine} open streams (at most ${this.limits.perKey}).`);
    if (this.open >= this.limits.total) throw new StreamLimitError("Too many open streams. Try again later.");
    this.openByKey.set(keyId, mine + 1);
    this.open++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.open--;
      const n = (this.openByKey.get(keyId) ?? 1) - 1;
      if (n <= 0) this.openByKey.delete(keyId);
      else this.openByKey.set(keyId, n);
    };
  }

  subscribe(env: string, threadId: string, read: PageReader, start: number, send: (e: OutEvent) => void, close: () => void): () => void {
    if (this.stopping) { close(); return () => undefined; }
    const key = `${env}\u0000${threadId}`;
    let poller = this.pollers.get(key);
    if (!poller) {
      const p = new ThreadPoller(read, start, () => {
        if (this.pollers.get(key) === p) this.pollers.delete(key);
      }, this.timing, this.supervisor);
      poller = p;
      this.pollers.set(key, p);
    }
    return poller.subscribe(start, send, close);
  }

  get connectionCount(): number { return this.open; }

  get pollerCount(): number {
    return this.pollers.size;
  }

  /** Stops every poller (tests, shutdown). */
  stopAll(): Promise<void> {
    if (this.stopping) return this.stopping;
    const work = [...this.pollers.values()].map((p) => p.stop());
    this.pollers.clear();
    return this.stopping = Promise.all(work).then(() => undefined);
  }
}
