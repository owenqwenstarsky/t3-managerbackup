/**
 * Global skills from a Git repository (Skills → Sync from Git), so changes to
 * what every agent is told go through pull requests and history like code.
 *
 * The dashboard has no git and no tokens of its own, so it fetches in an
 * environment (one picked, or the worker pool), with that environment's git
 * credentials (Settings → Git): a shallow clone under ~/.cache, then the
 * skills folder comes back as a tar. Each top-level folder with a SKILL.md is
 * a skill. Skills from Git replace same-named ones, skills that left the
 * repository are deleted, and skills made on the page are kept. A sync runs
 * every 10 minutes when the branch moved, on "Sync now", and on a signed push
 * webhook (POST /api/hooks/skills).
 */
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import type { ImportFile, ImportResult } from "./skillstore.js";
import { isJunkPath, SKILL_FILE } from "./skills.js";

export const SKILLS_GIT_POLL_MS = 10 * 60_000;
/** The archive the environment sends back (base64 in its output, under docker exec's cap). */
export const MAX_SKILLS_ARCHIVE = 8 * 1024 * 1024;

export interface SkillsGitSettings {
  enabled: boolean;
  /** HTTPS clone URL. */
  url: string;
  /** Empty: the remote's default branch. */
  branch: string;
  /** Folder in the repository that holds the skill folders; empty: the root. */
  path: string;
  /** Environment that fetches (or the worker pool). */
  env: string;
  /** Skills Git sync created, so it deletes only those. */
  managed: string[];
  lastSha?: string;
  lastSyncAt?: number;
  lastError?: string;
  /** For the push webhook (HMAC-SHA256, as Gitea sends it). */
  webhookSecret: string;
}

export const DEFAULT_SKILLS_GIT: SkillsGitSettings = { enabled: false, url: "", branch: "", path: "", env: "", managed: [], webhookSecret: "" };

export function loadSkillsGit(stored: Partial<SkillsGitSettings> | undefined): SkillsGitSettings {
  const s = { ...DEFAULT_SKILLS_GIT, ...stored };
  return { ...s, managed: Array.isArray(s.managed) ? s.managed : [], webhookSecret: s.webhookSecret || randomBytes(24).toString("hex") };
}

const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

/** An error message, or null. */
export function validateSkillsGit(s: Pick<SkillsGitSettings, "enabled" | "url" | "branch" | "path" | "env">): string | null {
  if (s.url) {
    let u: URL;
    try {
      u = new URL(s.url);
    } catch {
      return "The repository URL must be a full HTTPS URL, like https://git.example.com/team/agent-skills.git";
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return "The repository URL must start with https://";
    if (u.username || u.password) return "Leave credentials out of the URL: the environment's git tokens (Settings → Git) are used";
  }
  if (s.branch && (!BRANCH.test(s.branch) || s.branch.includes("..") || s.branch.startsWith("-"))) return "That isn't a valid branch name";
  if (s.path && (!/^[A-Za-z0-9._/-]{1,200}$/.test(s.path) || s.path.split("/").some((p) => p === ".." || p === "."))) return "The folder is a plain path in the repository, like skills or agent/skills";
  if (s.enabled && !s.url) return "Add the repository URL first";
  if (s.enabled && !s.env) return "Pick the environment that fetches it";
  return null;
}

/**
 * Run as dev in the fetching environment. Prints "sha <commit>", then either
 * "nopath" or "tar <base64 of the folder as a tar>" on one line.
 */
export const SKILLS_GIT_SCRIPT = `set -eu
export GIT_TERMINAL_PROMPT=0
d="$HOME/.cache/t3m/skills-sync"
mkdir -p "$(dirname "$d")"
if [ ! -d "$d/.git" ]; then
  rm -rf "$d"
  git init -q "$d"
fi
cd "$d"
git remote remove origin 2>/dev/null || true
git remote add origin "$T3M_URL"
if [ -n "$T3M_BRANCH" ]; then ref="refs/heads/$T3M_BRANCH"; else ref=HEAD; fi
git fetch --quiet --depth 1 origin "$ref"
git checkout --quiet --force --detach FETCH_HEAD
git clean -fdqx
echo "sha $(git rev-parse HEAD)"
dir="\${T3M_PATH:-.}"
if [ ! -d "$dir" ]; then echo nopath; exit 0; fi
printf 'tar '
tar -c -C "$dir" --exclude=.git . | base64 | tr -d '\\n'
echo`;

/** Only the head, to see whether a sync is needed. */
export const SKILLS_GIT_HEAD_SCRIPT = `set -eu
export GIT_TERMINAL_PROMPT=0
if [ -n "$T3M_BRANCH" ]; then ref="refs/heads/$T3M_BRANCH"; else ref=HEAD; fi
git ls-remote -- "$T3M_URL" "$ref" | awk 'NR == 1 { print "sha " $1 }'`;

export function parseSkillsOutput(stdout: string): { sha: string; archive: Buffer | null } {
  const lines = stdout.split("\n");
  const sha = lines.find((l) => l.startsWith("sha "))?.slice(4).trim();
  if (!sha || !/^[0-9a-f]{7,64}$/.test(sha)) throw new Error("The environment didn't report the commit it fetched");
  if (lines.some((l) => l.trim() === "nopath")) return { sha, archive: null };
  const b64 = lines.find((l) => l.startsWith("tar "))?.slice(4).trim() ?? "";
  const archive = Buffer.from(b64, "base64");
  if (archive.length > MAX_SKILLS_ARCHIVE) throw new Error(`The skills folder is over ${MAX_SKILLS_ARCHIVE / 1024 / 1024} MB`);
  return { sha, archive };
}

/** The archive's skills: files under top-level folders that have a SKILL.md, as <skill>/<path>. */
export async function skillFilesFromTar(archive: Buffer): Promise<{ files: ImportFile[]; skills: string[] }> {
  const extract = tar.extract();
  const files: ImportFile[] = [];
  let total = 0;
  extract.on("entry", (header, stream, next) => {
    const rel = header.name.replace(/^(\.\/)+/, "");
    const chunks: Buffer[] = [];
    stream.on("data", (c: unknown) => {
      if (header.type === "file") chunks.push(c as Buffer);
    });
    stream.once("error", next);
    stream.on("end", () => {
      if (header.type === "file" && rel.includes("/") && !isJunkPath(rel)) {
        const data = Buffer.concat(chunks);
        total += data.length;
        files.push({ path: rel, data });
      }
      next();
    });
    stream.resume();
  });
  await pipeline(Readable.from([archive]), extract);
  if (total > MAX_SKILLS_ARCHIVE) throw new Error("The skills are too large");
  const skills = [...new Set(files.filter((f) => f.path.split("/").length === 2 && f.path.endsWith(`/${SKILL_FILE}`)).map((f) => f.path.split("/")[0]!))].sort();
  return { files: files.filter((f) => skills.includes(f.path.split("/")[0]!)), skills };
}

export interface SkillsGitDeps {
  load(): SkillsGitSettings;
  save(patch: Partial<SkillsGitSettings>): void | Promise<void>;
  /** Runs a script as dev in an environment (git uses its tokens). */
  shell(env: string, script: string, vars: Record<string, string>, timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** The environment to use: the setting's, or a worker from the pool. */
  resolveEnv(choice: string): Promise<string>;
  store: {
    names(): string[];
    import(files: ImportFile[], opts: { replace: boolean }): ImportResult;
    deleteSkill(name: string): void;
  };
  /** Pushes the skills to every environment. */
  push(): Promise<unknown>;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface SkillsSyncResult {
  sha: string;
  changed: boolean;
  added: string[];
  updated: string[];
  removed: string[];
}

export class SkillsGitSync {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<SkillsSyncResult | undefined> | undefined;

  constructor(private readonly d: SkillsGitDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), SKILLS_GIT_POLL_MS);
    this.timer.unref();
    void this.poll();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** Syncs when the branch moved since the last sync. */
  async poll(): Promise<void> {
    const s = this.d.load();
    if (!s.enabled || !s.url || !s.env) return;
    try {
      const env = await this.d.resolveEnv(s.env);
      const r = await this.d.shell(env, SKILLS_GIT_HEAD_SCRIPT, { T3M_URL: s.url, T3M_BRANCH: s.branch }, 60_000);
      const head = /sha ([0-9a-f]{7,64})/.exec(r.stdout)?.[1];
      if (r.exitCode !== 0 || !head) throw new Error((r.stderr || r.stdout).trim().slice(-300) || `git ls-remote exited ${r.exitCode}`);
      if (head !== s.lastSha) await this.sync();
    } catch (e) {
      await this.d.save({ lastError: `Couldn't check the branch: ${(e as Error).message}` });
    }
  }

  /** One sync (concurrent callers share it). */
  sync(force = false): Promise<SkillsSyncResult | undefined> {
    this.running ??= this.syncOnce(force).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async syncOnce(force: boolean): Promise<SkillsSyncResult | undefined> {
    const s = this.d.load();
    if (!s.url || !s.env) return undefined;
    const now = this.d.now?.() ?? Date.now();
    try {
      const env = await this.d.resolveEnv(s.env);
      const r = await this.d.shell(env, SKILLS_GIT_SCRIPT, { T3M_URL: s.url, T3M_BRANCH: s.branch, T3M_PATH: s.path }, 5 * 60_000);
      if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().slice(-400) || `exit code ${r.exitCode}`);
      const { sha, archive } = parseSkillsOutput(r.stdout);
      if (!archive) throw new Error(`The repository has no folder "${s.path}" at ${sha.slice(0, 12)}`);
      if (sha === s.lastSha && !force) {
        await this.d.save({ lastSyncAt: now, lastError: undefined });
        return { sha, changed: false, added: [], updated: [], removed: [] };
      }
      const { files, skills } = await skillFilesFromTar(archive);
      const before = new Set(this.d.store.names());
      if (files.length) this.d.store.import(files, { replace: true });
      const removed = s.managed.filter((n) => !skills.includes(n) && before.has(n));
      for (const n of removed) this.d.store.deleteSkill(n);
      await this.d.save({ managed: skills, lastSha: sha, lastSyncAt: now, lastError: undefined });
      await this.d.push();
      const result = { sha, changed: true, added: skills.filter((n) => !before.has(n)), updated: skills.filter((n) => before.has(n)), removed };
      this.d.log?.(`Skills synced from Git at ${sha.slice(0, 12)}: ${skills.length} skill(s), ${removed.length} removed`);
      return result;
    } catch (e) {
      await this.d.save({ lastSyncAt: now, lastError: (e as Error).message });
      throw e;
    }
  }
}
