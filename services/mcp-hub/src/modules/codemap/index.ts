/**
 * The code maps module: /mcp/codemap. One shared map per tracked repo, kept
 * current by mapping runs the dashboard starts when the default branch moves.
 * Agents read maps with codemap_get; a run's agent edits the map in place and
 * publishes it. The hub enforces the rules: writes need the run's token, from
 * the environment it was issued to, before it expires, and an existing map
 * can only be edited, not rewritten, unless the admin asked for a rebuild.
 */
import path from "node:path";
import { z } from "zod";
import { ToolError } from "../../errors.js";
import { ENV_NAME } from "../../state.js";
import { defineModule } from "../types.js";
import { codemapConfigSchema, type CodemapConfig, type CodemapRepo } from "./config.js";
import { CodemapStore, REPO_ID, SHA } from "./store.js";
import { citedPaths, describeError, mapStatus, registerCodemapTools, WRITE_TOOLS } from "./tools.js";

export const INSTRUCTIONS = `Shared code maps of this team's repositories, kept up to date automatically as their default branches change.
- Before exploring a repository or sending out research/Explore subagents to map it, call codemap_get with the output of \`git remote get-url origin\`.
- The header says which commit the map describes. If it is behind, or you're on another branch, run the git commands it gives and read only the files that changed since that commit; trust the map for the rest.
- Looking for where something lives (a file, function, table, setting)? codemap_search finds it across maps and their parts without reading a whole map.
- Give subagents the map (or the sections they need) instead of having them map the repo again.
- If there's no map for a repo, explore it as usual.`;

export interface CodemapModuleOptions {
  /** The hub's data dir; maps live in <dataDir>/codemap. */
  dataDir: string;
  now?: () => number;
}

function repoOf(config: CodemapConfig, id: unknown): CodemapRepo {
  const repo = typeof id === "string" ? config.repos.find((r) => r.id === id) : undefined;
  if (!repo) throw new ToolError(`unknown repo "${String(id)}"`);
  return repo;
}

const startArgs = z.object({
  repo: z.string().regex(REPO_ID),
  env: z.string().regex(ENV_NAME),
  targetSha: z.string().regex(SHA),
  baseSha: z.string().regex(SHA).optional(),
  rebuild: z.boolean().optional(),
  ttlMinutes: z.number().int().min(1).max(240).optional(),
});

function parse<T>(schema: z.ZodType<T>, args: Record<string, unknown>): T {
  const r = schema.safeParse(args);
  if (!r.success) throw new ToolError(`invalid arguments: ${z.prettifyError(r.error)}`);
  return r.data;
}

export function createCodemapModule(opts: CodemapModuleOptions) {
  const now = opts.now ?? Date.now;
  const store = new CodemapStore(path.join(opts.dataDir, "codemap"), now);

  return defineModule<CodemapConfig>({
    id: "codemap",
    title: "Code maps",
    configSchema: codemapConfigSchema,
    instructions: INSTRUCTIONS,
    // Map reads and a mapping run's own edits aren't worth an audit entry each.
    audit: false,
    registerTools(server, ctx) {
      // A tools/call needs the writer tools only when it calls one; anything else (tools/list) asks the store,
      // which reads every repo's run, so read-tool calls skip that.
      const calls = ctx.calledTools;
      const writer = calls.length ? calls.some((t) => (WRITE_TOOLS as readonly string[]).includes(t)) : store.envHasRun(ctx.env);
      registerCodemapTools(server, { config: ctx.config, store, env: ctx.env, now, log: ctx.log }, { writer });
    },
    async test(config) {
      const now_ = now();
      return {
        ok: true,
        message: `${config.repos.length} repo(s) tracked.`,
        repos: config.repos.map((r) => ({ id: r.id, status: mapStatus(r, store.meta(r.id), now_).status })),
      };
    },
    adminRoutes: {
      /** Starts a mapping run (replacing any earlier one) and returns the agent's token. */
      async "start-run"(config, args) {
        const a = parse(startArgs, args);
        repoOf(config, a.repo);
        const { token, run, hasMap } = store.startRun({
          repo: a.repo,
          env: a.env,
          targetSha: a.targetSha,
          baseSha: a.baseSha,
          rebuild: a.rebuild,
          ttlMs: a.ttlMinutes ? a.ttlMinutes * 60_000 : undefined,
        });
        return { run: token, runId: run.runId, expiresAt: run.expiresAt, hasMap, rebuild: run.rebuild };
      },
      async "run-status"(_config, args) {
        const runId = parse(z.object({ runId: z.string().min(1).max(64) }), args).runId;
        return store.runStatus(runId);
      },
      async "cancel-run"(_config, args) {
        const a = parse(z.object({ repo: z.string().regex(REPO_ID), runId: z.string().max(64).optional() }), args);
        return { cancelled: store.cancelRun(a.repo, a.runId) };
      },
      /** Every tracked repo's map metadata and run, for the dashboard's list. */
      async list(config) {
        return {
          repos: config.repos.map((r) => {
            const run = store.activeRun(r.id);
            return {
              id: r.id,
              meta: store.meta(r.id) ?? null,
              run: run ? { runId: run.runId, targetSha: run.targetSha, startedAt: run.startedAt, expiresAt: run.expiresAt, edits: run.edits, writes: run.writes } : null,
            };
          }),
        };
      },
      /** One repo's map (or an old revision), its history and its run. */
      async get(_config, args) {
        const a = parse(z.object({ repo: z.string().regex(REPO_ID), revision: z.number().int().min(1).optional() }), args);
        const history = store.history(a.repo);
        const run = store.activeRun(a.repo);
        const runInfo = run ? { runId: run.runId, targetSha: run.targetSha, startedAt: run.startedAt, expiresAt: run.expiresAt, edits: run.edits, writes: run.writes } : null;
        if (a.revision !== undefined) {
          const meta = history.find((h) => h.revision === a.revision);
          const text = store.historyText(a.repo, a.revision);
          if (!meta || text === undefined) throw new ToolError(`revision ${a.revision} isn't in the history`);
          return { meta, map: text, parts: store.historyParts(a.repo, a.revision), history, run: runInfo };
        }
        const published = store.map(a.repo);
        return { meta: published?.meta ?? null, map: published?.text ?? null, parts: published ? store.parts(a.repo) : {}, history, run: runInfo };
      },
      /** The repository paths a published map (and its parts) cites, for the dashboard's check against the commit. */
      async paths(_config, args) {
        const a = parse(z.object({ repo: z.string().regex(REPO_ID) }), args);
        const published = store.map(a.repo);
        if (!published) return { commit: null, revision: null, paths: [] };
        const all = [published.text, ...Object.values(store.parts(a.repo))].join("\n");
        return { commit: published.meta.commit, revision: published.meta.revision, paths: citedPaths(all) };
      },
      async rollback(_config, args) {
        const a = parse(z.object({ repo: z.string().regex(REPO_ID), revision: z.number().int().min(1) }), args);
        return { meta: store.rollback(a.repo, a.revision) };
      },
      /** Removes a repo's map, history and run (the dashboard stopped tracking it). */
      async delete(_config, args) {
        const a = parse(z.object({ repo: z.string().regex(REPO_ID) }), args);
        store.deleteRepo(a.repo);
        return { deleted: true };
      },
    },
    describeError: (e, audience) => (audience === "admin" && !(e instanceof ToolError) && e instanceof Error ? e.message : describeError(e)),
  });
}
