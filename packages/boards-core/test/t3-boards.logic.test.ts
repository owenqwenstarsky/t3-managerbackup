import { describe, expect, it } from "vitest";

import {
  activityText,
  activityValue,
  byRank,
  columnItems,
  compareSortValues,
  editVersion,
  effortChoices,
  implementModel,
  isBoardKey,
  isConflictMessage,
  labelColorName,
  latestPr,
  matches,
  modelChoices,
  modelProblem,
  offersFastMode,
  parseLabels,
  placeInColumn,
  planView,
  prNumber,
  rankBetween,
  providerChoices,
  removedWithCards,
  suggestKey,
  threadModelLabel,
  typedModel,
  withModel,
  withProvider,
} from "../src/index";

describe("boards logic", () => {
  it("reads PR numbers from Gitea and GitHub URLs with trailing paths", () => {
    expect(prNumber("https://git.example.com/o/r/pulls/44")).toBe("44");
    expect(prNumber("https://git.example.com/o/r/pulls/44/files")).toBe("44");
    expect(prNumber("https://github.com/o/r/pull/7#issuecomment-1")).toBe("7");
    expect(prNumber("https://github.com/o/r/pull/7/")).toBe("7");
    expect(prNumber("https://git.example.com/o/r/issues/3")).toBeNull();
    expect(prNumber(null)).toBeNull();
  });

  it("shows the newest PR that isn't closed", () => {
    const pr = (url: string, state: string) => ({ kind: "pull_request", url, state });
    const links = [
      { kind: "thread", url: null, state: "idle" },
      pr("a/1", "merged"),
      pr("a/2", "open"),
      pr("a/3", "closed"),
    ];
    expect(latestPr(links)?.url).toBe("a/2");
    expect(latestPr([pr("a/3", "closed")])).toBeNull();
  });

  it("says what each activity did, with from and to", () => {
    expect(activityText("status_change", { from: "Todo", to: "In review" })).toBe(
      "moved it from Todo to In review",
    );
    expect(activityText("field_change", { field: "priority", from: "none", to: "high" })).toBe(
      "set the priority to High",
    );
    expect(activityText("field_change", { field: "assignee", from: "Alice", to: null })).toBe(
      "unassigned it",
    );
    expect(
      activityText("link", { action: "added", kind: "pull_request", url: "https://x/pulls/1" }),
    ).toBe("linked PR https://x/pulls/1");
    expect(activityText("run", { mode: "plan", model: "claude-opus-5-5 · max" })).toBe(
      "started planning in a thread (claude-opus-5-5 · max)",
    );
    expect(activityText("implement", { version: 2, via: "T3 Code" })).toBe(
      "approved plan v2 in T3 Code",
    );
  });

  it("filters cards by text, assignee, label and priority", () => {
    const card = {
      ref: "T3M-4",
      title: "Fix the banner",
      labels: ["ui", "bug"],
      repo: "o/t3-manager",
      assigneeId: "u1",
      priority: "high",
    };
    const none = { q: "", assignee: "", label: "", priority: "" };
    expect(matches(card, none, null)).toBe(true);
    expect(matches(card, { ...none, q: "banner t3m-4" }, null)).toBe(true);
    expect(matches(card, { ...none, q: "t3-manager" }, null)).toBe(true);
    expect(matches(card, { ...none, q: "footer" }, null)).toBe(false);
    expect(matches(card, { ...none, assignee: "me" }, "u1")).toBe(true);
    expect(matches(card, { ...none, assignee: "me" }, null)).toBe(false);
    expect(matches(card, { ...none, assignee: "none" }, "u1")).toBe(false);
    expect(matches(card, { ...none, assignee: "u2" }, "u1")).toBe(false);
    expect(matches(card, { ...none, label: "ui", priority: "high" }, null)).toBe(true);
    expect(matches(card, { ...none, priority: "low" }, null)).toBe(false);
  });

  it("orders columns by rank and finds ranks between neighbours", () => {
    const a = rankBetween(null, null);
    const b = rankBetween(a, null);
    const mid = rankBetween(a, b);
    expect(a < mid && mid < b).toBe(true);
    expect(rankBetween(null, a) < a).toBe(true);
    expect(() => rankBetween(b, a)).toThrow();
    const items = [
      { id: "2", statusId: "s", rank: b, number: 2 },
      { id: "1", statusId: "s", rank: a, number: 1 },
      { id: "x", statusId: "t", rank: a, number: 3 },
      { id: "3", statusId: "s", rank: b, number: 1 },
    ];
    expect(columnItems(items, "s").map((i) => i.id)).toEqual(["1", "3", "2"]);
    expect(byRank(items[0]!, items[3]!)).toBeGreaterThan(0);
  });

  it("sorts empty table cells last in either direction", () => {
    expect(compareSortValues(1, 2, 1)).toBeLessThan(0);
    expect(compareSortValues(1, 2, -1)).toBeGreaterThan(0);
    expect(compareSortValues(null, 2, 1)).toBeGreaterThan(0);
    expect(compareSortValues(null, 2, -1)).toBeGreaterThan(0);
    expect(compareSortValues(null, null, 1)).toBe(0);
  });

  it("names option ids, priorities and lists in activity", () => {
    const fields = [{ name: "Area", kind: "select", options: [{ id: "o1", name: "Web" }] }];
    expect(activityValue(fields, "Area", "o1")).toBe("Web");
    expect(activityValue(fields, "Area", "gone")).toBe("a removed option");
    expect(activityValue(fields, "priority", "urgent")).toBe("Urgent");
    expect(activityValue(fields, "labels", [])).toBe("nothing");
    expect(activityValue(fields, "repo", null)).toBe("nothing");
  });

  it("suggests and checks board keys, and keeps label colours stable", () => {
    expect(suggestKey("T3 Manager")).toBe("TM");
    expect(suggestKey("bloxblast")).toBe("BLOX");
    expect(suggestKey("42")).toBe("");
    expect(isBoardKey("BLOX")).toBe(true);
    expect(isBoardKey("b1")).toBe(false);
    expect(labelColorName("bug")).toBe(labelColorName("bug"));
  });

  it("lists removed statuses that still have cards", () => {
    const statuses = [
      { id: "a", name: "Todo" },
      { id: "b", name: "Doing" },
      { id: "c", name: "Done" },
    ];
    const items = [{ statusId: "b" }, { statusId: "b" }, { statusId: "a" }];
    expect(removedWithCards(statuses, items, ["a", undefined])).toEqual([
      { id: "b", name: "Doing", count: 2 },
    ]);
  });

  it("shows a summary for a finished card instead of offering to plan it", () => {
    const thread = (state: string) => ({ kind: "thread", primary: true, state });
    const card = (plan: string, links: { kind: string; primary: boolean; state: string }[]) => ({
      plan: { state: plan },
      links,
    });
    expect(planView(card("none", [thread("settled")]), "done")).toBe("done");
    expect(planView(card("approved", []), "done")).toBe("done");
    expect(planView(card("none", [thread("idle")]), "done")).toBe("done");
    // Still working in a Done column (moved by hand): show the work.
    expect(planView(card("approved", [thread("running")]), "done")).toBe("plan");
    expect(planView(card("none", []), "todo")).toBe("start");
    expect(planView(card("none", [thread("running")]), "in_progress")).toBe("working");
    expect(planView(card("planning", [thread("running")]), "todo")).toBe("planning");
    expect(planView(card("ready", [thread("idle")]), "todo")).toBe("plan");
  });
  it("places a moved card between its new neighbours", () => {
    const col = [
      { id: "a", rank: "a" },
      { id: "x", rank: "b" },
      { id: "c", rank: "c" },
    ];
    const x = col[1]!;
    expect(placeInColumn(col, x, 1)).toMatchObject({ unchanged: true });
    const down = placeInColumn(col, x, 2);
    expect(down.move).toEqual({ afterId: "c" });
    expect(down.rank > "c").toBe(true);
    const up = placeInColumn(col, x, 0);
    expect(up.move).toEqual({ beforeId: "a" });
    expect(up.rank < "a").toBe(true);
    expect(placeInColumn([], { id: "n", rank: "m" }, 0)).toMatchObject({
      move: { afterId: null },
      unchanged: false,
    });
    expect(placeInColumn([{ id: "a", rank: "a" }], { id: "n", rank: "m" }, 1).move).toEqual({
      afterId: "a",
    });
  });

  it("reads conflicts and typed labels", () => {
    expect(isConflictMessage("Someone else changed T3M-4's title")).toBe(true);
    expect(isConflictMessage("Not found")).toBe(false);
    expect(parseLabels(" bug, ui ,bug,, ")).toEqual(["bug", "ui"]);
  });

  it("saves a field with the version its edit began from once someone else changed it", () => {
    const start = { value: "Old title", version: 3 };
    // Their title change: send 3, so the dashboard refuses (409) instead of overwriting it.
    expect(editVersion(start, { value: "Their title", version: 4 })).toBe(3);
    // Another field moved the version; this field is as the edit found it.
    expect(editVersion(start, { value: "Old title", version: 4 })).toBe(4);
    expect(editVersion(null, { value: "x", version: 5 })).toBe(5);
  });

  it("picks models from an environment's catalog, keeping only what each model offers", () => {
    const catalog = {
      providers: [
        {
          id: "claudeAgent",
          driverKind: "claudeAgent",
          label: "Claude",
          models: [
            {
              id: "opus",
              label: "Opus",
              efforts: ["low", "max"],
              effortDefault: "max",
              fastMode: true,
            },
            { id: "haiku", label: "Haiku", efforts: [], fastMode: false },
          ],
        },
        {
          id: "codex",
          driverKind: "codex",
          label: "Codex",
          unavailable: "Not signed in.",
          models: [],
        },
      ],
    };
    const opus = { provider: "claudeAgent", model: "opus", effort: "low", fastMode: true };
    expect(withProvider(catalog, "")).toBeNull();
    expect(withProvider(catalog, "claudeAgent")).toEqual({ ...opus, effort: "", fastMode: false });
    expect(withModel(catalog, opus, "haiku")).toEqual({
      ...opus,
      model: "haiku",
      effort: "",
      fastMode: false,
    });
    expect(
      providerChoices(catalog, { ...opus, provider: "gone" }, "Default").map((o) => o.label),
    ).toEqual(["Default", "Claude", "Codex (unavailable)", "gone (not listed)"]);
    expect(modelChoices(catalog, { ...opus, model: "old" }).at(-1)?.label).toBe("old (not listed)");
    expect(effortChoices(catalog, opus)?.map((o) => o.label)).toEqual([
      "Default (Max)",
      "Low",
      "Max",
    ]);
    expect(effortChoices(catalog, { ...opus, model: "haiku", effort: "" })).toBeNull();
    expect(offersFastMode(catalog, { ...opus, model: "haiku" })).toBe(false);
    // Without a catalog the fields are typed: both empty is the default.
    expect(typedModel(null, { provider: "codex" })).toEqual({
      provider: "codex",
      model: "",
      effort: "",
      fastMode: false,
    });
    expect(modelProblem(typedModel(null, { provider: "codex" }))).toBe("Pick a model");
    expect(
      typedModel({ provider: "codex", model: "", effort: "", fastMode: false }, { provider: "" }),
    ).toBeNull();
    expect(threadModelLabel({ ...opus, effort: "max" })).toBe("opus · max · fast");
    expect(threadModelLabel(null)).toBe("Environment default");
    // Implement uses what the thread was started with; older threads take the board's default.
    expect(
      implementModel({ plan: opus, implement: null }, { plan: null, implement: opus }),
    ).toBeNull();
    expect(implementModel(undefined, { plan: null, implement: opus })).toEqual(opus);
  });
});
