import { describe, expect, it } from "vitest";
import { diffLines } from "../web/src/lib/plandiff";

describe("plan diff", () => {
  it("marks added, removed and unchanged lines in order", () => {
    expect(diffLines("a\nb\nc", "a\nx\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "x" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
    expect(diffLines("same", "same")).toEqual([{ kind: "same", text: "same" }]);
  });
  it("falls back to remove-all/add-all for huge inputs", () => {
    const big = Array.from({ length: 2100 }, (_, i) => `line ${i}`).join("\n");
    const out = diffLines(big, `${big}\nmore`);
    expect(out.filter((l) => l.kind === "del")).toHaveLength(2100);
  });
});
