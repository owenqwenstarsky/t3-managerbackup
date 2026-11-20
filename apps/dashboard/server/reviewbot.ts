/**
 * The review bot's settings (settings.json → reviewBot). Kept apart from the
 * runner (boardreview.ts) because settings.ts loads them while the board store,
 * which the runner uses, imports settings.ts.
 */
import type { ReviewBotSettings } from "./shared/boards.js";

export type { ReviewBotSettings };

export const DEFAULT_REVIEW_BOT: ReviewBotSettings = {
  enabled: false,
  env: "",
  name: "Review bot",
  model: { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", fastMode: false },
  instructions: "",
  boards: [],
  maxRounds: 20,
  debounceSeconds: 120,
  turnTimeoutMinutes: 90,
};

export const REVIEW_BOT_LIMITS = {
  name: 60,
  instructions: 8_000,
  boards: 100,
  maxRounds: [1, 100] as const,
  debounceSeconds: [0, 3600] as const,
  turnTimeoutMinutes: [10, 480] as const,
};

/** Reasoning effort levels the settings offer ("" is the provider's default). */
export const REVIEW_EFFORTS = ["", "low", "medium", "high", "xhigh", "max"] as const;

/** Fills in defaults for settings saved by an older dashboard. */
export function loadReviewBot(stored: Partial<ReviewBotSettings> | undefined): ReviewBotSettings {
  return {
    ...DEFAULT_REVIEW_BOT,
    ...stored,
    model: { ...DEFAULT_REVIEW_BOT.model, ...stored?.model },
    boards: stored?.boards ?? [],
  };
}

/**
 * T3 model options for the bot's thread. The effort option's id differs per provider:
 * Claude calls it `effort`, Codex `reasoningEffort` (T3 Code's packages/shared/src/model.ts and
 * contracts/src/modelSelection.ts). Other providers get no effort option, so an unknown id
 * can't make the launch fail.
 */
export function modelOptions(model: ReviewBotSettings["model"]): { id: string; value: string | boolean }[] {
  const out: { id: string; value: string | boolean }[] = [];
  const effortId = model.provider === "claudeAgent" ? "effort" : model.provider === "codex" ? "reasoningEffort" : null;
  if (effortId && model.effort) out.push({ id: effortId, value: model.effort });
  if (model.fastMode) out.push({ id: "fastMode", value: true });
  return out;
}
