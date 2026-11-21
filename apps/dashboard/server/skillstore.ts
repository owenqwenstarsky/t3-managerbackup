/**
 * The global skills on disk: <dataDir>/skills/<name>/<path>. Every change is
 * checked against SKILL_LIMITS first, and writes go through a temp file.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import type { TarFile } from "./docker.js";
import { HttpError } from "./httperror.js";
import {
  GENERATION_FILES,
  SKILL_FILE,
  SKILL_LIMITS,
  SKILLS_DIR,
  formatBytes,
  isJunkPath,
  isTextPath,
  normalizeSkillPath,
  parseFrontmatter,
  skillIssues,
  skillTemplate,
  slugifySkillName,
  TMP_SUFFIX,
  validateSkillName,
  withFrontmatter,
  parseScope,
  SCOPES_FILE,
} from "./skills.js";
import type { SkillFileInfo, SkillSummary, SkillsUsage } from "./shared/types.js";
import { readZip, writeZip, ZipError, type ZipEntry } from "./zip.js";

export interface ImportFile {
  path: string;
  data: Buffer;
}

/** One generation of every skill, ready for the environments. */
export interface SkillBundle {
  gen: string;
  files: TarFile[];
  /** Every file, as <skill>/<path>. */
  paths: string[];
}

export interface ImportResult {
  /** Skills created or (with replace) replaced. */
  skills: string[];
  /** Files written. */
  files: number;
  /** Files left out: outside any skill folder, or upload clutter. */
  skipped: string[];
}

/** 409 with the names that already exist, so the page can ask to replace them. */
export class ConflictError extends HttpError {
  constructor(
    message: string,
    readonly conflicts: string[],
  ) {
    super(409, message);
  }
}

const bad = (message: string) => new HttpError(400, message);

function mustPath(raw: string): string {
  const r = normalizeSkillPath(raw);
  if ("error" in r) throw bad(r.error);
  return r.path;
}

function mustName(name: string): void {
  const err = validateSkillName(name);
  if (err) throw bad(err);
}

/** Text that is valid UTF-8 without NULs: opened in an editor. */
export function looksLikeText(buf: Buffer): boolean {
  if (buf.subarray(0, 8192).includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

export class SkillStore {
  /** Skills that Git sync owns (skillsgit.ts sets it), so the page can say so. */
  gitManaged: () => string[] = () => [];

  constructor(readonly root: string) {}

  private dir(name: string): string {
    return path.join(this.root, name);
  }

  private file(name: string, rel: string): string {
    const full = path.join(this.dir(name), rel);
    // normalizeSkillPath already rules out "..", this is the backstop.
    if (!full.startsWith(this.dir(name) + path.sep)) throw bad("Invalid path");
    return full;
  }

  names(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !validateSkillName(d.name))
      .map((d) => d.name)
      .sort();
  }

  exists(name: string): boolean {
    return !validateSkillName(name) && existsSync(this.dir(name));
  }

  private mustExist(name: string): void {
    mustName(name);
    if (!existsSync(this.dir(name))) throw new HttpError(404, `There's no skill called "${name}"`);
  }

  /** Every file of a skill, as paths relative to its folder. */
  private walk(name: string): { path: string; full: string; size: number; mtime: number }[] {
    const base = this.dir(name);
    const out: { path: string; full: string; size: number; mtime: number }[] = [];
    const visit = (dir: string, rel: string) => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${d.name}` : d.name;
        const full = path.join(dir, d.name);
        if (d.isDirectory()) visit(full, r);
        else if (d.isFile() && !d.name.endsWith(TMP_SUFFIX)) {
          const st = statSync(full);
          out.push({ path: r, full, size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    if (existsSync(base)) visit(base, "");
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  summary(name: string): SkillSummary {
    const files = this.walk(name);
    const skillMd = files.find((f) => f.path === SKILL_FILE);
    const text = skillMd ? readFileSync(skillMd.full, "utf8") : undefined;
    const fm = text !== undefined ? parseFrontmatter(text) : undefined;
    const infos: SkillFileInfo[] = files.map((f) => ({ path: f.path, size: f.size, updatedAt: Math.round(f.mtime), text: isTextPath(f.path) }));
    const scope = fm ? parseScope(fm) : null;
    return {
      name,
      description: fm?.description,
      ...(scope ? { scope: scope.tags } : {}),
      ...(this.gitManaged().includes(name) ? { source: "git" as const } : {}),
      files: infos,
      size: files.reduce((n, f) => n + f.size, 0),
      updatedAt: Math.round(Math.max(0, ...files.map((f) => f.mtime))),
      issues: skillIssues(name, text),
    };
  }

  list(): SkillSummary[] {
    return this.names().map((n) => this.summary(n));
  }

  usage(skills = this.list()): SkillsUsage {
    return {
      skills: skills.length,
      bytes: skills.reduce((n, s) => n + s.size, 0),
      limits: SKILL_LIMITS,
    };
  }

  read(name: string, rel: string): { path: string; size: number; encoding: "utf8" | "base64"; content: string } {
    this.mustExist(name);
    const p = mustPath(rel);
    const full = this.file(name, p);
    if (!existsSync(full) || !statSync(full).isFile()) throw new HttpError(404, `${name}/${p} doesn't exist`);
    const buf = readFileSync(full);
    const text = looksLikeText(buf);
    return { path: p, size: buf.length, encoding: text ? "utf8" : "base64", content: buf.toString(text ? "utf8" : "base64") };
  }

  raw(name: string, rel: string): { path: string; data: Buffer } {
    this.mustExist(name);
    const p = mustPath(rel);
    const full = this.file(name, p);
    if (!existsSync(full) || !statSync(full).isFile()) throw new HttpError(404, `${name}/${p} doesn't exist`);
    return { path: p, data: readFileSync(full) };
  }

  /**
   * Checks the limits as if `changes` were applied to skill `name`: path →
   * new size, or null for a removed file. `replaceSkill` starts from empty.
   */
  private checkLimits(name: string, changes: Map<string, number | null>, opts: { newSkill?: boolean; replaceSkill?: boolean } = {}): void {
    const L = SKILL_LIMITS;
    const existing = opts.replaceSkill ? [] : this.walk(name);
    const sizes = new Map(existing.map((f) => [f.path, f.size]));
    for (const [p, size] of changes) {
      if (size === null) sizes.delete(p);
      else {
        if (size > L.maxFileBytes) throw bad(`${p} is ${formatBytes(size)}; files are limited to ${formatBytes(L.maxFileBytes)}`);
        sizes.set(p, size);
      }
    }
    // A file can't sit where a folder is, or the other way round.
    const all = [...sizes.keys()];
    const set = new Set(all);
    for (const p of all) {
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join("/");
        if (set.has(prefix)) throw bad(`${prefix} is a file, so it can't also be a folder (${p})`);
      }
    }
    if (sizes.size > L.maxFilesPerSkill) throw bad(`A skill can have at most ${L.maxFilesPerSkill} files`);
    const skillBytes = [...sizes.values()].reduce((n, s) => n + s, 0);
    if (skillBytes > L.maxSkillBytes) throw bad(`That would make "${name}" ${formatBytes(skillBytes)}; skills are limited to ${formatBytes(L.maxSkillBytes)}`);
    const others = this.names()
      .filter((n) => n !== name)
      .reduce((n, s) => n + this.walk(s).reduce((m, f) => m + f.size, 0), 0);
    if (others + skillBytes > L.maxTotalBytes) throw bad(`All skills together are limited to ${formatBytes(L.maxTotalBytes)}`);
    if (opts.newSkill && this.names().length >= L.maxSkills) throw bad(`You can have at most ${L.maxSkills} skills`);
  }

  private writeRaw(name: string, rel: string, data: Buffer): void {
    const full = this.file(name, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    const tmp = `${full}${TMP_SUFFIX}`;
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, full);
  }

  /** Removes empty folders left behind under a skill. */
  private pruneEmpty(name: string): void {
    const visit = (dir: string): boolean => {
      let empty = true;
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory() && visit(path.join(dir, d.name))) rmSync(path.join(dir, d.name), { recursive: true });
        else empty = false;
      }
      return empty;
    };
    if (existsSync(this.dir(name))) visit(this.dir(name));
  }

  create(name: string, description: string): void {
    mustName(name);
    if (existsSync(this.dir(name))) throw new ConflictError(`There's already a skill called "${name}"`, [name]);
    const desc = description.trim().replace(/\s+/g, " ");
    if (desc.length > SKILL_LIMITS.maxDescriptionLength) throw bad(`Descriptions are limited to ${SKILL_LIMITS.maxDescriptionLength} characters`);
    const content = Buffer.from(skillTemplate(name, desc || "Describe what this skill does and when an agent should use it."));
    this.checkLimits(name, new Map([[SKILL_FILE, content.length]]), { newSkill: true });
    mkdirSync(this.dir(name), { recursive: true, mode: 0o700 });
    this.writeRaw(name, SKILL_FILE, content);
  }

  /** Creates or overwrites one file. `create` refuses to overwrite. */
  writeFile(name: string, rel: string, data: Buffer, opts: { create?: boolean } = {}): string {
    this.mustExist(name);
    const p = mustPath(rel);
    if (opts.create && existsSync(this.file(name, p))) throw new ConflictError(`${p} already exists`, [p]);
    this.checkLimits(name, new Map([[p, data.length]]));
    this.writeRaw(name, p, data);
    return p;
  }

  deleteFile(name: string, rel: string): void {
    this.mustExist(name);
    const p = mustPath(rel);
    if (p === SKILL_FILE) throw bad("A skill needs its SKILL.md. Delete the whole skill instead.");
    const full = this.file(name, p);
    if (!existsSync(full)) throw new HttpError(404, `${name}/${p} doesn't exist`);
    // A folder deletes everything in it.
    rmSync(full, { recursive: true });
    this.pruneEmpty(name);
  }

  /** Renames or moves a file (or a folder, with everything in it) inside a skill. */
  move(name: string, fromRaw: string, toRaw: string): string {
    this.mustExist(name);
    const from = mustPath(fromRaw);
    const to = mustPath(toRaw);
    if (from === to) return to;
    if (from === SKILL_FILE) throw bad("SKILL.md can't be renamed: agents look for that exact name");
    const files = this.walk(name);
    const moving = files.filter((f) => f.path === from || f.path.startsWith(`${from}/`));
    if (!moving.length) throw new HttpError(404, `${name}/${from} doesn't exist`);
    if (to.startsWith(`${from}/`)) throw bad("A folder can't be moved into itself");
    const changes = new Map<string, number | null>();
    for (const f of moving) changes.set(f.path, null);
    for (const f of moving) {
      const dest = to + f.path.slice(from.length);
      if (files.some((x) => x.path === dest) && !changes.has(dest)) throw new ConflictError(`${dest} already exists`, [dest]);
      changes.set(dest, f.size);
    }
    if (changes.has(SKILL_FILE) && changes.get(SKILL_FILE) !== null && !moving.some((f) => f.path === SKILL_FILE)) {
      throw bad("Another file can't become SKILL.md by moving; edit SKILL.md instead");
    }
    this.checkLimits(name, changes);
    for (const f of moving) {
      const dest = this.file(name, to + f.path.slice(from.length));
      mkdirSync(path.dirname(dest), { recursive: true });
      renameSync(f.full, dest);
    }
    this.pruneEmpty(name);
    return to;
  }

  /** Renames a skill's folder and the name in its SKILL.md. */
  rename(from: string, to: string): void {
    this.mustExist(from);
    mustName(to);
    if (from === to) return;
    if (existsSync(this.dir(to))) throw new ConflictError(`There's already a skill called "${to}"`, [to]);
    renameSync(this.dir(from), this.dir(to));
    const md = this.file(to, SKILL_FILE);
    if (existsSync(md)) {
      const text = readFileSync(md, "utf8");
      const fm = parseFrontmatter(text);
      if (fm.head !== null && fm.name === from && fm.description !== undefined) {
        this.writeRaw(to, SKILL_FILE, Buffer.from(withFrontmatter(text, { name: to, description: fm.description })));
      }
    }
  }

  deleteSkill(name: string): void {
    this.mustExist(name);
    rmSync(this.dir(name), { recursive: true });
  }

  /**
   * Adds uploaded files. With `into`, they go into that skill (under `dir`).
   * Otherwise they're grouped into skills by their SKILL.md files: each
   * SKILL.md's folder is a skill (a SKILL.md at the top takes its name from
   * its frontmatter, or `fallbackName`). Zip files are unpacked first.
   * Existing skills (or files, with `into`) need `replace`.
   */
  import(input: ImportFile[], opts: { into?: { skill: string; dir?: string }; replace?: boolean; fallbackName?: string }): ImportResult {
    const skipped: string[] = [];
    const L = SKILL_LIMITS;
    // Unpack zips (not when adding files to a skill: there a zip is just a file).
    // One budget for the whole upload, so many small zips can't add up to more
    // than the skills could ever hold (every zip unpacks into memory).
    let budget = L.maxTotalBytes;
    let entryBudget = L.maxFilesPerSkill * 10;
    const tooBig = `The upload unpacks to more than ${formatBytes(L.maxTotalBytes)}, the limit for all skills together`;
    let files: ImportFile[] = [];
    for (const f of input) {
      if (!opts.into && /\.zip$/i.test(f.path)) {
        if (entryBudget <= 0) throw bad(`The upload has more than ${L.maxFilesPerSkill * 10} files`);
        let entries: ZipEntry[];
        try {
          entries = readZip(f.data, { maxEntryBytes: L.maxFileBytes, maxTotalBytes: budget, maxEntries: entryBudget, totalError: tooBig });
        } catch (e) {
          throw bad(e instanceof ZipError ? `${f.path}: ${e.message}` : `${f.path} couldn't be read`);
        }
        budget -= entries.reduce((n, e) => n + e.data.length, 0);
        entryBudget -= entries.length;
        // A zip with SKILL.md at its top is named after the zip.
        const stem = slugifySkillName(path.posix.basename(f.path));
        const top = entries.some((e) => e.path.replace(/^\.?\/+/, "") === SKILL_FILE);
        for (const e of entries) files.push({ path: top && input.length > 1 ? `${stem}/${e.path}` : e.path, data: e.data });
        if (top && input.length === 1) opts = { ...opts, fallbackName: opts.fallbackName ?? stem };
      } else {
        budget -= f.data.length;
        if (budget < 0) throw bad(tooBig);
        files.push(f);
      }
    }
    files = files
      .map((f) => ({ ...f, path: f.path.replace(/\\/g, "/").replace(/^\.?\/+/, "") }))
      .filter((f) => {
        if (isJunkPath(f.path) || !f.path || f.path.endsWith("/")) {
          if (f.path && !f.path.endsWith("/")) skipped.push(f.path);
          return false;
        }
        return true;
      });
    if (!files.length) throw bad("There were no files to upload");

    if (opts.into) {
      const { skill } = opts.into;
      this.mustExist(skill);
      const dir = opts.into.dir ? mustPath(opts.into.dir) : "";
      const placed = files.map((f) => ({ path: mustPath(dir ? `${dir}/${f.path}` : f.path), data: f.data }));
      const existing = new Set(this.walk(skill).map((f) => f.path));
      const clashes = placed.filter((f) => existing.has(f.path)).map((f) => f.path);
      if (clashes.length && !opts.replace) throw new ConflictError(`${clashes.length === 1 ? `${clashes[0]} already exists` : `${clashes.length} files already exist`}`, clashes);
      this.checkLimits(skill, new Map(placed.map((f) => [f.path, f.data.length])));
      for (const f of placed) this.writeRaw(skill, f.path, f.data);
      return { skills: [skill], files: placed.length, skipped };
    }

    // Group by SKILL.md: the deepest SKILL.md folder above a file owns it.
    const roots = files
      .filter((f) => path.posix.basename(f.path) === SKILL_FILE)
      .map((f) => path.posix.dirname(f.path))
      .map((d) => (d === "." ? "" : d))
      .sort((a, b) => b.length - a.length);
    if (!roots.length) throw bad("No SKILL.md found. A skill is a folder with a SKILL.md in it; upload that folder, or a zip of it.");
    const groups = new Map<string, ImportFile[]>();
    for (const f of files) {
      const root = roots.find((r) => r === "" || f.path.startsWith(`${r}/`));
      if (root === undefined) {
        skipped.push(f.path);
        continue;
      }
      const rel = root ? f.path.slice(root.length + 1) : f.path;
      groups.set(root, [...(groups.get(root) ?? []), { path: rel, data: f.data }]);
    }
    const plan: { name: string; files: { path: string; data: Buffer }[] }[] = [];
    for (const [root, group] of groups) {
      let name = root ? slugifySkillName(path.posix.basename(root)) : "";
      if (!name) {
        const md = group.find((f) => f.path === SKILL_FILE)!;
        name = slugifySkillName(parseFrontmatter(md.data.toString("utf8")).name ?? "") || slugifySkillName(opts.fallbackName ?? "");
      }
      if (!name) throw bad("Couldn't tell what to call the uploaded skill: give its SKILL.md a name, or upload its folder");
      mustName(name);
      if (plan.some((p) => p.name === name)) throw bad(`The upload has two skills called "${name}"`);
      plan.push({ name, files: group.map((f) => ({ path: mustPath(f.path), data: f.data })) });
    }
    const clashes = plan.filter((p) => existsSync(this.dir(p.name))).map((p) => p.name);
    if (clashes.length && !opts.replace) {
      throw new ConflictError(clashes.length === 1 ? `There's already a skill called "${clashes[0]}"` : `${clashes.length} of these skills already exist`, clashes);
    }
    const newCount = plan.length - clashes.length;
    if (this.names().length + newCount > L.maxSkills) throw bad(`You can have at most ${L.maxSkills} skills`);
    // Check every skill on its own and all of them together before writing anything.
    let total = this.names()
      .filter((n) => !plan.some((p) => p.name === n))
      .reduce((n, s) => n + this.walk(s).reduce((m, f) => m + f.size, 0), 0);
    for (const p of plan) {
      this.checkLimits(p.name, new Map(p.files.map((f) => [f.path, f.data.length])), { replaceSkill: true });
      total += p.files.reduce((n, f) => n + f.data.length, 0);
    }
    if (total > L.maxTotalBytes) throw bad(`All skills together are limited to ${formatBytes(L.maxTotalBytes)}`);
    for (const p of plan) {
      // Write next to the old folder, then swap, so a failure leaves the old skill.
      const stage = path.join(this.root, `.import-${p.name}-${process.pid}`);
      rmSync(stage, { recursive: true, force: true });
      for (const f of p.files) {
        const full = path.join(stage, f.path);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, f.data, { mode: 0o600 });
      }
      rmSync(this.dir(p.name), { recursive: true, force: true });
      renameSync(stage, this.dir(p.name));
    }
    return { skills: plan.map((p) => p.name).sort(), files: plan.reduce((n, p) => n + p.files.length, 0), skipped };
  }

  /** A skill as a zip with its folder at the top (what import expects back). */
  zip(name: string): Buffer {
    this.mustExist(name);
    return writeZip(this.walk(name).map((f) => ({ path: `${name}/${f.path}`, data: readFileSync(f.full) })));
  }

  /** The generation id: a hash of every skill's files. */
  generation(): string {
    return this.bundle().gen;
  }

  /** The tar entries for an environment (extracted at /). */
  tarFiles(): TarFile[] {
    return this.bundle().files;
  }

  /**
   * Everything an environment needs, reading each file once: the generation
   * id (a content hash), its tar entries (extracted at /) and its file list.
   * The list is also written as <generation>/.files, so the dashboard can
   * empty an old generation's files in a stopped environment, where it can't
   * delete them.
   */
  bundle(): SkillBundle {
    const h = createHash("sha256");
    const skills = this.names().map((name) => ({
      name,
      files: this.walk(name).map((f) => {
        const data = readFileSync(f.full);
        h.update(`${name}/${f.path}\0`);
        h.update(data);
        h.update("\0");
        return { path: f.path, data };
      }),
    }));
    // Who each skill is for (SKILL.md's t3m-scope), for agent-guidance.sh: "<skill>\t<tag>,<tag>".
    const scopes: string[] = [];
    for (const s of skills) {
      const md = s.files.find((f) => f.path === SKILL_FILE);
      const scope = md ? parseScope(parseFrontmatter(md.data.toString("utf8"))) : null;
      if (scope) scopes.push(`${s.name}\t${scope.tags.join(",")}`);
    }
    const gen = h.digest("hex").slice(0, 16);
    const base = SKILLS_DIR.replace(/^\//, "");
    const out: TarFile[] = [
      { name: `${path.posix.dirname(base)}/`, dir: true, mode: 0o755 },
      { name: `${base}/`, dir: true, mode: 0o755 },
      { name: `${base}/${gen}/`, dir: true, mode: 0o755 },
    ];
    const paths: string[] = [];
    for (const s of skills) {
      const dirs = new Set<string>([`${base}/${gen}/${s.name}/`]);
      const files: TarFile[] = [];
      for (const f of s.files) {
        const parts = f.path.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(`${base}/${gen}/${s.name}/${parts.slice(0, i).join("/")}/`);
        // Scripts stay runnable.
        const exec = f.data.subarray(0, 2).toString() === "#!";
        files.push({ name: `${base}/${gen}/${s.name}/${f.path}`, content: f.data, mode: exec ? 0o755 : 0o644 });
        paths.push(`${s.name}/${f.path}`);
      }
      for (const d of [...dirs].sort()) out.push({ name: d, dir: true, mode: 0o755 });
      out.push(...files);
    }
    out.push({ name: `${base}/${gen}/${GENERATION_FILES}`, content: paths.map((p) => `${p}\n`).join(""), mode: 0o644 });
    out.push({ name: `${base}/${gen}/${SCOPES_FILE}`, content: scopes.map((l) => `${l}\n`).join(""), mode: 0o644 });
    // Last, so the pointer only moves once the generation is in place.
    out.push({ name: `${base}/current`, content: `${gen}\n`, mode: 0o644 });
    return { gen, files: out, paths };
  }
}

/**
 * Tar entries that empty an old generation's files (from its .files list),
 * for a stopped environment, where files can be overwritten but not deleted.
 * Lines that aren't a skill file's path are ignored.
 */
export function staleGenerationFiles(gen: string, list: string): TarFile[] {
  if (!/^[a-f0-9]{16}$/.test(gen)) return [];
  const base = SKILLS_DIR.replace(/^\//, "");
  const out: TarFile[] = [];
  for (const line of list.split("\n")) {
    const [skill, ...rest] = line.split("/");
    if (!skill || validateSkillName(skill) || !rest.length) continue;
    const placed = normalizeSkillPath(rest.join("/"));
    if (!("path" in placed) || placed.path !== rest.join("/")) continue;
    out.push({ name: `${base}/${gen}/${skill}/${placed.path}`, content: "", mode: 0o644 });
  }
  return out;
}

/** Runs the functions given to it one at a time, in call order (a failure doesn't stop the next). */
export function serialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

export const skillStore = new SkillStore(path.join(config.dataDir, "skills"));
