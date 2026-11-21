import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeSupervisor } from "../server/runtime/supervisor";
import { OperationTracker } from "../server/runtime/operations";

afterEach(() => vi.useRealTimers());
describe("runtime supervisor", () => {
  it("counts successful and failed ticks without overlapping work", async () => {
    vi.useFakeTimers();
    const supervisor = new RuntimeSupervisor();
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    supervisor.loop({ name: "fake", everyMs: 10, initialDelayMs: 0, run });
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);
    expect(supervisor.stats()).toMatchObject([{ name: "fake", runs: 1, running: true }]);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.stats()[0]).toMatchObject({ running: false, errors: 0, lastOk: Date.now() });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await supervisor.run("failing", async () => { throw new Error("broken"); });
    expect(supervisor.stats()[1]).toMatchObject({ runs: 1, errors: 1, lastError: "broken" });
    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
  it("aborts one shared signal, stops services, and drains promises", async () => {
    const supervisor = new RuntimeSupervisor();
    const stop = vi.fn();
    supervisor.service({ name: "service", start: () => undefined, stop });
    let finish!: () => void;
    supervisor.track(new Promise<void>((resolve) => { finish = resolve; }));
    let drained = false;
    const stopping = supervisor.stop().then(() => { drained = true; });
    await Promise.resolve();
    expect(supervisor.signal.aborted).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect(drained).toBe(false);
    finish();
    await stopping;
    expect(drained).toBe(true);
    expect(supervisor.stop()).toBe(supervisor.stop());
  });
  it("tracks operations and refuses new mutations once draining", async () => {
    const tracker = new OperationTracker();
    let finish!: () => void;
    const operation = tracker.track(() => new Promise<void>((resolve) => { finish = resolve; }));
    await Promise.resolve();
    const drain = tracker.drain();
    expect(tracker.size).toBe(1);
    await expect(tracker.track(async () => undefined)).rejects.toMatchObject({ status: 503 });
    finish();
    await Promise.all([operation, drain]);
    expect(tracker.size).toBe(0);
  });
});
