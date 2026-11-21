/**
 * Code map storage, one folder per tracked repo under $DATA_DIR/codemap/<id>/:
 *
 *   map.md, meta.json       the published map and what it describes
 *   parts/<name>.md         the map's other documents (e.g. one per package of a monorepo)
 *   draft.md, run.json      only while an update run is active
 *   draft-parts/<name>.md   the run's drafts of the parts
 *   history/<rev>.md|.json  the last HISTORY_KEEP published revisions
 *   history/<rev>.parts.json  their parts ({ name: text })
 *
 * Every write goes to a temp file and is renamed into place, so readers see
 * the old map or the new one, never half of one. Calls are synchronous: the
 * hub is one process, so each operation is atomic with respect to the others.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ToolError } from "../../errors.js";

export const MAX_MAP_BYTES = 256 * 1024;
/** Parts per map, and all of a map's documents together. */
export const MAX_PARTS = 32;
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const PART_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const HISTORY_KEEP = 5;
export const DEFAULT_RUN_TTL_MS = 60 * 60_000;
export const MAX_RUN_TTL_MS = 4 * 60 * 60_000;
export const REPO_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SHA = /^[0-9a-f]{7,64}$/;

/** The sections every map has, in order. publish refuses a map missing one. */
export const REQUIRED_HEADINGS = [
  "Purpose",
  "Layout",
  "Components",
  "Data and state",
  "Interfaces",
  "Build, test, run",
  "Conventions and gotchas",
  "Where to start for common tasks",
] as const;

export interface MapMeta {
  /** The commit the map describes. */
  commit: string;
  mappedAt: number;
  revision: number;
  runId?: string;
  /** What the run that published it changed. */
  summary: string;
  bytes: number;
  env?: string;
  /** The map's other documents, by name. */
  parts?: { name: string; bytes: number }[];
}

export interface RunRecord {
  runId: string;
  tokenHash: string;
  repo: string;
  env: string;
  targetSha: string;
  baseSha?: string;
  /** Whole-map writes allowed (first map, or the admin's Rebuild). */
  rebuild: boolean;
  startedAt: number;
  expiresAt: number;
  edits: number;
  writes: number;
}

export type RunState = "running" | "expired" | "published" | "cancelled" | "unknown";

export interface RunStatus {
  state: RunState;
  repo?: string;
  revision?: number;
  commit?: string;
  edits?: number;
  writes?: number;
  startedAt?: number;
  expiresAt?: number;
}

export function checkPartName(name: string): string {
  if (!PART_NAME.test(name)) throw new ToolError(`"${name}" isn't a valid part name: lowercase letters, digits and . _ - (up to 64), e.g. "apps-dashboard".`);
  return name;
}

export function hashRunToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Missing headings, in REQUIRED_HEADINGS order. */
export function missingHeadings(text: string): string[] {
  const have = new Set(
    text
      .split(/\r?\n/)
      .map((l) => /^##\s+(.+?)\s*#*\s*$/.exec(l)?.[1]?.toLowerCase())
      .filter((h): h is string => !!h),
  );
  return REQUIRED_HEADINGS.filter((h) => !have.has(h.toLowerCase()));
}

export class CodemapStore {
  /** Runs the store ended, so run-status can tell "cancelled" from "unknown". Bounded. */
  private readonly ended = new Map<string, "cancelled" | "published">();

  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  private dir(repo: string): string {
    if (!REPO_ID.test(repo)) throw new ToolError(`"${repo}" isn't a valid repo id.`);
    return path.join(this.root, repo);
  }

  private file(repo: string, name: string): string {
    return path.join(this.dir(repo), name);
  }

  private read(file: string): string | undefined {
    try {
      return readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  }

  private readJson<T>(file: string): T | undefined {
    const raw = this.read(file);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private write(file: string, content: string): void {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, file);
  }

  private remove(file: string): void {
    rmSync(file, { force: true });
  }

  private markEnded(runId: string, how: "cancelled" | "published"): void {
    this.ended.set(runId, how);
    if (this.ended.size > 500) this.ended.delete(this.ended.keys().next().value as string);
  }

  // ------------------------------------------------------------ maps --

  map(repo: string): { text: string; meta: MapMeta } | undefined {
    const meta = this.readJson<MapMeta>(this.file(repo, "meta.json"));
    const text = this.read(this.file(repo, "map.md"));
    return meta && text !== undefined ? { text, meta } : undefined;
  }

  meta(repo: string): MapMeta | undefined {
    return this.readJson<MapMeta>(this.file(repo, "meta.json"));
  }

  /** A published part's text. */
  part(repo: string, name: string): string | undefined {
    return this.read(this.file(repo, `parts/${checkPartName(name)}.md`));
  }

  /** Every published part's text, by name. */
  parts(repo: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const p of this.meta(repo)?.parts ?? []) {
      const text = this.part(repo, p.name);
      if (text !== undefined) out[p.name] = text;
    }
    return out;
  }

  private listDir(dir: string): string[] {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  }

  history(repo: string): MapMeta[] {
    let names: string[];
    try {
      names = readdirSync(this.file(repo, "history"));
    } catch {
      return [];
    }
    return names
      .filter((n) => /^\d+\.json$/.test(n))
      .map((n) => this.readJson<MapMeta>(this.file(repo, `history/${n}`)))
      .filter((m): m is MapMeta => !!m)
      .sort((a, b) => b.revision - a.revision);
  }

  historyText(repo: string, revision: number): string | undefined {
    return this.read(this.file(repo, `history/${revision}.md`));
  }

  /** Repo ids that have a folder (maps, runs or history). */
  repos(): string[] {
    try {
      return readdirSync(this.root).filter((n) => REPO_ID.test(n) && statSync(path.join(this.root, n)).isDirectory());
    } catch {
      return [];
    }
  }

  private publishText(repo: string, text: string, meta: Omit<MapMeta, "revision" | "bytes" | "parts">, parts: Record<string, string> = {}): MapMeta {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_MAP_BYTES) {
      throw new ToolError(`The map is ${Math.ceil(bytes / 1024)} KB; the limit is ${MAX_MAP_BYTES / 1024} KB. Shorten it, or move detail into parts (one per package).`);
    }
    const names = Object.keys(parts).sort();
    if (names.length > MAX_PARTS) throw new ToolError(`The map has ${names.length} parts; the limit is ${MAX_PARTS}. Merge small ones.`);
    let total = bytes;
    const partMeta = names.map((name) => {
      const b = Buffer.byteLength(parts[name] ?? "", "utf8");
      if (b > MAX_MAP_BYTES) throw new ToolError(`Part ${name} is ${Math.ceil(b / 1024)} KB; each part is limited to ${MAX_MAP_BYTES / 1024} KB. Split it.`);
      total += b;
      return { name, bytes: b };
    });
    if (total > MAX_TOTAL_BYTES) throw new ToolError(`The map and its parts are ${Math.ceil(total / 1024)} KB together; the limit is ${MAX_TOTAL_BYTES / 1024} KB. Keep entries short.`);
    const revision = (this.meta(repo)?.revision ?? 0) + 1;
    const full: MapMeta = { ...meta, revision, bytes, ...(partMeta.length ? { parts: partMeta } : {}) };
    // History first: if the hub dies mid-publish the old map is still whole.
    this.write(this.file(repo, `history/${revision}.md`), text);
    if (names.length) this.write(this.file(repo, `history/${revision}.parts.json`), JSON.stringify(parts));
    this.write(this.file(repo, `history/${revision}.json`), JSON.stringify(full));
    // Parts before the meta that lists them: readers go by the meta, so they see old or new parts.
    for (const name of names) this.write(this.file(repo, `parts/${name}.md`), parts[name] ?? "");
    this.write(this.file(repo, "map.md"), text);
    this.write(this.file(repo, "meta.json"), JSON.stringify(full));
    for (const f of this.listDir(this.file(repo, "parts"))) {
      if (f.endsWith(".md") && !names.includes(f.slice(0, -3))) this.remove(this.file(repo, `parts/${f}`));
    }
    for (const old of this.history(repo).slice(HISTORY_KEEP)) {
      this.remove(this.file(repo, `history/${old.revision}.md`));
      this.remove(this.file(repo, `history/${old.revision}.json`));
      this.remove(this.file(repo, `history/${old.revision}.parts.json`));
    }
    return full;
  }

  /** An old revision's parts. */
  historyParts(repo: string, revision: number): Record<string, string> {
    return this.readJson<Record<string, string>>(this.file(repo, `history/${revision}.parts.json`)) ?? {};
  }

  /** Publishes an old revision's text and commit again, as a new revision. */
  rollback(repo: string, revision: number): MapMeta {
    const old = this.history(repo).find((m) => m.revision === revision);
    const text = this.historyText(repo, revision);
    if (!old || text === undefined) throw new ToolError(`Revision ${revision} of ${repo} isn't in its history any more.`);
    this.cancelRun(repo);
    return this.publishText(repo, text, { commit: old.commit, mappedAt: old.mappedAt, summary: `Rolled back to revision ${revision}.`, env: old.env }, this.historyParts(repo, revision));
  }

  deleteRepo(repo: string): void {
    const run = this.run(repo);
    if (run) this.markEnded(run.runId, "cancelled");
    rmSync(this.dir(repo), { recursive: true, force: true });
  }

  // ------------------------------------------------------------ runs --

  run(repo: string): RunRecord | undefined {
    return this.readJson<RunRecord>(this.file(repo, "run.json"));
  }

  /** The active (unexpired) run, if any. */
  activeRun(repo: string): RunRecord | undefined {
    const r = this.run(repo);
    return r && r.expiresAt > this.now() ? r : undefined;
  }

  /** Whether `env` has an active run on any repo (so it gets the writer tools). */
  envHasRun(env: string): boolean {
    return this.repos().some((id) => this.activeRun(id)?.env === env);
  }

  /**
   * Starts a run, replacing any earlier one for the repo. The draft starts as
   * the published map (empty for a rebuild or a first map). Returns the token
   * the mapping agent passes to the writer tools.
   */
  startRun(input: { repo: string; env: string; targetSha: string; baseSha?: string; rebuild?: boolean; ttlMs?: number }): { token: string; run: RunRecord; hasMap: boolean } {
    const existing = this.run(input.repo);
    if (existing) this.markEnded(existing.runId, "cancelled");
    const published = this.map(input.repo);
    const rebuild = input.rebuild === true || !published;
    const token = `cmr_${randomBytes(24).toString("base64url")}`;
    const now = this.now();
    const ttl = Math.min(Math.max(input.ttlMs ?? DEFAULT_RUN_TTL_MS, 60_000), MAX_RUN_TTL_MS);
    const run: RunRecord = {
      runId: randomBytes(9).toString("base64url"),
      tokenHash: hashRunToken(token),
      repo: input.repo,
      env: input.env,
      targetSha: input.targetSha,
      ...(input.baseSha ? { baseSha: input.baseSha } : {}),
      rebuild,
      startedAt: now,
      expiresAt: now + ttl,
      edits: 0,
      writes: 0,
    };
    this.write(this.file(input.repo, "draft.md"), rebuild ? "" : (published?.text ?? ""));
    rmSync(this.file(input.repo, "draft-parts"), { recursive: true, force: true });
    if (!rebuild) for (const [name, text] of Object.entries(this.parts(input.repo))) this.write(this.file(input.repo, `draft-parts/${name}.md`), text);
    this.write(this.file(input.repo, "run.json"), JSON.stringify(run));
    return { token, run, hasMap: !!published };
  }

  /** Ends the repo's run without publishing; the published map stays. */
  cancelRun(repo: string, runId?: string): boolean {
    const run = this.run(repo);
    if (!run || (runId && run.runId !== runId)) return false;
    this.markEnded(run.runId, "cancelled");
    this.remove(this.file(repo, "run.json"));
    this.remove(this.file(repo, "draft.md"));
    rmSync(this.file(repo, "draft-parts"), { recursive: true, force: true });
    return true;
  }

  runStatus(runId: string): RunStatus {
    for (const repo of this.repos()) {
      const run = this.run(repo);
      if (run?.runId === runId) {
        return {
          state: run.expiresAt > this.now() ? "running" : "expired",
          repo,
          edits: run.edits,
          writes: run.writes,
          startedAt: run.startedAt,
          expiresAt: run.expiresAt,
        };
      }
      const meta = this.meta(repo);
      if (meta?.runId === runId) return { state: "published", repo, revision: meta.revision, commit: meta.commit };
    }
    return { state: this.ended.get(runId) === "cancelled" ? "cancelled" : "unknown" };
  }

  /**
   * The run a writer tool's token belongs to. It must be the repo's current
   * run, unexpired, and started for the calling environment.
   */
  authorize(token: string, env: string): RunRecord {
    if (typeof token !== "string" || !token.startsWith("cmr_")) {
      throw new ToolError("That isn't a code map run token. Only the mapping run started by T3 Manager can change a map; to read one use codemap_get.");
    }
    const hash = hashRunToken(token);
    for (const repo of this.repos()) {
      const run = this.run(repo);
      if (!run || !sameHash(run.tokenHash, hash)) continue;
      if (run.env !== env) throw new ToolError("This run token was issued to another environment.");
      if (run.expiresAt <= this.now()) throw new ToolError("This mapping run has expired. Stop here; T3 Manager starts a new run for the next commit.");
      return run;
    }
    throw new ToolError("This mapping run is no longer active (it was replaced, cancelled or already published). Stop here.");
  }

  draft(run: RunRecord): string {
    return this.read(this.file(run.repo, "draft.md")) ?? "";
  }

  saveDraft(run: RunRecord, text: string, kind: "edit" | "write", part?: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    const what = part ? `part ${part}` : "the map";
    if (bytes > MAX_MAP_BYTES) throw new ToolError(`That would make ${what} ${Math.ceil(bytes / 1024)} KB; the limit is ${MAX_MAP_BYTES / 1024} KB. Keep entries short${part ? " or split the part" : ", or move detail into parts"}.`);
    if (part) {
      const names = this.draftPartNames(run);
      if (!names.includes(checkPartName(part)) && names.length >= MAX_PARTS) throw new ToolError(`A map has at most ${MAX_PARTS} parts. Add to an existing one.`);
      this.write(this.file(run.repo, `draft-parts/${part}.md`), text);
    } else {
      this.write(this.file(run.repo, "draft.md"), text);
    }
    const next = { ...run, edits: run.edits + (kind === "edit" ? 1 : 0), writes: run.writes + (kind === "write" ? 1 : 0) };
    this.write(this.file(run.repo, "run.json"), JSON.stringify(next));
  }

  draftPartNames(run: RunRecord): string[] {
    return this.listDir(this.file(run.repo, "draft-parts"))
      .filter((f) => f.endsWith(".md") && PART_NAME.test(f.slice(0, -3)))
      .map((f) => f.slice(0, -3))
      .sort();
  }

  draftPart(run: RunRecord, name: string): string | undefined {
    return this.read(this.file(run.repo, `draft-parts/${checkPartName(name)}.md`));
  }

  deleteDraftPart(run: RunRecord, name: string): boolean {
    const file = this.file(run.repo, `draft-parts/${checkPartName(name)}.md`);
    if (this.read(file) === undefined) return false;
    this.remove(file);
    this.write(this.file(run.repo, "run.json"), JSON.stringify({ ...run, edits: run.edits + 1 }));
    return true;
  }

  /** Swaps the draft in as the published map for the run's target commit, and ends the run. */
  publish(run: RunRecord, summary: string): MapMeta {
    const text = this.draft(run);
    if (!text.trim()) throw new ToolError("The draft is empty. Write the map first (codemap_write for a new map, codemap_edit otherwise).");
    const missing = missingHeadings(text);
    if (missing.length) throw new ToolError(`The map is missing these sections (as "## <name>" headings): ${missing.join(", ")}. Add them, then publish again.`);
    const parts: Record<string, string> = {};
    for (const name of this.draftPartNames(run)) {
      const t = this.draftPart(run, name) ?? "";
      if (t.trim()) parts[name] = t;
    }
    const meta = this.publishText(run.repo, text, { commit: run.targetSha, mappedAt: this.now(), runId: run.runId, summary: summary.trim().slice(0, 2000), env: run.env }, parts);
    this.markEnded(run.runId, "published");
    this.remove(this.file(run.repo, "run.json"));
    this.remove(this.file(run.repo, "draft.md"));
    rmSync(this.file(run.repo, "draft-parts"), { recursive: true, force: true });
    return meta;
  }
}
