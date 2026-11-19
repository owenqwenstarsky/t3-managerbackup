/** Pure file helpers for the ptero tools: paths, text detection, line views, edits and guards. */
import { ToolError } from "../../errors.js";
import type { LineMatcher } from "./regex.js";

// ---------------------------------------------------------------- paths --

/** "/plugins/x.yml" from anything reasonable; refuses ".." and control characters. */
export function normalizePath(p: string): string {
  if (typeof p !== "string") throw new ToolError("Path must be a string.");
  // biome-ignore lint: control characters are exactly what we refuse
  if (/[\u0000-\u001f]/.test(p)) throw new ToolError(`Path "${p}" contains control characters.`);
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") throw new ToolError(`Path "${p}" uses "..": give a path from the server's root, like /plugins/Example/config.yml.`);
    parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

export function splitPath(p: string): { dir: string; name: string } {
  const n = normalizePath(p);
  const i = n.lastIndexOf("/");
  return { dir: i <= 0 ? "/" : n.slice(0, i), name: n.slice(i + 1) };
}

export function joinPath(dir: string, name: string): string {
  return normalizePath(`${dir}/${name}`);
}

/** Simple glob (*, ?) to a case-insensitive RegExp for file names. */
export function globToRegExp(glob: string): RegExp {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "i");
}

// ----------------------------------------------------------------- text --

const decoder = new TextDecoder("utf-8", { fatal: true });

/** NUL bytes near the start, or not valid UTF-8. */
export function isBinary(buf: Uint8Array): boolean {
  if (buf.subarray(0, 8192).includes(0)) return true;
  try {
    decoder.decode(buf);
    return false;
  } catch {
    return true;
  }
}

export interface DecodedText {
  text: string;
  bom: boolean;
  crlf: boolean;
}

export function decodeText(buf: Uint8Array): DecodedText {
  let text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(buf);
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  return { text, bom, crlf };
}

export function encodeText(d: DecodedText): Uint8Array {
  return new TextEncoder().encode((d.bom ? "﻿" : "") + d.text);
}

export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// ----------------------------------------------------------- line views --

export const MAX_LINE_CHARS = 2000;
export const MAX_READ_BYTES = 100 * 1024;

export interface LineQuery {
  /** 1-based first line. */
  offset?: number;
  limit?: number;
  /** Last N lines (instead of offset). */
  tail?: number;
  grep?: LineMatcher;
  /** Lines of context around grep matches. */
  context?: number;
}

function cut(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [line cut at ${MAX_LINE_CHARS} chars]` : line;
}

export function numbered(no: number, line: string): string {
  return `${String(no).padStart(6)}\t${cut(line)}`;
}

type Entry = { no: number; line: string };

/**
 * Picks lines one at a time, so the same logic serves an in-memory file and a
 * streamed one. feed() returns false once nothing more is needed. With tail,
 * grep and context apply to the last `tail` lines.
 */
export class LineSelector {
  private n = 0;
  private out: Entry[] = [];
  private readonly tailRing: Entry[] = [];
  private ctxRing: Entry[] = [];
  private afterMatch = 0;
  private lastEmitted = 0;
  private bytes = 0;
  truncated = false;
  matches = 0;

  constructor(private readonly q: LineQuery) {}

  get total(): number {
    return this.n;
  }

  /** Counts lines that were never fed (the caller stopped early). */
  countRest(k: number): void {
    this.n += k;
  }

  private emit(no: number, line: string): boolean {
    if (no <= this.lastEmitted) return true;
    const size = Buffer.byteLength(numbered(no, line)) + 1;
    if (this.bytes + size > MAX_READ_BYTES) {
      this.truncated = true;
      return false;
    }
    this.bytes += size;
    if (this.q.grep && this.lastEmitted && no > this.lastEmitted + 1) this.out.push({ no: -1, line: "--" });
    this.out.push({ no, line });
    this.lastEmitted = no;
    return true;
  }

  private grepOne(no: number, line: string, grep: LineMatcher): boolean {
    const ctx = this.q.context ?? 0;
    if (grep.test(line)) {
      this.matches++;
      for (const r of this.ctxRing) if (!this.emit(r.no, r.line)) return false;
      this.ctxRing = [];
      if (!this.emit(no, line)) return false;
      this.afterMatch = ctx;
    } else if (this.afterMatch > 0) {
      this.afterMatch--;
      if (!this.emit(no, line)) return false;
    } else if (ctx > 0) {
      this.ctxRing.push({ no, line });
      if (this.ctxRing.length > ctx) this.ctxRing.shift();
    }
    return !(this.q.limit && this.matches >= this.q.limit && this.afterMatch === 0);
  }

  feed(line: string): boolean {
    const no = ++this.n;
    const q = this.q;
    if (q.tail) {
      this.tailRing.push({ no, line });
      if (this.tailRing.length > q.tail) this.tailRing.shift();
      return true;
    }
    if (q.grep) return this.grepOne(no, line, q.grep);
    const first = q.offset ?? 1;
    const limit = q.limit ?? 2000;
    if (no < first) return true;
    if (no >= first + limit) return false;
    return this.emit(no, line);
  }

  private finished = false;

  private finish(): void {
    if (this.finished || !this.q.tail) return;
    this.finished = true;
    const grep = this.q.grep;
    if (grep) {
      for (const r of this.tailRing) if (!this.grepOne(r.no, r.line, grep)) break;
      return;
    }
    // Plain tail keeps the end when it has to cut.
    const kept: Entry[] = [];
    let bytes = 0;
    for (let i = this.tailRing.length - 1; i >= 0; i--) {
      const r = this.tailRing[i] as Entry;
      bytes += Buffer.byteLength(numbered(r.no, r.line)) + 1;
      if (bytes > MAX_READ_BYTES) {
        this.truncated = true;
        break;
      }
      kept.unshift(r);
    }
    this.out = kept;
  }

  /** The selected lines in `cat -n` style. */
  result(): string[] {
    this.finish();
    return this.out.map((r) => (r.no === -1 ? r.line : numbered(r.no, r.line)));
  }

  /** First and last line numbers shown. */
  range(): [number, number] | undefined {
    this.finish();
    const src = this.out.filter((r) => r.no > 0);
    const first = src[0];
    const last = src[src.length - 1];
    return first && last ? [first.no, last.no] : undefined;
  }
}

export function selectLines(text: string, q: LineQuery): LineSelector {
  const sel = new LineSelector(q);
  const lines = splitLines(text);
  let i = 0;
  while (i < lines.length && sel.feed(lines[i] as string)) i++;
  if (i < lines.length) sel.countRest(lines.length - i - 1);
  return sel;
}

// ---------------------------------------------------------------- edits --

export interface EditResult {
  text: string;
  count: number;
  /** 1-based line numbers where each replacement starts (in the new text). */
  lines: number[];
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
 * when the file uses CRLF, LF in old/new is matched and written as CRLF.
 */
export function applyEdit(text: string, oldString: string, newString: string, replaceAll: boolean, crlf: boolean): EditResult {
  if (oldString === "") throw new ToolError("old_string is empty. To create or replace a whole file use ptero_write_file.");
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
      "old_string wasn't found in the file. Re-read it (ptero_read_file) and copy the text exactly, including indentation." +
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

/** Light sanity checks after an edit; warnings, never blocks. */
export function syntaxWarning(path: string, text: string): string | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json")) {
    try {
      JSON.parse(text);
    } catch (e) {
      return `The file no longer parses as JSON (${(e as Error).message}).`;
    }
  }
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    const lines = splitLines(text);
    const tab = lines.findIndex((l) => /^\s*\t/.test(l));
    if (tab !== -1) return `Line ${tab + 1} is indented with a tab; YAML only allows spaces.`;
  }
  return undefined;
}

// --------------------------------------------------------------- guards --

export const WORLD_MARKERS = ["level.dat", "region", "DIM-1", "DIM1"];
export const DEFAULT_WORLD_NAMES = ["world", "world_nether", "world_the_end"];

/** The level-name from server.properties (default "world"). */
export function levelName(serverProperties: string | undefined): string {
  const m = /^\s*level-name\s*[=:]\s*(.*?)\s*$/m.exec(serverProperties ?? "");
  const name = m?.[1]?.replace(/\\(.)/g, "$1");
  return name || "world";
}

export function worldNames(serverProperties: string | undefined): Set<string> {
  const level = levelName(serverProperties);
  return new Set([...DEFAULT_WORLD_NAMES, level, `${level}_nether`, `${level}_the_end`].map((n) => n.toLowerCase()));
}

/** How far below a folder the world check looks, and how many folders it lists. */
export const WORLD_SCAN_DEPTH = 3;
export const WORLD_SCAN_MAX_DIRS = 100;

/**
 * Whether `dir` or a folder up to WORLD_SCAN_DEPTH levels below it holds
 * world markers, so moving or deleting a parent can't take a world with it.
 * Symlinks aren't followed. A tree too large to check is refused rather than
 * assumed safe.
 */
export async function holdsWorld(
  dir: string,
  list: (path: string) => Promise<{ name: string; isFile: boolean; isSymlink: boolean }[]>,
): Promise<boolean> {
  let level = [normalizePath(dir)];
  let listed = 0;
  for (let depth = 0; depth <= WORLD_SCAN_DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const p of level) {
      if (++listed > WORLD_SCAN_MAX_DIRS) {
        throw new ToolError(
          `${normalizePath(dir)} has too many sub-folders to check for worlds. Delete or move its sub-folders individually, or ask the user to do it in the panel.`,
        );
      }
      const entries = await list(p);
      if (entries.some((f) => WORLD_MARKERS.includes(f.name))) return true;
      for (const f of entries) if (!f.isFile && !f.isSymlink) next.push(p === "/" ? `/${f.name}` : `${p}/${f.name}`);
    }
    level = next;
  }
  return false;
}

const GUARD_MESSAGE =
  "World data and the server root can't be deleted or moved through these tools. Ask the user to do it in the panel (after taking a backup).";

/**
 * Refuses the server root, world folders (by name: level-name and its
 * _nether/_the_end, plus the defaults) and world markers (level.dat,
 * region/, DIM-1/) anywhere. `isWorldDir` reports a directory that holds
 * world markers (checked by listing it).
 */
export async function guardPath(path: string, names: Set<string>, isWorldDir: (path: string) => Promise<boolean>): Promise<void> {
  const p = normalizePath(path);
  if (p === "/") throw new ToolError(GUARD_MESSAGE);
  const segs = p.slice(1).split("/");
  const top = segs[0]?.toLowerCase() ?? "";
  if (segs.length === 1 && names.has(top)) throw new ToolError(`${p} is a world folder. ${GUARD_MESSAGE}`);
  const base = segs[segs.length - 1] ?? "";
  if (WORLD_MARKERS.includes(base)) throw new ToolError(`${p} is world data. ${GUARD_MESSAGE}`);
  if (await isWorldDir(p)) throw new ToolError(`${p} holds a world (level.dat or region files). ${GUARD_MESSAGE}`);
}
