import { afterEach, describe, expect, it } from "vitest";
import { StreamLimitError, StreamRegistry, ThreadPoller, type OutEvent, type PageReader } from "../server/threadstream";
import type { ApiItem, ApiThread, ApiThreadPage } from "../server/shared/types";

const FAST = { activeMs: 5, idleMs: 5, maxBackoffMs: 20, maxFailures: 3, lingerMs: 20 };

/** A thread whose timeline the test changes; read() pages it like T3 does. */
class FakeThread {
  status = "running";
  items: ApiItem[] = [];
  reads: number[] = [];
  failWith: Error | null = null;
  pageSize = 100;

  add(text: string, status = "completed"): ApiItem {
    const i: ApiItem = { position: this.items.length, id: `i${this.items.length}`, runId: "r1", type: "assistant_message", status, title: null, text, textTruncated: false, updatedAt: String(Date.now() + Math.random()) };
    this.items.push(i);
    return i;
  }
  update(pos: number, over: Partial<ApiItem>): void {
    this.items[pos] = { ...this.items[pos], ...over, updatedAt: String(Date.now() + Math.random()) };
  }
  thread(): ApiThread {
    return {
      id: "t1", projectId: "p", title: "T", status: this.status, provider: null, model: null, runtimeMode: null, interactionMode: null, branch: null,
      worktreePath: null, latestRunId: "r1", activeRunId: null, pendingRequestCount: 0, itemCount: this.items.length, settled: false, archived: false, createdAt: "", updatedAt: "",
    };
  }
  read: PageReader = async (after) => {
    this.reads.push(after);
    if (this.failWith) throw this.failWith;
    const rest = this.items.filter((i) => i.position > after);
    const page = rest.slice(0, this.pageSize);
    const hasMore = rest.length > page.length;
    const result: ApiThreadPage = { thread: this.thread(), runs: [], items: page.map((i) => ({ ...i })), nextPosition: page.length ? page[page.length - 1].position : null, hasMore };
    return result;
  };
}

function collector() {
  const events: OutEvent[] = [];
  let closed = false;
  return {
    events,
    send: (e: OutEvent) => events.push(e),
    close: () => {
      closed = true;
    },
    get closed() {
      return closed;
    },
    added: () => events.filter((e) => e.event === "item.added").map((e) => (e.data as ApiItem).position),
  };
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const pollers: ThreadPoller[] = [];
afterEach(() => {
  for (const p of pollers.splice(0)) p.stop();
});
function poller(t: FakeThread, start: number, onIdle = () => undefined) {
  const p = new ThreadPoller(t.read, start, onIdle, FAST);
  pollers.push(p);
  return p;
}

describe("ThreadPoller", () => {
  it("sends a snapshot, then new items and appended text as deltas", async () => {
    const t = new FakeThread();
    t.add("old");
    const c = collector();
    poller(t, 0).subscribe(0, c.send, c.close);
    await until(() => c.events.some((e) => e.event === "thread"));
    expect(c.added()).toEqual([]);
    t.add("Hel", "running");
    await until(() => c.added().includes(1));
    t.update(1, { text: "Hello" });
    await until(() => c.events.some((e) => e.event === "item.updated"));
    expect(c.events.find((e) => e.event === "item.updated")).toMatchObject({ id: "1", data: { delta: "lo" } });
    t.update(1, { status: "completed" });
    await until(() => c.events.filter((e) => e.event === "item.updated").length === 2);
    // Once item 1 settled, reads start after it.
    t.reads.length = 0;
    await until(() => t.reads.length >= 2);
    expect(t.reads.every((r) => r === 1)).toBe(true);
  });

  it("replays from the start and pages through long timelines", async () => {
    const t = new FakeThread();
    t.pageSize = 2;
    for (let i = 0; i < 5; i++) t.add(`m${i}`);
    const c = collector();
    poller(t, -1).subscribe(-1, c.send, c.close);
    await until(() => c.added().length === 5);
    expect(c.added()).toEqual([0, 1, 2, 3, 4]);
  });

  it("gives a later subscriber with an earlier start the items it missed, without repeating them to others", async () => {
    const t = new FakeThread();
    for (let i = 0; i < 3; i++) t.add(`m${i}`);
    const a = collector();
    const p = poller(t, 2);
    p.subscribe(2, a.send, a.close);
    await until(() => a.events.some((e) => e.event === "thread"));
    t.add("m3");
    await until(() => a.added().includes(3));
    const b = collector();
    p.subscribe(0, b.send, b.close); // resume from Last-Event-ID 0
    await until(() => b.added().length === 3);
    expect(b.added()).toEqual([1, 2, 3]);
    t.add("m4");
    await until(() => a.added().includes(4) && b.added().includes(4));
    expect(a.added()).toEqual([3, 4]);
    expect(b.added()).toEqual([1, 2, 3, 4]);
  });

  it("closes subscribers with an error when the thread is gone", async () => {
    const t = new FakeThread();
    t.failWith = Object.assign(new Error("Thread t1 is no longer available."), { status: 404 });
    const c = collector();
    let idle = false;
    poller(t, 0, () => (idle = true)).subscribe(0, c.send, c.close);
    await until(() => c.closed);
    expect(c.events).toEqual([{ event: "error", data: { error: "Thread t1 is no longer available." } }]);
    expect(idle).toBe(true);
  });

  it("retries failed reads with backoff, then gives up", async () => {
    const t = new FakeThread();
    t.failWith = new Error("socket hang up");
    const c = collector();
    poller(t, 0).subscribe(0, c.send, c.close);
    await until(() => c.closed);
    expect(t.reads.length).toBe(3);
    expect(c.events[0]).toMatchObject({ event: "error", data: { error: expect.stringContaining("3 failed reads") } });
  });

  it("stops polling a while after the last subscriber leaves", async () => {
    const t = new FakeThread();
    let idle = false;
    const c = collector();
    const off = poller(t, 0, () => (idle = true)).subscribe(0, c.send, c.close);
    await until(() => t.reads.length > 0);
    off();
    await until(() => idle);
    const n = t.reads.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(t.reads.length).toBe(n);
  });
});

describe("StreamRegistry", () => {
  it("shares one poller per thread and enforces stream limits", async () => {
    const reg = new StreamRegistry({ perKey: 2, total: 3 }, FAST);
    const t = new FakeThread();
    const a = collector();
    const b = collector();
    const offA = reg.subscribe("dev", "t1", t.read, 0, a.send, a.close);
    const offB = reg.subscribe("dev", "t1", t.read, 0, b.send, b.close);
    expect(reg.pollerCount).toBe(1);
    const r1 = reg.acquire("k1");
    reg.acquire("k1");
    expect(() => reg.acquire("k1")).toThrow(StreamLimitError);
    reg.acquire("k2");
    expect(() => reg.acquire("k3")).toThrow(/Too many/);
    r1();
    r1(); // releasing twice is harmless
    expect(() => reg.acquire("k3")).not.toThrow();
    offA();
    offB();
    await until(() => reg.pollerCount === 0);
    reg.stopAll();
  });
});
