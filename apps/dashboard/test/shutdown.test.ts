import { afterEach, expect, it, vi } from "vitest";
import { createShutdown, StreamClosers } from "../server/runtime/shutdown";
import { StreamRegistry } from "../server/threadstream";

afterEach(() => vi.useRealTimers());
it("closes listeners, SSE and long-polls before draining workers and closing the DB", async () => {
  const steps: string[] = [];
  const closers = new StreamClosers();
  let sseResolved = false;
  const sse = new Promise<void>((resolve) => closers.register(() => { sseResolved = true; steps.push("sse"); resolve(); }));
  const shutdown = createShutdown({
    unready: () => { steps.push("unready"); },
    servers: [1, 2].map((n) => ({ close: (cb: () => void) => { steps.push(`close-${n}`); cb(); }, closeIdleConnections: () => { steps.push(`idle-${n}`); } })),
    closeStreams: () => closers.close(), releaseLocks: () => { steps.push("locks"); },
    supervisor: { stop: async () => { steps.push("workers"); }, drain: async () => { steps.push("final-drain"); } }, drainOperations: async () => { steps.push("operations"); },
    closeDb: async () => { expect(sseResolved).toBe(true); steps.push("db"); }, exit: (code) => { steps.push(`exit-${code}`); },
  });
  await Promise.all([shutdown(), shutdown(), sse]);
  expect(steps).toEqual(["unready", "close-1", "idle-1", "close-2", "idle-2", "sse", "locks", "workers", "operations", "final-drain", "db", "exit-0"]);
});
it("forces an unsuccessful exit after 30 seconds when work cannot drain", async () => {
  vi.useFakeTimers();
  const exit = vi.fn();
  const shutdown = createShutdown({ unready() {}, servers: [], closeStreams() {}, releaseLocks() {},
    supervisor: { stop: () => new Promise(() => {}) }, drainOperations: async () => {}, closeDb: vi.fn(), exit });
  void shutdown();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(exit).toHaveBeenCalledWith(1);
});
it("stopping thread pollers resolves every subscriber", () => {
  const registry = new StreamRegistry();
  const closed = vi.fn();
  registry.subscribe("env", "thread", async () => { throw new Error("not called"); }, 0, () => {}, closed);
  registry.stopAll();
  registry.stopAll();
  expect(closed).toHaveBeenCalledOnce();
  expect(registry.pollerCount).toBe(0);
});
