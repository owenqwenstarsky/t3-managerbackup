import { setFlagsFromString } from "node:v8";
import { ToolError } from "../../errors.js";

// Agent-supplied patterns run on the shared hub's event loop, so they must not
// backtrack: V8's linear-time engine (the `l` flag) guarantees O(pattern × line).
// It's behind a V8 flag that takes effect for regexps compiled after this point.
setFlagsFromString("--enable-experimental-regexp-engine");

/** What line filters need from a pattern; a plain RegExp also satisfies it. */
export interface LineMatcher {
  test(line: string): boolean;
}

// Escapes whose letter carries meaning (\d, \W, \b, \x41, A, \cA, ...) keep
// their case; every other character is folded to lower case.
const ESCAPE_LETTERS = new Set("dDwWsSbBfnrtvxuck");

/**
 * The linear engine doesn't support the `i` flag, so case-insensitivity comes
 * from lower-casing both the pattern's literals and each line.
 */
export function foldPattern(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1]!;
      out += c + (ESCAPE_LETTERS.has(next) ? next : next.toLowerCase());
      i++;
    } else {
      out += c.toLowerCase();
    }
  }
  return out;
}

/** Compiles an agent's case-insensitive pattern for linear-time matching. */
export function compileLinear(pattern: string | undefined, what: string): (LineMatcher & { source: string }) | undefined {
  if (pattern === undefined || pattern === "") return undefined;
  try {
    new RegExp(pattern);
  } catch (e) {
    throw new ToolError(`${what} isn't a valid regular expression: ${(e as Error).message}`);
  }
  let re: RegExp;
  try {
    re = new RegExp(foldPattern(pattern), "l");
  } catch {
    throw new ToolError(`${what} can't use lookahead or backreferences; simplify the regular expression.`);
  }
  return { source: pattern, test: (line) => re.test(line.toLowerCase()) };
}
