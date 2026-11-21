import { describe, expect, it } from "vitest";
import { groupInbox, type InboxRow } from "../server/inbox";

const row = (id: string, over: Partial<InboxRow> = {}): InboxRow => ({
  id,
  ref: `TM-${id}`,
  title: `Card ${id}`,
  status: "In progress",
  category: "in_progress",
  plan_state: "none",
  updated_at: 0,
  verdict: null,
  review_state: null,
  blocked: 0,
  ...over,
});

describe("inbox groups", () => {
  it("lists each card once, in the first group that applies", () => {
    const g = groupInbox([
      row("1", { plan_state: "ready" }),
      row("2", { verdict: "needs-human" }),
      row("3", { plan_state: "ready", verdict: "needs-human" }),
      row("4", { review_state: "stopped", verdict: "changes-requested" }),
      row("5"),
    ]);
    expect(g.planReady.map((c) => c.id)).toEqual(["1", "3"]);
    expect(g.needsHuman.map((c) => c.id)).toEqual(["2", "4"]);
    expect(g.mine.map((c) => c.id)).toEqual(["5"]);
  });

  it("says why each of the person's other cards is there", () => {
    const g = groupInbox([row("1", { blocked: 2 }), row("2", { category: "review" }), row("3"), row("4", { category: "todo" }), row("5", { verdict: "changes-requested", review_state: "auditing" })]);
    expect(g.mine.map((c) => c.why)).toEqual(["Blocked by 2 cards", "In review", "In progress", "To do", "In progress"]);
  });
});
