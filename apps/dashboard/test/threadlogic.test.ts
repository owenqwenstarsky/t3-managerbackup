import { describe, expect, it } from "vitest";
import {
  diffThreadState,
  emptyStreamState,
  nextReadPosition,
  pruneStreamState,
  textDelta,
  threadUrl,
  titleFromMessage,
  toApiItem,
  toApiThread,
  type StreamState,
} from "../server/threadlogic";
import type { ApiItem, ApiRun, ApiThread } from "../server/shared/types";

const thread = (over: Partial<ApiThread> = {}): ApiThread => ({
  id: "t1",
  projectId: "p1",
  title: "Hello",
  status: "running",
  url: undefined,
  provider: "claudeAgent",
  model: "m",
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestRunId: "r1",
  activeRunId: "r1",
  pendingRequestCount: 0,
  itemCount: 1,
  settled: false,
  archived: false,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...over,
});
const item = (position: number, over: Partial<ApiItem> = {}): ApiItem => ({
  position,
  id: `i${position}`,
  runId: "r1",
  type: "assistant_message",
  status: "completed",
  title: null,
  text: `text ${position}`,
  textTruncated: false,
  updatedAt: `2026-01-01T00:00:0${position}Z`,
  ...over,
});
const run = (id: string, status: string, ordinal = 1): ApiRun => ({ id, ordinal, status, provider: null, model: null, requestedAt: null, startedAt: null, completedAt: null });

describe("DTOs", () => {
  it("rewrites T3 thread links to the hosted app", () => {
    expect(threadUrl("[x](t3-thread://v2/env-1/t-1)", "t-1")).toBe("https://app.t3.codes/threads/env-1/t-1");
    expect(threadUrl("https://app.t3.codes/threads/env-1/t-1", "t-1")).toBe("https://app.t3.codes/threads/env-1/t-1");
    expect(threadUrl("[x](t3-thread://v2/env-1/other)", "t-1")).toBeUndefined();
    expect(threadUrl(undefined, "t-1")).toBeUndefined();
  });

  it("maps T3 threads and items, defaulting missing fields", () => {
    const t = toApiThread({ threadId: "t", projectId: "p", title: "T", status: "idle", createdAt: "a", updatedAt: "b" });
    expect(t).toMatchObject({ id: "t", pendingRequestCount: 0, activeRunId: null, settled: false, url: undefined });
    expect(toApiItem({ position: 3, itemId: "x", type: "reasoning", status: "completed", updatedAt: "u", text: null })).toEqual({
      position: 3, id: "x", runId: null, type: "reasoning", status: "completed", title: null, text: "", textTruncated: false, updatedAt: "u",
    });
  });

  it("makes titles like the t3 CLI", () => {
    expect(titleFromMessage("  Fix the build\nmore detail")).toBe("Fix the build");
    const long = "a".repeat(100);
    const t = titleFromMessage(long);
    expect(t.length).toBe(80);
    expect(t.endsWith("…")).toBe(true);
  });

  it("computes text deltas only for appends", () => {
    expect(textDelta("Hel", "Hello")).toBe("lo");
    expect(textDelta("Hello", "Hello")).toBeUndefined();
    expect(textDelta("Hello", "Help")).toBeUndefined();
  });
});

describe("diffThreadState", () => {
  it("starts with a thread snapshot and every item, without replaying old runs", () => {
    const { events } = diffThreadState(emptyStreamState(), { thread: thread(), runs: [run("r0", "completed")], items: [item(0), item(1)] });
    expect(events.map((e) => e.event)).toEqual(["thread", "item.added", "item.added"]);
    expect(events[1]).toMatchObject({ id: "0" });
  });

  it("reports new items, appended text as a delta, replaced text in full, and status changes", () => {
    let s: StreamState = diffThreadState(emptyStreamState(), { thread: thread(), runs: [run("r1", "running")], items: [item(0, { status: "running", text: "Hel" }), item(1, { text: "abc", status: "running" })] }).state;
    const r = diffThreadState(s, {
      thread: thread(),
      runs: [run("r1", "running")],
      items: [item(0, { status: "running", text: "Hello", updatedAt: "x" }), item(1, { text: "xyz", status: "completed", updatedAt: "y" }), item(2)],
    });
    expect(r.events).toEqual([
      { event: "item.updated", id: "0", data: expect.objectContaining({ position: 0, delta: "lo", status: "running" }) },
      { event: "item.updated", id: "1", data: expect.objectContaining({ position: 1, text: "xyz", status: "completed" }) },
      { event: "item.added", id: "2", data: item(2) },
    ]);
    expect("text" in (r.events[0].data as object)).toBe(false);
    s = r.state;
    // Nothing changed: no events.
    expect(diffThreadState(s, { thread: thread(), runs: [run("r1", "running")], items: [item(2)] }).events).toEqual([]);
  });

  it("reports thread changes, runs starting and completing, and questions", () => {
    const s = diffThreadState(emptyStreamState(), { thread: thread({ status: "idle", activeRunId: null }), runs: [run("r1", "completed")], items: [] }).state;
    const r = diffThreadState(s, {
      thread: thread({ status: "waiting", activeRunId: "r2", pendingRequestCount: 1 }),
      runs: [run("r1", "completed"), run("r2", "running", 2)],
      items: [],
    });
    expect(r.events.map((e) => e.event)).toEqual(["thread", "run.started", "input.required"]);
    const done = diffThreadState(r.state, { thread: thread({ status: "completed", activeRunId: null, pendingRequestCount: 0 }), runs: [run("r2", "completed", 2)], items: [] });
    expect(done.events).toEqual([
      { event: "thread", data: expect.objectContaining({ status: "completed" }) },
      { event: "run.completed", data: { runId: "r2", status: "completed" } },
    ]);
  });

  it("reports a run that started and finished between polls", () => {
    const s = diffThreadState(emptyStreamState(), { thread: thread({ status: "idle" }), runs: [], items: [] }).state;
    const r = diffThreadState(s, { thread: thread({ status: "idle" }), runs: [run("r9", "failed")], items: [] });
    expect(r.events.map((e) => e.event)).toEqual(["run.started", "run.completed"]);
  });
});

describe("read window", () => {
  it("re-reads from the first unsettled item, else after the last one", () => {
    const s = diffThreadState(emptyStreamState(), { thread: thread(), runs: [], items: [item(4), item(5, { status: "running" }), item(6)] }).state;
    expect(nextReadPosition(s, 3)).toBe(4);
    const settled = diffThreadState(s, { thread: thread(), runs: [], items: [item(5)] }).state;
    expect(nextReadPosition(settled, 3)).toBe(6);
    expect(nextReadPosition(emptyStreamState(), 9)).toBe(9);
  });

  it("prunes settled items before the window only", () => {
    const s = diffThreadState(emptyStreamState(), { thread: thread(), runs: [], items: [item(0), item(1, { status: "running" }), item(2)] }).state;
    pruneStreamState(s, 2);
    expect([...s.items.keys()]).toEqual([1, 2]);
  });
});
