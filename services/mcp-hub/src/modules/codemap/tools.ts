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
import { findRepo } from "./remote.js";
import { MAX_MAP_BYTES, type CodemapStore, type MapMeta, REQUIRED_HEADINGS } from "./store.js";

export const READ_TOOLS = ["codemap_get", "codemap_list"] as const;
export const WRITE_TOOLS = ["codemap_read_draft", "codemap_edit", "codemap_write", "codemap_publish"] as const;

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
    "---",
    "",
  ];
  return out.join("\n");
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
        if (a.outline) return cap(`${head}Outline (line numbers in the full map):\n${outlineOf(published.text)}`, "Use section to read parts.");
        if (a.section) {
          const sec = sectionOf(published.text, a.section);
          if (!sec) throw new ToolError(`The map has no section matching "${a.section}". Its headings:\n${outlineOf(published.text)}`);
          return cap(head + sec, "Ask for a narrower section.");
        }
        return cap(head + published.text, 'Use outline: true, then section: "<heading>" to read the rest.');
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

  if (!opts.writer) return;

  const runArg = z.string().min(8).max(200).describe("The run token from your instructions");

  mcp.registerTool(
    "codemap_read_draft",
    {
      title: "Read the map draft",
      description:
        "Your mapping run's draft of the map, as numbered lines. It starts as a copy of the published map. Read it before editing, and copy old_string from it exactly.",
      inputSchema: {
        run: runArg,
        offset: z.number().int().min(1).optional().describe("1-based first line"),
        limit: z.number().int().min(1).max(5000).optional().describe("Number of lines (default 2000)"),
      },
      annotations: READ,
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        const text = d.store.draft(r);
        if (!text) return r.rebuild ? "The draft is empty. Write the whole map with codemap_write." : "The draft is empty.";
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
        return `${out.join("\n")}${more}`;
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
        old_string: z.string().min(1).max(MAX_INPUT_CHARS).describe("Exact text to replace, copied from codemap_read_draft without line numbers"),
        new_string: z.string().max(MAX_INPUT_CHARS).describe("The replacement"),
        replace_all: z.boolean().optional().describe("Replace every occurrence"),
      },
      annotations: WRITE,
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        const draft = d.store.draft(r);
        if (!draft) throw new ToolError("The draft is empty. A new map is written with codemap_write.");
        const res = applyTextEdit(draft, a.old_string, a.new_string, a.replace_all === true, false, EDIT_TOOLS);
        d.store.saveDraft(r, res.text, "edit");
        const newLines = splitLines(a.new_string).length || 1;
        return `Edited the draft (${res.count} replacement${res.count === 1 ? "" : "s"}). Now:\n${snippet(res.text, res.lines, 2, 2, newLines)}`;
      }),
  );

  mcp.registerTool(
    "codemap_write",
    {
      title: "Write a new map",
      description:
        "Writes the whole draft. Only for a repo's first map or a rebuild the admin asked for; an existing map is updated with codemap_edit. " +
        `It must have these "## " sections: ${REQUIRED_HEADINGS.join(", ")}.`,
      inputSchema: { run: runArg, content: z.string().min(1).max(MAX_INPUT_CHARS).describe("The whole map, in markdown") },
      annotations: WRITE,
    },
    (a) =>
      run(() => {
        const r = d.store.authorize(a.run, d.env);
        if (!r.rebuild) {
          throw new ToolError(
            "This repo already has a map, so it can't be rewritten: update it with codemap_edit (targeted replacements in the sections the commits affect). Read it first with codemap_read_draft.",
          );
        }
        d.store.saveDraft(r, a.content, "write");
        return `Wrote the draft (${formatBytes(Buffer.byteLength(a.content))}, ${splitLines(a.content).length} lines). Fix anything with codemap_edit, then codemap_publish.`;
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
        return `Published revision ${meta.revision} of the ${r.repo} map for commit ${short(meta.commit)} (${formatBytes(meta.bytes)}). The run is over; you're done.`;
      }),
  );
}
