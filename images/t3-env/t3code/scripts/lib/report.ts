// Human-readable output: problem blocks and the "how to fix" footers.
import type { Problem, ProblemKind } from "./patches.ts";

const useColor = () => !process.env.NO_COLOR && (process.stdout.isTTY || process.env.FORCE_COLOR === "1");
const wrap = (code: string) => (s: string) => (useColor() ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = {
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  cyan: wrap("36"),
  bold: wrap("1"),
  dim: wrap("2"),
};

const LABEL: Record<ProblemKind, string> = {
  location: "wrong location",
  corrupt: "corrupt patch",
  "target-missing": "target missing upstream",
  "target-exists": "target already exists upstream",
  hunk: "hunk doesn't match",
  "not-normalized": "not normalized",
  "stray-file": "stray file",
  ignored: "ignored by upstream",
  "no-preamble": "no preamble",
  other: "apply failed",
};

/** Errors meant for the user: printed without a stack trace. */
export class UserError extends Error {
  readonly hint: string[];
  constructor(message: string, hint: string[] = []) {
    super(message);
    this.hint = hint;
  }
}

export function formatProblem(p: Problem): string {
  const head = `${c.red("✗")} ${c.bold(`patches/${p.rel}`)} ${c.dim(`[${LABEL[p.kind]}]`)}`;
  const lines = [head, `    ${p.message}`];
  for (const d of p.details ?? []) lines.push(`    ${c.dim("│")} ${d}`);
  return lines.join("\n");
}

export function formatProblems(title: string, problems: Problem[], fix: string[] = []): string {
  const out = [c.red(c.bold(`${title} (${problems.length} problem${problems.length === 1 ? "" : "s"})`)), ""];
  for (const p of problems) out.push(formatProblem(p), "");
  if (fix.length) out.push(c.bold("How to fix:"), ...fix.map((f, i) => `  ${i + 1}. ${f}`), "");
  return out.join("\n");
}

export const FIX_APPLY = [
  "`npm run sync -- --3way` applies what it can and leaves conflict markers (<<<<<<< / >>>>>>>) in the files that need work",
  "resolve them in `.build/t3code/<path>`, keeping what the patch meant to do (its preamble says why it exists)",
  "`npm run save` regenerates the patches from the checkout",
  "`npm run check` confirms every patch applies cleanly to the pinned commit",
];
