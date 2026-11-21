/**
 * The codemap MCP tools. Every environment gets the read tools; the writer
 * tools are listed only for an environment with an active mapping run (the
 * mapper environment while it works), so other agents don't carry them in
 * their context.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ToolError } from "../../errors.js";
import { formatAge, formatBytes } from "../../output.js";
import { applyTextEdit, numbered, snippet, splitLines } from "../../textedit.js";
import { wrap } from "../../tools-util.js";
import type { CodemapConfig, CodemapRepo } from "./config.js";
import { compileLinear } from "../ptero/regex.js";
import { findRepo } from "./remote.js";
import { checkPartName, MAX_MAP_BYTES, MAX_PARTS, type CodemapStore, type MapMeta, REQUIRED_HEADINGS } from "./store.js";

export const READ_TOOLS = ["codemap_get", "codemap_list", "codemap_search"] as const;
export const WRITE_TOOLS = ["codemap_read_draft", "codemap_edit", "codemap_write", "codemap_delete_part", "codemap_publish"] as const;
export const MAX_SEARCH_RESULTS = 100;

/** Output cap for one tool result, as in ptero. */
export const MAX_OUTPUT_BYTES = 100 * 1024;
/** Schema caps are loose; the store checks the map's size in bytes and says what to do. */
const MAX_INPUT_CHARS = 4 * MAX_MAP_BYTES;
const EDIT_TOOLS = { read: "codemap_read_draft", write: "codemap_write" };

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

export function describeError(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  return `The code map tools failed: ${e instanceof Error ? e.message : String(e)}`;
}

const short = (sha: string) => sha.slice(0, 12);
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function sameCommit(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.startsWith(b) || b.startsWith(a);
}

export type MapStatus = "current" | "behind" | "update running" | "no map yet" | "head unknown";

/** One status word for a repo, plus the line that explains it. */
export function mapStatus(repo: CodemapRepo, meta: MapMeta | undefined, now: number): { status: MapStatus; line: string } {
  const running = repo.running ? ` An update to ${short(repo.running.targetSha)} has been running for ${formatAge(now - repo.running.startedAt)}.` : "";
  if (!meta) {
    return repo.running
      ? { status: "update running", line: `no map yet.${running}` }
      : { status: "no map yet", line: "no map yet. T3 Manager makes one after the next check of the branch." };
  }
  if (!repo.headSha) return { status: "head unknown", line: `the branch head hasn't been checked yet.${running}` };
  if (sameCommit(meta.commit, repo.headSha)) return { status: "current", line: "current (the map describes the branch head)." };
  return {
    status: repo.running ? "update running" : "behind",
    line: `behind (map ${short(meta.commit)}, branch ${short(repo.headSha)}).${running}`,
  };
}

function header(repo: CodemapRepo, meta: MapMeta, now: number): string {
  const { line } = mapStatus(repo, meta, now);
  const branch = repo.defaultBranch ?? "default branch";
  const out = [
    `# Code map: ${repo.title} (${repo.id})`,
    `Map:    revision ${meta.revision}, commit ${meta.commit}, mapped ${formatAge(now - meta.mappedAt)} ago (${iso(meta.mappedAt)})`,
    repo.headSha
      ? `Branch: ${branch} at ${repo.headSha}${repo.headSeenAt ? `, checked ${formatAge(now - repo.headSeenAt)} ago` : ""}`
      : `Branch: ${branch}, head not checked yet`,
    `Status: ${line}`,
    "",
    `The map describes commit ${short(meta.commit)}. To catch up from it to your checkout, run:`,
    `  git cat-file -e ${meta.commit}^{commit} 2>/dev/null || git fetch origin`,
    `  git log --oneline ${meta.commit}..HEAD`,
    `  git diff --stat ${meta.commit}..HEAD`,
    "Read only the files those list (and what depends on them); trust the map for the rest. This works the same on a feature branch.",
    ...(meta.parts?.length
      ? [`Parts: ${meta.parts.map((p) => p.name).join(", ")}. Read one with part: "<name>"; codemap_search searches all of them.`]
      : []),
    "---",
    "",
  ];
  return out.join("\n");
}

export interface SearchHit {
  repo: string;
  part?: string;
  line: number;
  heading?: string;
  text: string;
}

/**
 * Lines of `text` that match, each with the heading it sits under. `match` is
 * either a case-insensitive substring or a linear-time regex matcher.
 */
export function searchText(text: string, match: (line: string) => boolean): { line: number; heading?: string; text: string }[] {
  const lines = splitLines(text);
  const out: { line: number; heading?: string; text: string }[] = [];
  let heading: string | undefined;
  let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const h = !fence ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l) : null;
    if (h?.[2]) heading = h[2];
    if (match(l)) out.push({ line: i + 1, heading: h ? undefined : heading, text: l.length > 400 ? `${l.slice(0, 400)}…` : l });
  });
  return out;
}

/**
 * Path-like references in a map: backticked tokens with a "/" that look like
 * repository paths (no spaces, URLs, globs or options), without a trailing
 * ":line" and punctuation. The dashboard checks them against the commit.
 */
export function citedPaths(text: string, max = 3000): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/`([^`\n]{2,300})`/g)) {
    let t = (m[1] ?? "").trim();
    if (!t.includes("/") || /\s|:\/\/|[*?{}<>|$]|^[-~@]|^\/|\.\.\//.test(t)) continue;
    const folder = t.endsWith("/");
    t = t.replace(/:\d+(?:-\d+)?$/, "").replace(/[.,;:)]+$/, "").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!/^[A-Za-z0-9._\-/+]+$/.test(t) || !/[A-Za-z]/.test(t)) continue;
    // Two plain segments ("owner/name") may not be a path: keep them only with a file extension or a trailing "/".
    const segments = t.split("/").filter(Boolean);
    if (segments.length < 3 && !folder && !/\.[A-Za-z0-9]+$/.test(segments.at(-1) ?? "")) continue;
    out.add(t);
    if (out.size >= max) break;
  }
  return [...out].sort();
}

interface Heading {
  line: number;
  level: number;
  text: string;
}

function headings(lines: string[]): Heading[] {
  const out: Heading[] = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m?.[1] && m[2]) out.push({ line: i + 1, level: m[1].length, text: m[2] });
  });
  return out;
}

/** The text of the heading that best matches `query`, through its subsections. */
export function sectionOf(text: string, query: string): string | undefined {
  const lines = splitLines(text);
  const hs = headings(lines).filter((h) => h.level >= 2);
  const q = query.trim().toLowerCase().replace(/^#+\s*/, "");
  const pick =
    hs.find((h) => h.text.toLowerCase() === q) ?? hs.find((h) => h.text.toLowerCase().startsWith(q)) ?? hs.find((h) => h.text.toLowerCase().includes(q));
  if (!pick) return undefined;
  const end = hs.find((h) => h.line > pick.line && h.level <= pick.level);
  const out = lines.slice(pick.line - 1, end ? end.line - 1 : lines.length);
  while (out.length > 1 && !out[out.length - 1]?.trim()) out.pop();
  return out.join("\n");
}

export function outlineOf(text: string): string {
  return headings(splitLines(text))
    .map((h) => `${String(h.line).padStart(5)}  ${"  ".repeat(Math.max(0, h.level - 2))}${"#".repeat(h.level)} ${h.text}`)
    .join("\n");
}

function cap(text: string, hint: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= MAX_OUTPUT_BYTES) return text;
  return `${buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n… [cut at ${MAX_OUTPUT_BYTES / 1024} KB. ${hint}]`;
}

function resolve(config: CodemapConfig, query: string): CodemapRepo {
  const found = findRepo(config.repos, query);
  if ("repo" in found) return found.repo;
  const list = (rs: CodemapRepo[]) => rs.map((r) => `${r.id} (${r.remotes[0] ?? r.title})`).join(", ");
  if (found.candidates.length) throw new ToolError(`"${query}" matches more than one tracked repo: ${list(found.candidates)}. Pass the full origin URL or the id.`);
  if (!config.repos.length) throw new ToolError("No repositories are tracked for code maps yet, so there's no map. Explore the repo as usual.");
  throw new ToolError(
    `"${query}" isn't a tracked repo, so there's no map for it. Explore it as usual. Tracked: ${list(config.repos)}. ` +
      "Pass the output of `git remote get-url origin`, owner/name or an id.",
  );
}

export interface ToolDeps {
  config: CodemapConfig;
  store: CodemapStore;
  env: string;
  now: () => number;
  log: (msg: string) => void;
}

/**
 * Registers the tools. The writer tools are added when the environment has an
 * active run, or when this request calls one (so a late call after the run
 * ended gets a clear answer instead of "tool not found").
 */
export function registerCodemapTools(mcp: McpServer, d: ToolDeps, opts: { writer: boolean }): void {
  const run = (fn: () => Promise<unknown> | unknown) => wrap(describeError, async () => fn());
  const repoArg = z
    .string()
    .min(1)
    .max(500)
    .describe("The repo: the output of `git remote get-url origin` (any form), owner/name, or an id from codemap_list");

  mcp.registerTool(
    "codemap_get",
    {
      title: "Get a repo's code map",
      description:
        "The shared map of a repository's codebase: layout, components, data, interfaces, how to build and test, conventions, and where to start for common tasks. " +
        "Call it before exploring a repo or sending out research/Explore agents. The header says which commit the map describes and where the branch is now. " +
        "If the map is behind (or you're on a feature branch), run the git commands in the header and read only the files that changed. " +
        "An outdated map is still returned: it is almost always right outside the changed files. Use outline or section for large maps.",
      inputSchema: {
        repo: repoArg,
        section: z.string().min(1).max(200).optional().describe('Return only this section (heading text, e.g. "Interfaces" or a component name)'),
        outline: z.boolean().optional().describe("Return only the headings, with line numbers"),
        part: z.string().min(1).max(64).optional().describe("One of the map's parts (the header lists them), e.g. a package of a monorepo"),
      },
      annotations: READ,
    },
    (a) =>
      run(() => {
        const repo = resolve(d.config, a.repo);
        const published = d.store.map(repo.id);
        const now = d.now();
        if (!published) {
          const { line } = mapStatus(repo, undefined, now);
          return `No code map for ${repo.title} (${repo.id}) yet: ${line} Explore the repo as usual.`;
        }
        const head = header(repo, published.meta, now);
        let doc = published.text;
        let label = "the full map";
        if (a.part) {
          const names = (published.meta.parts ?? []).map((p) => p.name);
          const text = names.includes(a.part) ? d.store.part(repo.id, a.part) : undefined;
          if (text === undefined) throw new ToolError(names.length ? `The map has no part "${a.part}". Parts: ${names.join(", ")}.` : "This map has no parts; leave part out.");
          doc = text;
          label = `part ${a.part}`;
        }
        if (a.outline) return cap(`${head}Outline (line numbers in ${label}):\n${outlineOf(doc)}`, "Use section to read parts.");
        if (a.section) {
          const sec = sectionOf(doc, a.section);
          if (!sec) throw new ToolError(`${a.part ? `Part ${a.part}` : "The map"} has no section matching "${a.section}". Its headings:\n${outlineOf(doc)}`);
          return cap(head + sec, "Ask for a narrower section.");
        }
        return cap(head + doc, 'Use outline: true, then section: "<heading>" to read the rest.');
      }),
  );

  mcp.registerTool(
    "codemap_list",
    {
      title: "List mapped repos",
      description: "The repositories that have shared code maps, with each map's commit and whether it is current, behind or being updated.",
      inputSchema: {},
      annotations: READ,
    },
    () =>
      run(() => {
        const now = d.now();
        if (!d.config.repos.length) return "No repositories are tracked for code maps yet.";
        return d.config.repos
          .map((r) => {
            const meta = d.store.meta(r.id);
            const { status } = mapStatus(r, meta, now);
            const map = meta ? `map ${short(meta.commit)} (rev ${meta.revision}, ${formatAge(now - meta.mappedAt)} ago)` : "no map";
            return `- ${r.id}: ${r.title} — ${r.remotes[0] ?? ""} — ${status}, ${map}${r.headSha ? `, ${r.defaultBranch ?? "branch"} at ${short(r.headSha)}` : ""}`;
          })
          .join("\n");
      }),
  );

  mcp.registerTool(
    "codemap_search",
    {
      title: "Search code maps",
      description:
        "Finds lines in the shared code maps (and their parts) that mention something: a file, function, table, env var, concept. " +
        "Returns repo, part, line and the section each hit is in; read more with codemap_get (section or part). Faster than reading a big map whole.",
      inputSchema: {
        query: z.string().min(1).max(200).describe("Text to find (case-insensitive), or a regular expression with regex: true"),
        repo: repoArg.optional().describe("Limit to one repo (origin URL, owner/name or id); default: every mapped repo"),
        regex: z.boolean().optional().describe("Treat query as a regular expression (no lookahead or backreferences)"),
        limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional().describe("Most hits to return (default 30)"),
      },
      annotations: READ,
    },
    (a) =>
      run(() => {
        const repos = a.repo ? [resolve(d.config, a.repo)] : d.config.repos;
        const needle = a.query.toLowerCase();
        const re = a.regex ? compileLinear(a.query, "query") : undefined;
        const match = re ? (l: string) => re.test(l) : (l: string) => l.toLowerCase().includes(needle);
        const limit = a.limit ?? 30;
        const hits: SearchHit[] = [];
        let total = 0;
        for (const r of repos) {
          const published = d.store.map(r.id);
          if (!published) continue;
          const docs: [string | undefined, string][] = [[undefined, published.text], ...Object.entries(d.store.parts(r.id))];
          for (const [part, text] of docs) {
            for (const h of searchText(text, match)) {
              total++;
              if (hits.length < limit) hits.push({ repo: r.id, part, ...h });
            }
          }
        }
        if (!hits.length) return `No lines in ${a.repo ? "that map" : "any map"} match "${a.query}".`;
        const lines = hits.map((h) => `${h.repo}${h.part ? `/${h.part}` : ""}:${h.line}${h.heading ? `  [${h.heading}]` : ""}  ${h.text.trim()}`);
        const more = total > hits.length ? `\n… ${total - hits.length} more; narrow the query or raise limit (max ${MAX_SEARCH_RESULTS}).` : "";
        return cap(`${lines.join("\n")}${more}`, "Narrow the query.");
      }),
  );

  if (!opts.writer) return;

  const runArg = z.string().min(8).max(200).describe("The run token from your instructions");
  const partArg = z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(`A part of the map (lowercase name, e.g. "apps-dashboard"); default: the main map. Up to ${MAX_PARTS} parts, each up to ${MAX_MAP_BYTES / 1024} KB`);

  mcp.registerTool(
    "codemap_read_draft",
    {
      title: "Read the map draft",
      description:
        "Your mapping run's draft of the map (or one part), as numbered lines. It starts as a copy of the published map. Read it before editing, and copy old_string from it exactly. " +
        "Without part it also lists the draft's parts.",
      inputSchema: {
        run: runArg,
        part: partArg,
        offset: z.number().int().min(1).optional().describe("1-based first line"),
        limit: z.number().int().min(1).max(5000).optional().describe("Number of lines (default 2000)"),
      },
      annotations: READ,
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        const names = d.store.draftPartNames(r);
        const partsLine = !a.part && names.length ? `Parts in the draft: ${names.join(", ")} (read one with part).\n` : "";
        const text = a.part ? d.store.draftPart(r, checkPartName(a.part)) : d.store.draft(r);
        if (a.part && text === undefined) return `The draft has no part "${a.part}"${names.length ? ` (parts: ${names.join(", ")})` : ""}. Create it with codemap_write and part.`;
        if (!text) return `${partsLine}${r.rebuild ? "The draft is empty. Write the whole map with codemap_write." : "The draft is empty."}`;
        const lines = splitLines(text);
        const first = a.offset ?? 1;
        const out: string[] = [];
        let bytes = 0;
        let last = first - 1;
        for (let i = first; i <= Math.min(lines.length, first - 1 + (a.limit ?? 2000)); i++) {
          const l = numbered(i, lines[i - 1] ?? "");
          bytes += Buffer.byteLength(l) + 1;
          if (bytes > MAX_OUTPUT_BYTES) break;
          out.push(l);
          last = i;
        }
        const more = last < lines.length ? `\n… lines ${last + 1}-${lines.length} not shown: read them with offset ${last + 1}.` : "";
        return `${partsLine}${out.join("\n")}${more}`;
      }),
  );

  mcp.registerTool(
    "codemap_edit",
    {
      title: "Edit the map draft",
      description:
        "Exact-string replacement in your run's draft, like the Edit tool: old_string must appear exactly once (or set replace_all). " +
        "Change only what the new commits made wrong or incomplete; leave everything else untouched. Publish with codemap_publish when done.",
      inputSchema: {
        run: runArg,
        part: partArg,
        old_string: z.string().min(1).max(MAX_INPUT_CHARS).describe("Exact text to replace, copied from codemap_read_draft without line numbers"),
        new_string: z.string().max(MAX_INPUT_CHARS).describe("The replacement"),
        replace_all: z.boolean().optional().describe("Replace every occurrence"),
      },
      annotations: WRITE,
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        const part = a.part ? checkPartName(a.part) : undefined;
        const draft = part ? d.store.draftPart(r, part) : d.store.draft(r);
        if (!draft) throw new ToolError(part ? `The draft has no part "${part}". Create it with codemap_write and part.` : "The draft is empty. A new map is written with codemap_write.");
        const res = applyTextEdit(draft, a.old_string, a.new_string, a.replace_all === true, false, EDIT_TOOLS);
        d.store.saveDraft(r, res.text, "edit", part);
        const newLines = splitLines(a.new_string).length || 1;
        return `Edited the draft (${res.count} replacement${res.count === 1 ? "" : "s"}). Now:\n${snippet(res.text, res.lines, 2, 2, newLines)}`;
      }),
  );

  mcp.registerTool(
    "codemap_write",
    {
      title: "Write a new map or part",
      description:
        "Writes the whole draft, or a new part. The main map only for a repo's first map or a rebuild the admin asked for; an existing map is updated with codemap_edit. " +
        `The main map must have these "## " sections: ${REQUIRED_HEADINGS.join(", ")}. ` +
        "For a big repository (a monorepo), keep the main map an overview and put each package's detail in its own part (part: \"<package>\"), listed in the main map's Layout.",
      inputSchema: { run: runArg, part: partArg, content: z.string().min(1).max(MAX_INPUT_CHARS).describe("The whole map or part, in markdown") },
      annotations: WRITE,
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        const part = a.part ? checkPartName(a.part) : undefined;
        if (!r.rebuild && (!part || d.store.part(r.repo, part) !== undefined)) {
          throw new ToolError(
            `${part ? `Part ${part}` : "This repo's map"} already exists, so it can't be rewritten: update it with codemap_edit (targeted replacements in the sections the commits affect). Read it first with codemap_read_draft.`,
          );
        }
        d.store.saveDraft(r, a.content, "write", part);
        return `Wrote ${part ? `part ${part}` : "the draft"} (${formatBytes(Buffer.byteLength(a.content))}, ${splitLines(a.content).length} lines). Fix anything with codemap_edit, then codemap_publish.`;
      }),
  );

  mcp.registerTool(
    "codemap_delete_part",
    {
      title: "Delete a part",
      description: "Removes a part from the draft (e.g. a package that was deleted or merged). It's gone from the map once you publish.",
      inputSchema: { run: runArg, part: z.string().min(1).max(64).describe("The part's name") },
      annotations: { ...WRITE, destructiveHint: true },
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        if (!d.store.deleteDraftPart(r, checkPartName(a.part))) throw new ToolError(`The draft has no part "${a.part}".`);
        return `Removed part ${a.part} from the draft. Remove it from the main map's Layout too, then publish.`;
      }),
  );

  mcp.registerTool(
    "codemap_publish",
    {
      title: "Publish the map",
      description: "Publishes your run's draft as the map for the run's target commit, and ends the run. Every agent sees it right away.",
      inputSchema: {
        run: runArg,
        summary: z.string().min(1).max(2000).describe("One short paragraph: what changed in the map and why (or that nothing needed to change)"),
      },
      annotations: WRITE,
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        const meta = d.store.publish(r, a.summary);
        d.log(`published ${r.repo} revision ${meta.revision} at ${short(meta.commit)} (${r.edits} edits, ${r.writes} writes)`);
        const parts = meta.parts?.length ? ` and ${meta.parts.length} part${meta.parts.length === 1 ? "" : "s"}` : "";
        return `Published revision ${meta.revision} of the ${r.repo} map for commit ${short(meta.commit)} (${formatBytes(meta.bytes)}${parts}). The run is over; you're done.`;
      }),
  );
}
