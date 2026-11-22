type EnvironmentId = string;
import { describe, expect, it } from "vitest";

import {
  availabilityAfterFailure,
  boardsEnvironments,
  boardsFailure,
  pickBoardsEnvironment,
  type BoardsEnvironments,
} from "../src/environments";

const local = "local" as EnvironmentId;
const remote = "remote" as EnvironmentId;
const other = "other" as EnvironmentId;

function answers(map: Record<string, boolean | null>) {
  return (environmentId: EnvironmentId) => map[environmentId] ?? null;
}

function boards(ids: EnvironmentId[], unanswered: EnvironmentId[] = []): BoardsEnvironments {
  return { ids, unanswered };
}

describe("boardsEnvironments", () => {
  it("finds boards on a remote environment when the desktop app's local one has none", () => {
    expect(boardsEnvironments([local, remote], answers({ local: false, remote: true }))).toEqual(
      boards([remote]),
    );
  });

  it("lists environments that haven't answered yet", () => {
    expect(boardsEnvironments([local, remote], answers({ local: false }))).toEqual(
      boards([], [remote]),
    );
  });

  it("keeps the given order", () => {
    expect(
      boardsEnvironments(
        [other, local, remote],
        answers({ other: true, local: false, remote: true }),
      ).ids,
    ).toEqual([other, remote]);
  });
});

describe("availabilityAfterFailure", () => {
  it.each([
    // An environment still connecting hasn't answered: it isn't "no boards" yet.
    [{ _tag: "EnvironmentRpcUnavailableError" }, null, null],
    [{ _tag: "BoardsError", reason: "unavailable" }, null, false],
    [{ _tag: "BoardsError", reason: "unavailable" }, true, false],
    // Only an environment with T3 Manager boards gets as far as asking T3 Manager.
    [{ _tag: "BoardsError", reason: "dashboard_failed" }, null, true],
    // A passing T3 Manager failure or a dropped connection keeps the cards already shown.
    [{ _tag: "BoardsError", reason: "dashboard_failed" }, true, true],
    [{ _tag: "EnvironmentRpcUnavailableError" }, true, true],
  ] as const)("%o after %s → %s", (error, previous, expected) => {
    expect(availabilityAfterFailure(previous, boardsFailure(error))).toBe(expected);
  });
});

describe("pickBoardsEnvironment", () => {
  it("opens on the first environment with boards when the primary has none", () => {
    expect(
      pickBoardsEnvironment({
        requested: undefined,
        primary: local,
        known: [local, remote, other],
        boards: boards([remote, other]),
      }),
    ).toBe(remote);
  });

  it("prefers the primary environment when it has boards", () => {
    expect(
      pickBoardsEnvironment({
        requested: undefined,
        primary: local,
        known: [local, remote],
        boards: boards([remote, local]),
      }),
    ).toBe(local);
  });

  it("waits for the primary instead of opening elsewhere and jumping", () => {
    expect(
      pickBoardsEnvironment({
        requested: undefined,
        primary: local,
        known: [local, remote],
        boards: boards([remote], [local]),
      }),
    ).toBe(null);
  });

  it("keeps a known environment named in the URL", () => {
    expect(
      pickBoardsEnvironment({
        requested: other,
        primary: local,
        known: [local, remote, other],
        boards: boards([remote]),
      }),
    ).toBe(other);
  });

  it("ignores an unknown environment named in the URL", () => {
    expect(
      pickBoardsEnvironment({
        requested: "gone" as EnvironmentId,
        primary: local,
        known: [local, remote],
        boards: boards([remote]),
      }),
    ).toBe(remote);
  });

  it("is null while no environment with boards is known", () => {
    expect(
      pickBoardsEnvironment({
        requested: undefined,
        primary: local,
        known: [local],
        boards: boards([]),
      }),
    ).toBe(null);
  });
});
