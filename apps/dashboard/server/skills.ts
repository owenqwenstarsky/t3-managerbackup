/**
 * Global skills: folders with a SKILL.md, edited in the dashboard (Skills) and
 * installed for Claude Code, Codex and Gemini CLI in every environment.
 *
 * This module is pure (no fs) so the web app can share the rules: names,
 * paths, limits and SKILL.md frontmatter. The files live in skillstore.ts.
 *
 * How they reach the environments: the dashboard writes the whole set to
 * /etc/t3m-agent/skills/<generation>/<skill>/… plus /etc/t3m-agent/skills/current
 * (the generation's id, a content hash). A new generation per change means
 * deleted skills and files disappear even in stopped containers, where nothing
 * can be removed. The image's agent-guidance.sh copies the current generation
 * into ~/.claude/skills, ~/.codex/skills and ~/.gemini/skills (with a .t3m-managed marker), and
 * removes global skills that are no longer listed. Old generations are pruned
 * by the dashboard (running containers) and by the entrypoint (at start).
 */

export const SKILLS_DIR = "/etc/t3m-agent/skills";

export const SKILL_LIMITS = {
  maxSkills: 100,
  maxFilesPerSkill: 200,
  /** Bytes. */
  maxFileBytes: 1024 * 1024,
  maxSkillBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  /** Folder levels inside a skill. */
  maxDepth: 6,
  maxPathLength: 200,
  /** Claude Code's limits for the frontmatter. */
  maxNameLength: 64,
  maxDescriptionLength: 1024,
} as const;

/** Skills the image installs itself (images/t3-env/share/skills). */
export const RESERVED_SKILL_NAMES = ["ptero-servers"];

export const SKILL_FILE = "SKILL.md";
/** The marker agent-guidance.sh writes; a skill can't ship its own. */
const MARKER = ".t3m-managed";
/** The suffix of the store's half-written files (hidden from listings). */
export const TMP_SUFFIX = ".t3m-tmp";
/** A generation's file list, next to its skill folders (not a skill itself). */
export const GENERATION_FILES = ".files";
/** In each generation: "<skill>\t<tags>" per scoped skill (see parseScope). */
export const SCOPES_FILE = ".scopes";
/** Per environment: its tags, one per line, for agent-guidance.sh to match against. */
export const ENV_SCOPE_FILE = "/etc/t3m-agent/scope";

export function validateSkillName(name: string): string | null {
  if (!name) return "Enter a name";
  if (name.length > SKILL_LIMITS.maxNameLength) return `Names are limited to ${SKILL_LIMITS.maxNameLength} characters`;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return "Use lowercase letters, numbers and single hyphens (like code-review)";
  if (RESERVED_SKILL_NAMES.includes(name)) return `"${name}" is a built-in skill of the environment image`;
  return null;
}

/** A best-effort valid name from anything (a folder or file name, a title). */
export function slugifySkillName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\.(zip|md)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SKILL_LIMITS.maxNameLength)
    .replace(/-+$/, "");
}

/**
 * A file's path inside a skill: forward slashes, no empty, "." or ".."
 * segments, printable names. Returns the cleaned path, or an error.
 */
export function normalizeSkillPath(raw: string): { path: string } | { error: string } {
  const p = raw.replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");
  if (!p) return { error: "Enter a file name" };
  if (p.length > SKILL_LIMITS.maxPathLength) return { error: `Paths are limited to ${SKILL_LIMITS.maxPathLength} characters` };
  const parts = p.split("/");
  if (parts.length > SKILL_LIMITS.maxDepth + 1) return { error: `Folders can be at most ${SKILL_LIMITS.maxDepth} levels deep` };
  for (const part of parts) {
    if (!part || part === "." || part === "..") return { error: `"${raw}" isn't a valid path` };
    // Printable characters only; no control characters, and nothing a shell or tar treats specially.
    if (/[\u0000-\u001f\u007f:*?"<>|]/.test(part)) return { error: `"${part}" has characters file names can't use` };
    if (part !== part.trim()) return { error: `"${part}" starts or ends with a space` };
  }
  const last = parts[parts.length - 1];
  if (last === MARKER) return { error: `${MARKER} is reserved for T3 Manager` };
  if (last.endsWith(TMP_SUFFIX)) return { error: `Names ending in ${TMP_SUFFIX} are reserved for T3 Manager` };
  return { path: parts.join("/") };
}

/** Upload clutter that never belongs in a skill. */
export function isJunkPath(p: string): boolean {
  return p.split("/").some((s) => s === "__MACOSX" || s === ".DS_Store" || s === "Thumbs.db" || s === ".git" || s === "desktop.ini");
}

const TEXT_EXT =
  /\.(md|markdown|mdx|txt|text|json|jsonc|ya?ml|toml|ini|cfg|conf|env|csv|tsv|xml|html?|css|scss|less|svg|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|php|go|rs|java|kt|kts|gradle|groovy|scala|c|h|cc|cpp|hpp|cs|swift|lua|pl|r|sql|sh|bash|zsh|fish|ps1|bat|cmd|dockerfile|makefile|mk|tf|hcl|proto|graphql|gql|vue|svelte|properties|lock|gitignore|editorconfig)$/i;
const TEXT_NAMES = /^(Dockerfile|Makefile|Justfile|LICENSE|README|NOTICE|AUTHORS|CHANGELOG|\.[a-z]+rc)$/i;

/** Whether the dashboard opens this file in an editor (given its content, when known). */
export function isTextPath(p: string): boolean {
  const base = p.split("/").pop() ?? p;
  return TEXT_EXT.test(base) || TEXT_NAMES.test(base) || !base.includes(".");
}

export function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(p);
}

// --- SKILL.md frontmatter --------------------------------------------------------

export interface Frontmatter {
  /** The YAML between the --- lines, or null when the file has none. */
  head: string | null;
  /** Everything after the closing --- line. */
  body: string;
  name?: string;
  description?: string;
  /** `t3m-scope:` (T3 Manager's own key): who gets the skill. */
  scope?: string;
}

/**
 * Who a skill is for, from SKILL.md's `t3m-scope:` (comma- or space-separated
 * tags). An environment gets the skill when it has any of the tags; without
 * the key, every environment does. Tags: env:<name>, owner:<username>,
 * role:person or role:worker, feature:ptero, feature:sandbox, feature:codemap.
 */
export const SCOPE_TAG = /^(env|owner|role|feature):[a-z0-9._-]{1,63}$/;

export function parseScope(fm: Pick<Frontmatter, "scope">): { tags: string[]; invalid: string[] } | null {
  if (fm.scope === undefined || !fm.scope.trim()) return null;
  const all = fm.scope.split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  return { tags: [...new Set(all.filter((t) => SCOPE_TAG.test(t)))], invalid: all.filter((t) => !SCOPE_TAG.test(t)) };
}

const FM_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/;

/** Splits SKILL.md into its frontmatter and body, and reads name and description. */
export function parseFrontmatter(text: string): Frontmatter {
  const m = FM_RE.exec(text.replace(/^﻿/, ""));
  if (!m) return { head: null, body: text };
  const head = m[1];
  const body = text.replace(/^﻿/, "").slice(m[0].length);
  const fields = readTopLevel(head);
  return { head, body, name: fields.get("name"), description: fields.get("description"), scope: fields.get("t3m-scope") };
}

/** Top-level `key: value` blocks of simple YAML (plain, quoted and block scalars). */
function readTopLevel(head: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of splitBlocks(head)) {
    if (!block.key) continue;
    out.set(block.key, readScalar(block.first, block.rest));
  }
  return out;
}

interface Block {
  key: string | null;
  first: string;
  rest: string[];
  lines: string[];
}

function splitBlocks(head: string): Block[] {
  const blocks: Block[] = [];
  for (const line of head.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (m) blocks.push({ key: m[1], first: (m[2] ?? "").trimEnd(), rest: [], lines: [line] });
    else if (blocks.length && (line === "" || /^[ \t]/.test(line))) {
      const b = blocks[blocks.length - 1];
      b.rest.push(line);
      b.lines.push(line);
    } else blocks.push({ key: null, first: "", rest: [], lines: [line] });
  }
  return blocks;
}

function readScalar(first: string, rest: string[]): string {
  const block = /^([|>])([+-]?)\d*[ \t]*(#.*)?$/.exec(first);
  if (block) {
    const lines = trimTrailingEmpty(rest);
    const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length), Infinity);
    const body = lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0));
    if (block[1] === "|") return body.join("\n").trim();
    // Folded: lines join with spaces, empty lines become newlines.
    return body
      .join("\n")
      .replace(/([^\n])\n(?=[^\n])/g, "$1 ")
      .replace(/\n\n/g, "\n")
      .trim();
  }
  const all = [first, ...trimTrailingEmpty(rest).map((l) => l.trim())].join(" ").trim();
  if (all.startsWith('"')) {
    try {
      return JSON.parse(all.replace(/\s+#.*$/, "")) as string;
    } catch {
      return all.replace(/^"|"$/g, "");
    }
  }
  if (all.startsWith("'")) return all.replace(/^'|'\s*(#.*)?$/g, "").replace(/''/g, "'");
  return all.replace(/\s+#.*$/, "");
}

function trimTrailingEmpty(lines: string[]): string[] {
  const out = [...lines];
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out;
}

/** A YAML scalar for `value`: plain when that's unambiguous, double-quoted otherwise. */
export function yamlScalar(value: string): string {
  const plain =
    value !== "" &&
    !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(value) &&
    !/[\n\r\t]/.test(value) &&
    !/:(\s|$)/.test(value) &&
    !/\s#/.test(value) &&
    value === value.trim() &&
    !/^(true|false|yes|no|on|off|null|~|[-+]?[\d.]+(e[-+]?\d+)?)$/i.test(value);
  return plain ? value : JSON.stringify(value);
}

/**
 * Sets name and description in SKILL.md's frontmatter, keeping every other key
 * (allowed-tools, license, …) and the body as they are. Adds frontmatter if
 * there is none.
 */
export function withFrontmatter(text: string, fields: { name: string; description: string }): string {
  const fm = parseFrontmatter(text);
  const set = { name: `name: ${yamlScalar(fields.name)}`, description: `description: ${yamlScalar(fields.description)}` };
  let lines: string[];
  if (fm.head === null) {
    lines = [set.name, set.description];
  } else {
    const blocks = splitBlocks(fm.head);
    const seen = new Set<string>();
    lines = [];
    for (const b of blocks) {
      if (b.key === "name" || b.key === "description") {
        if (!seen.has(b.key)) lines.push(set[b.key]);
        seen.add(b.key);
        // Keep trailing blank lines of the replaced block.
        const blanks = b.rest.length - trimTrailingEmpty(b.rest).length;
        for (let i = 0; i < blanks; i++) lines.push("");
      } else lines.push(...b.lines);
    }
    if (!seen.has("description")) lines.unshift(set.description);
    if (!seen.has("name")) lines.unshift(set.name);
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  }
  const body = fm.head === null ? text.replace(/^﻿/, "") : fm.body;
  return `---\n${lines.join("\n")}\n---\n${body.startsWith("\n") || body === "" ? body : `\n${body}`}`;
}

/** What's wrong with a skill, as agents would see it. Empty: fine. */
export function skillIssues(folder: string, skillMd: string | undefined): string[] {
  if (skillMd === undefined) return ["There's no SKILL.md, so agents won't see this skill"];
  const fm = parseFrontmatter(skillMd);
  if (fm.head === null) return ["SKILL.md has no frontmatter: add a name and a description"];
  const issues: string[] = [];
  if (!fm.name) issues.push("SKILL.md has no name");
  else if (fm.name !== folder) issues.push(`The name in SKILL.md ("${fm.name}") doesn't match the folder name`);
  if (!fm.description) issues.push("SKILL.md has no description, which agents use to decide when to load it");
  else if (fm.description.length > SKILL_LIMITS.maxDescriptionLength) issues.push(`The description is over ${SKILL_LIMITS.maxDescriptionLength} characters`);
  const scope = parseScope(fm);
  if (scope?.invalid.length) issues.push(`t3m-scope has tags T3 Manager doesn't know: ${scope.invalid.join(", ")} (use env:, owner:, role: or feature:)`);
  if (scope && !scope.tags.length) issues.push("t3m-scope has no valid tags, so no environment gets this skill");
  return issues;
}

/** SKILL.md for a new skill. */
export function skillTemplate(name: string, description: string): string {
  const title = name
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  return withFrontmatter(
    `# ${title}

## When to use this skill

Describe the situations this skill is for.

## Steps

1. First step.
2. Second step.

## Notes

- Point to other files in this folder with relative links, like [reference](reference.md); agents read them only when they need them.
`,
    { name, description },
  );
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Root: removes generations other than the current one (running containers). */
export const SKILLS_PRUNE_SCRIPT = `d=${SKILLS_DIR}
if [ -r "$d/current" ]; then
  g="$(tr -dc 'a-zA-Z0-9' < "$d/current")"
  [ -n "$g" ] && find "$d" -mindepth 1 -maxdepth 1 -type d ! -name "$g" -exec rm -rf {} +
fi
true`;

/** dev: installs the current generation now; "missing" when the image predates global skills. */
export const SKILLS_APPLY_SCRIPT = `s=/usr/local/lib/t3m/agent-guidance.sh
if [ -x "$s" ] && grep -q t3m-agent/skills "$s"; then
  "$s" >/dev/null && echo applied
else
  echo missing
fi`;
