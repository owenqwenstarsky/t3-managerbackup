import { describe, expect, it } from "vitest";
import { validRepoGlobs } from "../server/git.js";
import { describeGlobs, formatRepoGlobs, parseRepoGlobs, repoGlobProblem, sameGlobs } from "../web/src/pages/settings/git/globs.js";

describe("repository access patterns", () => {
  it("accepts the shapes the server accepts", () => {
    for (const g of ["*", "owner/*", "owner/repo", "bloxblast/t3-manager", "a.b_c-d/x.y"]) expect(repoGlobProblem(g)).toBeNull();
  });

  it("explains each kind of bad pattern", () => {
    expect(repoGlobProblem("Owner/Repo")).toMatch(/lowercase \(owner\/repo\)/);
    expect(repoGlobProblem("owner")).toMatch(/owner\/repo/);
    expect(repoGlobProblem("a/b/c")).toMatch(/owner\/repo/);
    expect(repoGlobProblem("*/repo")).toMatch(/owner can't be a wildcard/);
    expect(repoGlobProblem("own er/repo")).not.toBeNull();
    expect(repoGlobProblem("owner/re*")).toMatch(/repository/);
    expect(repoGlobProblem("../repo")).not.toBeNull();
    expect(repoGlobProblem("owner/..")).not.toBeNull();
  });

  it("agrees with the server's validator", () => {
    const samples = ["*", "owner/*", "owner/repo", "Owner/repo", "owner", "*/x", "a/b/c", "a/re*", "../x", "a/..", "a..b/c", "x/"];
    for (const g of samples) expect(repoGlobProblem(g) === null, g).toBe(validRepoGlobs([g]));
  });

  it("splits lines, commas and spaces, drops blanks and duplicates", () => {
    expect(parseRepoGlobs("owner/*\n\n  a/b, c/d owner/*\n")).toEqual({ globs: ["owner/*", "a/b", "c/d"], problems: [] });
    expect(parseRepoGlobs("")).toEqual({ globs: [], problems: [] });
    expect(parseRepoGlobs("A/b\nok/x").problems).toEqual([{ value: "A/b", reason: "use lowercase (a/b)" }]);
  });

  it("round-trips and compares lists", () => {
    expect(parseRepoGlobs(formatRepoGlobs(["*", "a/b"])).globs).toEqual(["*", "a/b"]);
    expect(sameGlobs(["a/b"], ["a/b"])).toBe(true);
    expect(sameGlobs(["a/b", "c/d"], ["c/d", "a/b"])).toBe(false);
  });

  it("describes a list in a few words", () => {
    expect(describeGlobs([])).toBe("No repositories");
    expect(describeGlobs(["a/b", "*"])).toBe("Every repository");
    expect(describeGlobs(["a/*", "b/c", "d/e", "f/g"])).toBe("a/*, b/c and 2 more");
  });
});
