import { describe, expect, it } from "vitest";
import type { BoardDetail, BoardItem } from "../server/shared/boards";
import { activityValue, boardParamsPatch, compareSortValues, reconnectDelay, removedWithCards, rollbackCard, type SortValue } from "../web/src/lib/boardlogic";

const item = (id: string, over: Partial<BoardItem> = {}): BoardItem => ({
  id,
  boardId: "b",
  ref: `T-${id}`,
  number: 1,
  title: id,
  statusId: "todo",
  assigneeId: null,
  priority: "none",
  labels: [],
  repo: null,
  rank: "M",
  custom: {},
  version: 1,
  contentVersion: 0,
  createdBy: null,
  createdAt: "",
  updatedAt: "",
  closedAt: null,
  plan: { state: "none", version: 0, updatedAt: null, stale: false },
  links: [],
  warnings: [],
  ...over,
});

const board = (items: BoardItem[]): BoardDetail => ({
  id: "b",
  key: "T",
  title: "T",
  description: "",
  automation: { runToInProgress: true, prToReview: true, mergedToDone: true, closedToInProgress: true, settledToDone: false },
  statuses: [
    { id: "todo", name: "Todo", color: "gray", category: "todo", position: 0 },
    { id: "doing", name: "Doing", color: "blue", category: "in_progress", position: 1 },
    { id: "done", name: "Done", color: "green", category: "done", position: 2 },
  ],
  fields: [{ id: "f1", name: "Size", kind: "select", options: [{ id: "o1", name: "Large", color: "red" }], position: 0 }],
  items,
  users: [],
  seq: 0,
});

describe("compareSortValues", () => {
  const sort = (vals: SortValue[], dir: 1 | -1) => [...vals].sort((a, b) => compareSortValues(a, b, dir));
  it("sorts numbers numerically and puts empty cells last in both directions", () => {
    expect(sort([3, null, 10, 1, null], 1)).toEqual([1, 3, 10, null, null]);
    expect(sort([3, null, 10, 1, null], -1)).toEqual([10, 3, 1, null, null]);
  });
  it("sorts strings and reports ties as 0", () => {
    expect(sort(["b", null, "a"], 1)).toEqual(["a", "b", null]);
    expect(compareSortValues("a", "a", -1)).toBe(0);
    expect(compareSortValues(null, null, 1)).toBe(0);
  });
});

describe("rollbackCard", () => {
  it("restores only the moved card's optimistic fields and leaves other cards alone", () => {
    const before = item("a", { statusId: "todo", rank: "M", title: "old" });
    const other = item("b", { title: "changed by someone" });
    const now = board([{ ...before, statusId: "done", rank: "A", title: "edited meanwhile" }, other]);
    const out = rollbackCard(now, before, { statusId: "done", rank: "A" });
    const a = out.items.find((i) => i.id === "a")!;
    expect(a.statusId).toBe("todo");
    expect(a.rank).toBe("M");
    expect(a.title).toBe("edited meanwhile");
    expect(out.items.find((i) => i.id === "b")).toBe(other);
  });
  it("keeps a newer copy of the card that an event already brought", () => {
    const before = item("a", { version: 1 });
    const now = board([item("a", { version: 2, statusId: "doing" })]);
    expect(rollbackCard(now, before, { statusId: "done" })).toBe(now);
  });
});

describe("activityValue", () => {
  const b = board([]);
  it("names priorities and select options", () => {
    expect(activityValue(b, "priority", "urgent")).toBe("Urgent");
    expect(activityValue(b, "Size", "o1")).toBe("Large");
    expect(activityValue(b, "Size", "gone")).toBe("a removed option");
  });
  it("shows empty values as nothing and lists arrays", () => {
    expect(activityValue(b, "labels", [])).toBe("nothing");
    expect(activityValue(b, "labels", ["a", "b"])).toBe("a, b");
    expect(activityValue(b, "title", null)).toBe("nothing");
    expect(activityValue(b, "title", "Hello")).toBe("Hello");
  });
});

describe("board params", () => {
  it("clears every board param when opening another board", () => {
    expect(boardParamsPatch({ b: "NEW" })).toEqual({ b: "NEW", item: undefined, view: undefined, q: undefined, assignee: undefined, label: undefined, priority: undefined });
    expect(Object.values(boardParamsPatch()).every((v) => v === undefined)).toBe(true);
  });
});

describe("reconnectDelay", () => {
  it("backs off from 1s to at most 30s", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });
});

describe("removedWithCards", () => {
  it("lists removed statuses that still hold cards", () => {
    const b = board([item("a", { statusId: "doing" }), item("b", { statusId: "doing" }), item("c", { statusId: "todo" })]);
    expect(removedWithCards(b, ["todo", "done"])).toEqual([{ id: "doing", name: "Doing", count: 2 }]);
    expect(removedWithCards(b, ["doing", "todo", undefined])).toEqual([]);
  });
});
