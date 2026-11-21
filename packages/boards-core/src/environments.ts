/**
 * Which environments have T3 Manager boards. In the desktop app the primary environment is the
 * app's own local server, which isn't a T3 Manager environment, so boards can live only on
 * the other (remote) environments.
 */
export interface BoardsEnvironments<Id extends string = string> {
  /** Environments that answer board requests, in the order they were given. */
  readonly ids: readonly Id[];
  /** Environments that haven't answered yet (still connecting, or never reached). */
  readonly unanswered: readonly Id[];
}

/** `available` per environment: true answers, false doesn't, null hasn't answered yet. */
export function boardsEnvironments<EnvironmentId extends string>(
  environmentIds: readonly EnvironmentId[],
  available: (environmentId: EnvironmentId) => boolean | null,
): BoardsEnvironments<EnvironmentId> {
  const ids: EnvironmentId[] = [];
  const unanswered: EnvironmentId[] = [];
  for (const environmentId of environmentIds) {
    const answer = available(environmentId);
    if (answer === true) ids.push(environmentId);
    else if (answer === null) unanswered.push(environmentId);
  }
  return { ids, unanswered };
}

/**
 * How a failed board request reads: the environment said it has no T3 Manager ("unavailable"),
 * T3 Manager failed ("failed"), or the request never reached the environment ("unreached",
 * e.g. it's still connecting).
 */
export type BoardsFailure = "unavailable" | "failed" | "unreached";

export function boardsFailure(error: unknown): BoardsFailure {
  if (typeof error !== "object" || error === null) return "unreached";
  const { _tag, reason } = error as { _tag?: unknown; reason?: unknown };
  if (_tag !== "BoardsError") return "unreached";
  return reason === "unavailable" ? "unavailable" : "failed";
}

/**
 * `available` after a failed request. Only the environment's own answer decides it: a T3 Manager
 * failure means the environment does talk to T3 Manager (it only calls it when it has boards), so
 * it has boards unless it said otherwise before; an unreached environment stays unanswered.
 */
export function availabilityAfterFailure(
  previous: boolean | null,
  failure: BoardsFailure,
): boolean | null {
  if (failure === "unavailable") return false;
  if (failure === "failed") return previous ?? true;
  return previous;
}

/**
 * The environment the Boards page opens on: the one in the URL if it's known, else the primary
 * environment when it has boards, else the first environment that does. Null (still loading)
 * while the primary hasn't answered, so the page doesn't open elsewhere and then jump.
 */
export function pickBoardsEnvironment<EnvironmentId extends string>(input: {
  readonly requested: EnvironmentId | undefined;
  readonly primary: EnvironmentId | null;
  readonly known: readonly EnvironmentId[];
  readonly boards: BoardsEnvironments<EnvironmentId>;
}): EnvironmentId | null {
  const { requested, primary, known, boards } = input;
  if (requested !== undefined && known.includes(requested)) return requested;
  if (primary !== null && boards.unanswered.includes(primary)) return null;
  if (primary !== null && boards.ids.includes(primary)) return primary;
  return boards.ids[0] ?? null;
}
