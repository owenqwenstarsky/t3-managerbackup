/**
 * Board automation: which status category (if any) a card moves to when its
 * thread or pull request changes. Pure, so every rule is unit-tested.
 */
import type { BoardAutomation, StatusCategory } from "./shared/boards.js";

/** A manual move this recent wins over automation. */
export const MANUAL_GRACE_MS = 10 * 60_000;

export type AutoEvent =
  /** The card's thread started a run, in plan mode or not. */
  | { kind: "run"; mode: "plan" | "default" }
  /** A pull request linked to the card (or its thread) is in this state. */
  | { kind: "pr"; state: "open" | "merged" | "closed" }
  /** The card's thread was settled. */
  | { kind: "settled"; hasOpenPr: boolean; hasMergedPr: boolean };

export interface AutoContext {
  category: StatusCategory;
  manualMoveAt: number | null;
  now: number;
}

export interface AutoMove {
  to: StatusCategory;
  rule: keyof BoardAutomation;
  reason: string;
}

export function decide(event: AutoEvent, rules: BoardAutomation, ctx: AutoContext): AutoMove | null {
  if (ctx.manualMoveAt !== null && ctx.now - ctx.manualMoveAt < MANUAL_GRACE_MS) return null;
  const move = (to: StatusCategory, rule: keyof BoardAutomation, reason: string): AutoMove | null =>
    rules[rule] && ctx.category !== to ? { to, rule, reason } : null;
  switch (event.kind) {
    case "run":
      // Planning is not implementation; and a card in review or done that gets more work stays put.
      if (event.mode !== "default" || ctx.category !== "todo") return null;
      return move("in_progress", "runToInProgress", "implementation started");
    case "pr":
      if (event.state === "open") return ctx.category === "todo" || ctx.category === "in_progress" ? move("review", "prToReview", "PR opened") : null;
      if (event.state === "merged") return move("done", "mergedToDone", "PR merged");
      return ctx.category === "review" ? move("in_progress", "closedToInProgress", "PR closed without merging") : null;
    case "settled":
      if (event.hasOpenPr || event.hasMergedPr) return null;
      return move("done", "settledToDone", "thread settled");
  }
}
