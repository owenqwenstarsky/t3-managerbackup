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

let codemapFor: ((repo: string) => string | undefined) | undefined;
/**
 * Lets prompts point at a repository's shared code map (index.ts sets it while
 * code maps are on): returns the map's id for a card's repo, or undefined.
 */
export function setCodemapLookup(fn: ((repo: string) => string | undefined) | undefined): void {
  codemapFor = fn;
}

function context(card: PromptCard): string {
  const links = card.links.filter((l) => l.kind !== "thread" && l.url);
  const map = card.repo ? codemapFor?.(card.repo) : undefined;
  return [
    `# ${card.ref}: ${card.title}`,
    card.repo ? `Repository: ${card.repo}` : null,
    map ? `Code map: this repository has a shared map. Call \`codemap_get\` with repo "${map}" before exploring it (and \`codemap_search\` to find where things live).` : null,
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

/** The review bot, when it audits this card's PR. */
export type ReviewBotInfo = { name: string } | null | undefined;

/** Tells a card's implementing thread about the review bot (empty when there's none). */
export function reviewBotLines(review: ReviewBotInfo): string[] {
  if (!review) return [];
  return [
    `- After you open the PR, ${review.name} audits it from another thread. It pushes fixes to this branch (commits with a \`${REVIEW_FIX_TRAILER}:\` trailer) and comments on the card for each one, which wakes you.`,
    "- Run `git pull --rebase` before every push. Don't undo its fixes without saying why on the card, and fix here what it reports but couldn't fix.",
  ];
}

/** Leaves plan mode: build the approved plan in this same thread. */
export function implementPrompt(card: Pick<PromptCard, "ref">, version: number, review?: ReviewBotInfo): string {
  return [
    `Plan v${version} for ${card.ref} is approved. Implement the approved plan for ${card.ref} in this thread, on this branch, as one PR.`,
    "",
    ONE_PR,
    `- Commit on this thread's branch and open exactly one pull request. Put "${card.ref}" in its title or body.`,
    "- If you find work outside the plan, mention it in the pull request instead of doing it in another one.",
    ...reviewBotLines(review),
  ].join("\n");
}

/** "Run without plan": a normal-mode thread that does the card directly. */
export function runPrompt(card: PromptCard, review?: ReviewBotInfo): string {
  return [
    `Work on board card ${card.ref}.`,
    "",
    context(card),
    "",
    ONE_PR,
    `- Commit on this thread's branch and open exactly one pull request. Put "${card.ref}" in its title or body.`,
    ...reviewBotLines(review),
  ].join("\n");
}

// --- review bot -----------------------------------------------------------------

/** The trailer on every commit the review bot makes; its own commits never trigger another audit. */
export const REVIEW_FIX_TRAILER = "T3-Review-Fix";

export interface ReviewPromptInput {
  card: PromptCard & { planMd: string | null };
  bot: { name: string; instructions: string };
  pr: { url: string; title: string; headRef: string; baseRef: string; headSha: string; canPush: boolean };
  /** The head's CI result, when the bot waits for CI. */
  ci?: { state: string; failed: { context: string; description: string; url: string }[] };
}

/** What the prompt says about CI, if anything. */
function ciLines(input: ReviewPromptInput): string[] {
  const ci = input.ci;
  if (!ci || ci.state === "none") return [];
  if (ci.state === "success") return ["CI passed on this commit."];
  if (ci.state === "pending") return ["CI is still running on this commit."];
  return [
    "CI failed on this commit. Find out why and fix it if it's this PR's fault:",
    ...ci.failed.slice(0, 10).map((f) => `- ${f.context}${f.description ? `: ${f.description}` : ""}${f.url ? ` (${f.url})` : ""}`),
  ];
}

const MAX_PLAN_IN_PROMPT = 24_000;

function reviewRules(input: ReviewPromptInput): string {
  const { card, pr } = input;
  const push = pr.canPush
    ? [
        `- Fix real problems yourself, **one commit per fix**. End each commit message with the trailer line \`${REVIEW_FIX_TRAILER}: ${card.ref}\`.`,
        `- Before each push run \`git pull --rebase origin ${pr.headRef}\`, then \`git push origin HEAD:${pr.headRef}\`. Your local branch name doesn't matter; always push to \`${pr.headRef}\`.`,
        `- After each pushed fix, post \`board_comment\` "Fixed: <what and why> (<short sha>)". The card's implementing thread is woken by it and pulls your fix.`,
      ]
    : [
        "- This PR comes from a fork, so you can't push to it. Don't commit or push: post each fix you'd make as a `board_comment` with the file, the problem and the suggested change.",
      ];
  return [
    "Rules:",
    ...push,
    "- Put the problems you won't or can't fix (design questions, larger changes, anything you're unsure of) in one `board_comment` for the implementing thread.",
    "- Don't make style-only changes or rewrite working code to your taste. Fix bugs, security problems, missing requirements, broken tests and clear mistakes.",
    "- You may use subagents to read and audit parts of a large PR, but make every commit and push yourself.",
    "- Never force-push, push to the base branch, merge, open or close pull requests, change the card's status, title or description, or link, watch or unwatch the card.",
    "- Finish with one short `board_comment` summing up the audit (what you checked, what you fixed, what's left), then end your turn. T3 Manager wakes you when new commits land on the PR.",
    "- Start that summary comment with a verdict line, exactly one of: `Verdict: approved` (nothing to fix), `Verdict: fixed` (you fixed everything you found), `Verdict: changes-requested` (problems are left for the implementing thread), `Verdict: needs-human` (a decision only a person can make). T3 Manager shows it on the card, and stops the review for a person after several changes-requested rounds in a row.",
  ].join("\n");
}

/** The first message of the review bot's thread for one PR. */
export function reviewPrompt(input: ReviewPromptInput): string {
  const { card, bot, pr } = input;
  const plan = card.planMd?.trim() ? (card.planMd.length > MAX_PLAN_IN_PROMPT ? `${card.planMd.slice(0, MAX_PLAN_IN_PROMPT)}\n…` : card.planMd.trim()) : null;
  return [
    `You are ${bot.name}, T3 Manager's review bot. Audit pull request ${pr.url} for board card ${card.ref}${pr.canPush ? " and fix what's wrong on its branch" : ""}.`,
    "",
    `Pull request: ${pr.url}${pr.title ? ` (${pr.title})` : ""}`,
    `Head branch: ${pr.headRef} at ${pr.headSha}`,
    `Base branch: ${pr.baseRef}`,
    ...ciLines(input),
    "This thread works in a worktree checked out at the PR's head. Another thread (the card's implementing thread) wrote the PR and may keep pushing to it.",
    "",
    context(card),
    plan ? `\n## Approved plan\n\n${plan}` : null,
    "",
    "What to do:",
    `- Read the whole change: \`git fetch origin\`, then \`git diff origin/${pr.baseRef}...HEAD\` and \`git log origin/${pr.baseRef}..HEAD\`.`,
    "- Check it for correctness, security, the card's requirements (and the approved plan), error handling, tests, and how it fits the rest of the code.",
    bot.instructions.trim() ? `- Also check what the admin asked for:\n\n${bot.instructions.trim()}\n` : null,
    "- Run the project's tests, type checks and linters where they're quick enough.",
    "",
    reviewRules(input),
    "",
    "`board_item_current` reads the card; `board_comment` posts on it. This thread is linked to the card as its review bot.",
  ]
    .filter((l) => l !== null)
    .join("\n");
}

/** Wakes the review bot for new commits on the PR. `commits` null: the history changed (or couldn't be compared), so audit it all again. */
export function reviewFollowUpPrompt(input: ReviewPromptInput & { fromSha: string | null; commits: { sha: string; message: string }[] | null; manual?: boolean }): string {
  const { pr, card } = input;
  const head = [
    input.manual
      ? `Someone asked for a full re-audit of ${pr.url} (${card.ref}). It's now at ${pr.headSha}.`
      : input.commits
        ? `New commits landed on ${pr.url} (${card.ref}) since you last audited it at ${input.fromSha?.slice(0, 12)}. It's now at ${pr.headSha}.`
        : `The history of ${pr.url} (${card.ref}) changed since you last audited it (a force-push or rebase). It's now at ${pr.headSha}.`,
    "",
  ];
  const listed = (input.commits ?? []).slice(0, 50).map((c) => `- ${c.sha.slice(0, 12)} ${c.message.split("\n")[0].slice(0, 160)}`);
  const more = (input.commits?.length ?? 0) > listed.length ? [`- … and ${(input.commits?.length ?? 0) - listed.length} more`] : [];
  const what =
    input.commits && !input.manual
      ? [
          "New commits:",
          ...listed,
          ...more,
          "",
          `First \`git fetch origin && git reset --hard origin/${pr.headRef}\` (if you have no unpushed work), then audit these commits and how they interact with the rest of the PR: \`git diff ${input.fromSha} origin/${pr.headRef}\`.`,
        ]
      : [`First \`git fetch origin && git reset --hard origin/${pr.headRef}\` (if you have no unpushed work), then audit the whole PR again: \`git diff origin/${pr.baseRef}...origin/${pr.headRef}\`.`];
  const ci = ciLines(input);
  return [...head, ...(ci.length ? [...ci, ""] : []), ...what, "", reviewRules(input)].join("\n");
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

/** `base` when no branch in `taken` has that name, otherwise the first free `base-2`, `base-3`, …: a card's later Plan or Run can't reuse a branch an earlier thread made. */
export function freeBranch(base: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  for (let n = 2; ; n++) if (!names.has(`${base}-${n}`)) return `${base}-${n}`;
}

// --- Refine (the small model, boards-refine.ts) ------------------------------------

/** The small model's instructions for refining a card's description. */
export const REFINE_SYSTEM = [
  "You edit the descriptions of cards on a software team's task board.",
  "Rewrite the description you're given so it's clear, correct and easy to scan:",
  "- Keep its meaning, facts, scope and intent. Don't add requirements, ideas, steps or details the author didn't write, and don't drop any.",
  "- Fix spelling, grammar and unclear wording, and cut repetition.",
  "- Use Markdown structure where it helps: a short opening sentence, then short sections or bullet lists. A short description can stay a sentence or two.",
  "- Keep code, commands, file paths, URLs, @mentions, card refs (like T3M-12) and issue or PR numbers exactly as written.",
  "- Keep the author's language (don't translate).",
  "Answer with the new description only: no preamble, no notes, and don't wrap it in a code block.",
].join("\n");

/** What the small model is asked about one card. */
export function refinePrompt(card: { ref: string; title: string; body: string }): string {
  return [`Card ${card.ref}: ${card.title}`, "", "Description to refine:", "<description>", card.body, "</description>"].join("\n");
}

/** The model's answer as a description: no wrapping code fence or <description> tags. */
export function cleanRefined(text: string): string {
  let out = text.trim();
  const fence = /^```[A-Za-z]*\n([\s\S]*?)\n```$/.exec(out);
  if (fence) out = fence[1]!.trim();
  const tags = /^<description>\s*([\s\S]*?)\s*<\/description>$/i.exec(out);
  if (tags) out = tags[1]!.trim();
  return out;
}
