/**
 * Text helpers shared by modules that let agents edit text the hub holds
 * (ptero's server files, codemap's drafts): numbered line views and an
 * exact-string replacement that behaves like the agent's own Edit tool.
 */
import { ToolError } from "./errors.js";

export const MAX_LINE_CHARS = 2000;

export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function cut(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [line cut at ${MAX_LINE_CHARS} chars]` : line;
}

/** One line in `cat -n` style. */
export function numbered(no: number, line: string): string {
  return `${String(no).padStart(6)}\t${cut(line)}`;
}

export interface EditResult {
  text: string;
  count: number;
  /** 1-based line numbers where each replacement starts (in the new text). */
  lines: number[];
}

/** The tools an edit error tells the agent to use instead. */
export interface EditToolNames {
  /** Re-reads the text, e.g. "ptero_read_file". */
  read: string;
  /** Replaces the whole text, e.g. "ptero_write_file". */
  write: string;
}

function lineOf(text: string, index: number): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

function indexesOf(text: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

function squash(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Where `needle` would match if whitespace (spaces vs tabs, indentation) didn't matter. */
function whitespaceHint(lines: string[], needle: string): number | undefined {
  const want = squash(needle);
  if (!want) return undefined;
  const firstWant = squash(needle.split(/\r?\n/).find((l) => l.trim()) ?? "");
  for (let i = 0; i < lines.length; i++) {
    if (!squash(lines[i] ?? "").includes(firstWant)) continue;
    const span = needle.split(/\r?\n/).length;
    if (squash(lines.slice(i, i + span + 1).join("\n")).includes(want)) return i + 1;
  }
  return undefined;
}

/**
 * Exact-string replacement like the agent's own Edit tool. `text` has no BOM;
 * when the text uses CRLF, LF in old/new is matched and written as CRLF.
 * Errors name `tools` so the agent knows how to re-read or rewrite.
 */
export function applyTextEdit(
  text: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  crlf: boolean,
  tools: EditToolNames,
): EditResult {
  if (oldString === "") throw new ToolError(`old_string is empty. To create or replace the whole text use ${tools.write}.`);
  if (oldString === newString) throw new ToolError("old_string and new_string are the same; nothing to change.");
  let oldS = oldString;
  let newS = newString;
  if (crlf) {
    oldS = oldS.replace(/\r?\n/g, "\r\n");
    newS = newS.replace(/\r?\n/g, "\r\n");
  }
  const at = indexesOf(text, oldS);
  if (at.length === 0) {
    const hint = whitespaceHint(splitLines(text), oldString);
    throw new ToolError(
      `old_string wasn't found. Re-read it (${tools.read}) and copy the text exactly, including indentation.` +
        (hint ? ` Something similar is at line ${hint}, but its whitespace differs (tabs vs spaces or indentation).` : ""),
    );
  }
  if (at.length > 1 && !replaceAll) {
    throw new ToolError(
      `old_string appears ${at.length} times (lines ${at.slice(0, 10).map((i) => lineOf(text, i)).join(", ")}${at.length > 10 ? ", …" : ""}). ` +
        "Add surrounding lines to make it unique, or set replace_all to change every one.",
    );
  }
  const lines: number[] = [];
  let out = "";
  let last = 0;
  for (const i of at) {
    out += text.slice(last, i);
    lines.push(lineOf(out, out.length));
    out += newS;
    last = i + oldS.length;
  }
  out += text.slice(last);
  return { text: out, count: at.length, lines };
}

/** Numbered lines around the given (1-based) lines, for showing an edit. */
export function snippet(text: string, around: number[], before = 3, after = 3, newLines = 1): string {
  const lines = splitLines(text);
  const keep = new Set<number>();
  for (const l of around.slice(0, 5)) {
    for (let i = Math.max(1, l - before); i <= Math.min(lines.length, l + newLines - 1 + after); i++) keep.add(i);
  }
  const out: string[] = [];
  let prev = 0;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (prev && i > prev + 1) out.push("    --");
    out.push(numbered(i, lines[i - 1] ?? ""));
    prev = i;
  }
  return out.join("\n");
}
