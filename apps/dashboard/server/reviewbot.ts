/**
 * The review bot's settings (settings.json → reviewBot). Kept apart from the
 * runner (boardreview.ts) because settings.ts loads them while the board store,
 * which the runner uses, imports settings.ts.
 */
import { randomBytes } from "node:crypto";
import type { ReviewVerdictKind, ReviewBotSettings } from "./shared/boards.js";
import { selectionOptions, type ModelOption } from "./threadmodels.js";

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
  stopAfterRejections: 3,
  waitForCi: false,
  postPrReview: false,
  profiles: {},
  webhookSecret: "",
};

export const REVIEW_BOT_LIMITS = {
  name: 60,
  instructions: 8_000,
  boards: 100,
  maxRounds: [1, 100] as const,
  debounceSeconds: [0, 3600] as const,
  turnTimeoutMinutes: [10, 480] as const,
  stopAfterRejections: [0, 20] as const,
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
    profiles: stored?.profiles && typeof stored.profiles === "object" ? stored.profiles : {},
    webhookSecret: stored?.webhookSecret || randomBytes(24).toString("hex"),
  };
}

/**
 * T3 model options for the bot's thread. The effort option's id differs per provider:
 * Claude calls it `effort`, Codex `reasoningEffort`. Other providers get no effort option, so an
 * unknown id can't make the launch fail. Board threads use the same rule (threadmodels.ts).
 */
export function modelOptions(model: ReviewBotSettings["model"]): ModelOption[] {
  return selectionOptions(model);
}

/** The bot's settings for one board's cards: its profile's instructions added, its model instead. */
export function reviewSettingsFor(s: ReviewBotSettings, boardKey: string): ReviewBotSettings {
  const p = s.profiles?.[boardKey.toUpperCase()];
  if (!p) return s;
  const extra = p.instructions?.trim();
  return {
    ...s,
    instructions: extra ? [s.instructions.trim(), `For ${boardKey.toUpperCase()} cards:\n${extra}`].filter(Boolean).join("\n\n") : s.instructions,
    model: p.model ?? s.model,
  };
}

/** The verdict line of a review summary comment: "Verdict: changes-requested", in any case, maybe bold. */
export function parseVerdict(body: string): { kind: ReviewVerdictKind; summary: string } | null {
  const m = /^[\s>*_]*verdict[*_]*\s*[:=-]\s*[*_`]*\s*(approved|fixed|changes[ _-]requested|needs[ _-]human)\b[*_`]*[^\n]*$/im.exec(body);
  if (!m) return null;
  const kind = m[1]!.toLowerCase().replace(/[ _]/g, "-") as ReviewVerdictKind;
  const summary = body.replace(m[0], "").trim().slice(0, 2000);
  return { kind, summary };
}
