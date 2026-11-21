/**
 * Repository patterns for Settings → Git → Repository access. The server accepts
 * lowercase `*`, `owner/*` and `owner/repo`; these helpers check the same shape while
 * the admin types, and say what's wrong with each entry instead of rejecting the list.
 */

const PART = /^[a-z0-9_.-]+$/;

export type GlobProblem = { value: string; reason: string };

/** Why one pattern isn't accepted, or null when it is. */
export function repoGlobProblem(glob: string): string | null {
  if (glob === "*") return null;
  if (glob !== glob.toLowerCase()) return `use lowercase (${glob.toLowerCase()})`;
  const parts = glob.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return "use owner/repo, owner/* or *";
  const [owner, repo] = parts;
  if (owner === "*") return "the owner can't be a wildcard; use * on its own for every repository";
  if (!PART.test(owner)) return "the owner can only contain letters, digits, '.', '_' and '-'";
  if (repo !== "*" && !PART.test(repo)) return "the repository can only contain letters, digits, '.', '_' and '-', or be *";
  if (glob.includes("..")) return "'..' isn't allowed";
  return null;
}

/**
 * Splits text typed in the editor (one per line, commas and spaces also work) into
 * patterns. Duplicates are dropped and order is kept. `problems` lists every entry
 * the server would refuse.
 */
export function parseRepoGlobs(text: string): { globs: string[]; problems: GlobProblem[] } {
  const globs: string[] = [];
  const problems: GlobProblem[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const value = raw.trim();
    if (!value || globs.includes(value)) continue;
    globs.push(value);
    const reason = repoGlobProblem(value);
    if (reason) problems.push({ value, reason });
  }
  return { globs, problems };
}

/** The editor text for a saved list. */
export function formatRepoGlobs(globs: string[]): string {
  return globs.join("\n");
}

/** Same patterns in the same order. */
export function sameGlobs(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((g, i) => g === b[i]);
}

/** A short plain-English reading of a list, for summaries. */
export function describeGlobs(globs: string[]): string {
  if (globs.length === 0) return "No repositories";
  if (globs.includes("*")) return "Every repository";
  if (globs.length <= 2) return globs.join(", ");
  return `${globs.slice(0, 2).join(", ")} and ${globs.length - 2} more`;
}
