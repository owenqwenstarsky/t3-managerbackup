import { afterEach, describe, expect, it, vi } from "vitest";
import { subscribeBoard } from "../web/src/lib/boardsClient";

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, (event: unknown) => void>();
  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
  addEventListener(name: string, fn: (event: unknown) => void) { this.listeners.set(name, fn); }
  close() { this.readyState = FakeEventSource.CLOSED; }
  open() { this.readyState = 1; this.onopen?.(); }
  fail() { this.readyState = FakeEventSource.CLOSED; this.onerror?.(); }
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); FakeEventSource.instances = []; });
function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  const events = vi.fn();
  const stop = subscribeBoard("TM", events, 12);
  return { events, stop };
}

describe("dashboard board SSE", () => {
  it("resumes from the last delivered sequence, refreshes after reconnect, and cancels on unmount", () => {
    const { events, stop } = setup();
    const first = FakeEventSource.instances[0]!;
    expect(first.url).toBe("/api/boards/TM/stream?after=12");
    first.open();
    first.listeners.get("board")!({ lastEventId: "13", data: JSON.stringify({ type: "board" }) });
    first.fail();
    expect(events).toHaveBeenCalledWith({ type: "connection", state: "offline" });
    vi.advanceTimersByTime(1_000);
    const second = FakeEventSource.instances[1]!;
    expect(second.url).toBe("/api/boards/TM/stream?after=13");
    second.open();
    expect(events).toHaveBeenCalledWith({ type: "reset" });
    stop();
    vi.advanceTimersByTime(30_000);
    expect(second.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.instances).toHaveLength(2);
    events.mockClear();
    second.listeners.get("board")!({ lastEventId: "14", data: JSON.stringify({ type: "board" }) });
    expect(events).not.toHaveBeenCalled();
  });
  it("lets EventSource reconnect itself until it is closed, and handles a replay reset", () => {
    const { events, stop } = setup();
    const first = FakeEventSource.instances[0]!;
    first.onerror?.();
    vi.advanceTimersByTime(30_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    first.listeners.get("reset")!({});
    expect(events).toHaveBeenCalledWith({ type: "reset" });
    stop();
  });
});
