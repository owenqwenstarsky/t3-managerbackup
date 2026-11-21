/**
 * What agents (and admins, through the hub) changed: Pterodactyl tool calls
 * that aren't read-only, sandbox creates, commands and deletes. Entries get a
 * sequence number and are kept in memory and in $DATA_DIR/audit.jsonl, so
 * the dashboard can pull them (GET /admin/audit?after=<seq>) into its
 * audit_log even across a hub restart. `epoch` changes when the file is new,
 * so the dashboard knows to start its cursor again.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const AUDIT_KEEP = 10_000;
/** Rewrite the file once it holds this many lines. */
const COMPACT_AT = 2 * AUDIT_KEEP;
const MAX_STRING = 300;
const MAX_DEPTH = 4;
const MAX_KEYS = 30;
/** Argument names whose values never go into the log. */
const SECRET_KEY = /pass(word)?|secret|token|api[-_]?key|authorization|credential/i;
/** Argument names whose values are file contents: only their size is logged. */
const CONTENT_KEY = /^(content|contents|data|body|new_string|old_string|newString|oldString|envVars|env)$/;

export interface AuditInput {
  env?: string;
  module: string;
  /** Tool or route name, e.g. ptero_power, sandbox.create. */
  action: string;
  /** What it acted on (server, sandbox id). */
  target?: string;
  /** A summary of the arguments (see summarizeArgs). */
  detail?: Record<string, unknown>;
  outcome: "ok" | "error";
  error?: string;
  /** Who acted: an environment's agent (default), an admin through the dashboard, or the hub itself (cleanup). */
  by?: "agent" | "admin" | "hub";
}

export interface AuditEntry extends AuditInput {
  seq: number;
  at: number;
}

function clip(s: string, n = MAX_STRING): string {
  return s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s;
}

function summarize(v: unknown, key: string, depth: number): unknown {
  if (SECRET_KEY.test(key)) return "[redacted]";
  if (CONTENT_KEY.test(key)) {
    if (typeof v === "string") return `[${v.length} chars]`;
    if (v && typeof v === "object") return `[${Object.keys(v).length} entries]`;
  }
  if (typeof v === "string") return clip(v);
  if (typeof v === "number" || typeof v === "boolean" || v === null || v === undefined) return v;
  if (depth >= MAX_DEPTH) return "[…]";
  if (Array.isArray(v)) return v.slice(0, MAX_KEYS).map((x) => summarize(x, key, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v).slice(0, MAX_KEYS)) out[k] = summarize(x, k, depth + 1);
    return out;
  }
  return String(v);
}

/** Tool arguments as they go into the log: secrets dropped, contents reduced to a size, long strings cut. */
export function summarizeArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  return summarize(args, "", 0) as Record<string, unknown>;
}

export class AuditLog {
  private entries: AuditEntry[] = [];
  private seq = 0;
  private lines = 0;
  epoch: string = randomUUID();

  constructor(
    private readonly dataDir: string | undefined,
    private readonly now: () => number = Date.now,
    private readonly log: (msg: string) => void = () => {},
  ) {
    this.load();
  }

  private get file(): string | undefined {
    return this.dataDir ? path.join(this.dataDir, "audit.jsonl") : undefined;
  }

  private load(): void {
    const file = this.file;
    if (!file) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      this.writeHeader();
      return;
    }
    const lines = text.split("\n").filter(Boolean);
    const out: AuditEntry[] = [];
    let epoch: string | undefined;
    for (const line of lines) {
      try {
        const v = JSON.parse(line) as AuditEntry & { epoch?: string };
        if (typeof v.epoch === "string" && v.seq === undefined) epoch = v.epoch;
        else if (typeof v.seq === "number") out.push(v);
      } catch {
        // a torn last line after a crash: skip it
      }
    }
    if (!epoch) {
      this.writeHeader();
      return;
    }
    this.epoch = epoch;
    this.entries = out.slice(-AUDIT_KEEP);
    this.seq = out.reduce((m, e) => Math.max(m, e.seq), 0);
    this.lines = lines.length;
  }

  private writeHeader(): void {
    const file = this.file;
    if (!file || !this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ epoch: this.epoch })}\n`, { mode: 0o600 });
    this.lines = 1;
  }

  record(input: AuditInput): AuditEntry {
    const entry: AuditEntry = { ...input, error: input.error ? clip(input.error, 500) : undefined, seq: ++this.seq, at: this.now() };
    this.entries.push(entry);
    if (this.entries.length > AUDIT_KEEP) this.entries.splice(0, this.entries.length - AUDIT_KEEP);
    const file = this.file;
    if (file) {
      try {
        appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
        if (++this.lines >= COMPACT_AT) this.compact();
      } catch (e) {
        this.log(`couldn't write the audit log: ${(e as Error).message}`);
      }
    }
    return entry;
  }

  private compact(): void {
    const file = this.file;
    if (!file) return;
    const tmp = `${file}.tmp`;
    const body = [JSON.stringify({ epoch: this.epoch }), ...this.entries.map((e) => JSON.stringify(e))].join("\n");
    writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
    // Atomic: a crash leaves either the old file or the new one, and both load.
    renameSync(tmp, file);
    this.lines = this.entries.length + 1;
  }

  /** Entries after `after`, oldest first. */
  since(after: number, limit = 500): { epoch: string; head: number; entries: AuditEntry[] } {
    const out = this.entries.filter((e) => e.seq > after).slice(0, Math.max(1, Math.min(limit, 1000)));
    return { epoch: this.epoch, head: this.seq, entries: out };
  }
}
