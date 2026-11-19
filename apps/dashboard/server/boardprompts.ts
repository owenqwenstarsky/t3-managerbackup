/**
 * What a card's thread is told. One card is one thread, one branch and one
 * pull request, and every prompt says so.
 */
import type { BoardLink } from "./shared/boards.js";

export interface PromptCard {
  ref: string;
  title: string;
  body: string;
  repo: string | null;
  links: Pick<BoardLink, "kind" | "url" | "title">[];
}

const ONE_PR = [
  "Rules for this card:",
  "- This card is one change: one thread (this one), one branch (this thread's), and exactly one pull request.",
  "- Don't split the work into several pull requests, and don't delegate parts of it to other threads or subagents that open their own branches or pull requests.",
  "- This thread is linked to the card: `board_item_current` reads it, `board_comment` posts progress or questions on it, `board_item_update` changes its status or description. The card moves on its own as you work and open the PR.",
  "- T3 Code watches the card for you: when someone else comments on it or changes it, you get an update in this thread.",
].join("\n");

function context(card: PromptCard): string {
  const links = card.links.filter((l) => l.kind !== "thread" && l.url);
  return [
    `# ${card.ref}: ${card.title}`,
    card.repo ? `Repository: ${card.repo}` : null,
    links.length ? `Linked:\n${links.map((l) => `- ${l.kind === "pull_request" ? "PR" : "Issue"}: ${l.url}${l.title ? ` (${l.title})` : ""}`).join("\n")}` : null,
    "",
    card.body.trim() ? card.body.trim() : "(The card has no description: work from the title, and ask if it's unclear.)",
  ]
    .filter((l) => l !== null)
    .join("\n");
}

/** The first message of a planning thread (plan mode). */
export function planPrompt(card: PromptCard): string {
  return [
    `Plan the work for board card ${card.ref}. Don't change any files yet: this thread is in plan mode.`,
    "",
    context(card),
    "",
    ONE_PR,
    "- Produce one plan that covers the whole card as a single change on this thread's branch, ending in one pull request.",
    `- The plan is saved on the card. Someone will either approve it (then you implement it here) or ask for changes.`,
  ].join("\n");
}

/** Asks the planning thread to revise its plan. */
export function feedbackPrompt(card: Pick<PromptCard, "ref">, version: number, feedback: string): string {
  return [
    `Changes requested to plan v${version} for ${card.ref}:`,
    "",
    feedback.trim(),
    "",
    "Revise the plan and present the complete updated plan (not just the changes). It's still one change on this branch, ending in one pull request.",
  ].join("\n");
}

/** Leaves plan mode: build the approved plan in this same thread. */
export function implementPrompt(card: Pick<PromptCard, "ref">, version: number): string {
  return [
    `Plan v${version} for ${card.ref} is approved. Implement the approved plan for ${card.ref} in this thread, on this branch, as one PR.`,
    "",
    ONE_PR,
    `- Commit on this thread's branch and open exactly one pull request. Put "${card.ref}" in its title or body.`,
    "- If you find work outside the plan, mention it in the pull request instead of doing it in another one.",
  ].join("\n");
}

/** "Run without plan": a normal-mode thread that does the card directly. */
export function runPrompt(card: PromptCard): string {
  return [`Work on board card ${card.ref}.`, "", context(card), "", ONE_PR, `- Commit on this thread's branch and open exactly one pull request. Put "${card.ref}" in its title or body.`].join("\n");
}

/** A branch name for the card: "t3m-12-short-title". */
export function branchFor(ref: string, title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `${ref.toLowerCase()}${slug ? `-${slug}` : ""}`;
}
