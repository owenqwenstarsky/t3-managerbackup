/**
 * Cloud sandboxes: /api/sandbox/<route>. The agents' MCP server stays a
 * stdio process in the environment (images/t3-env/sandbox-mcp), because
 * uploading a repository and downloading files need the environment's own
 * files. It holds no key: every provider call goes through these routes,
 * which hold the key, enforce the rules (service.ts) and hand out signed URLs
 * for file transfers. A sweep every few minutes deletes leftovers, and admins
 * see and stop every sandbox from the dashboard.
 */
import { z } from "zod";
import { ToolError } from "../../errors.js";
import { defineModule } from "../types.js";
import { sandboxConfigSchema, SIZE_NAMES, type SandboxConfig } from "./config.js";
import { describeError, HOME, SdkClient, STAGING, TRANSFER_ROOTS, type SandboxClient, type SandboxInfo } from "./provider.js";
import { LABEL_ENV, LABEL_SESSION, SandboxService, SESSION_ID } from "./service.js";

export const SWEEP_EVERY_MS = 5 * 60_000;
const FIRST_SWEEP_MS = 60_000;

export interface SandboxModuleDeps {
  clientFor?: (cfg: SandboxConfig) => SandboxClient;
  now?: () => number;
  /** Sweep interval (tests). */
  sweepMs?: number;
}

function parse<T>(schema: z.ZodType<T>, args: Record<string, unknown>): T {
  const r = schema.safeParse(args);
  if (!r.success) throw new ToolError(`invalid arguments: ${z.prettifyError(r.error)}`);
  return r.data;
}

const id = z.string().min(1).max(100);
const remotePath = z.string().min(1).max(4096);
const args = {
  list: z.object({ session: z.string().regex(SESSION_ID).optional() }),
  id: z.object({ id }),
  create: z.object({
    name: z.string().max(63).optional(),
    size: z.enum(SIZE_NAMES).optional(),
    fromSnapshot: z.string().max(200).optional(),
    envVars: z.record(z.string().max(256), z.string().max(64 * 1024)).optional(),
    session: z.string().regex(SESSION_ID),
  }),
  run: z.object({ id, command: z.string().min(1), timeoutSec: z.number().int().min(1).max(3600).optional() }),
  start: z.object({ id, command: z.string().min(1) }),
  process: z.object({ id, processId: z.string().regex(/^\d{1,12}$/) }),
  file: z.object({ id, path: remotePath }),
};

export function publicInfo(s: SandboxInfo) {
  return {
    id: s.id,
    name: s.name,
    env: s.labels[LABEL_ENV],
    session: s.labels[LABEL_SESSION],
    state: s.state,
    size: s.size,
    cpu: s.cpu,
    memory: s.memory,
    disk: s.disk,
    createdAt: s.createdAt,
    error: s.error,
  };
}

export function createSandboxModule(deps: SandboxModuleDeps = {}) {
  const now = deps.now ?? Date.now;
  // One client and service per (key, url): the owner cache survives across requests.
  let current: { key: string; service: SandboxService } | undefined;
  const serviceFor = (cfg: SandboxConfig): SandboxService => {
    const key = `${cfg.apiKey}\n${cfg.apiUrl ?? ""}`;
    if (current?.key !== key) {
      const client = deps.clientFor ? deps.clientFor(cfg) : new SdkClient(cfg);
      current = { key, service: new SandboxService(client, now) };
    }
    return current.service;
  };

  return defineModule<SandboxConfig>({
    id: "sandbox",
    title: "Cloud sandboxes",
    configSchema: sandboxConfigSchema,
    agentApi: {
      /** What the environment's helper needs: limits and paths, never the key. */
      async config(ctx) {
        const c = ctx.config;
        return {
          envName: ctx.env,
          maxSandboxes: c.maxSandboxes,
          autoStopMinutes: c.autoStopMinutes,
          maxCommandTimeoutSec: c.maxCommandTimeoutSec,
          defaultSize: c.defaultSize,
          maxSize: c.maxSize,
          defaultSnapshot: c.defaultSnapshot,
          home: HOME,
          transferRoots: TRANSFER_ROOTS,
          staging: STAGING,
        };
      },
      async list(ctx, a) {
        const { session } = parse(args.list, a);
        return { sandboxes: await serviceFor(ctx.config).list(ctx.env, session) };
      },
      async get(ctx, a) {
        return { sandbox: await serviceFor(ctx.config).owned(ctx.env, parse(args.id, a).id) };
      },
      async create(ctx, a) {
        const input = parse(args.create, a);
        const detail = { size: input.size ?? ctx.config.defaultSize, name: input.name, fromSnapshot: input.fromSnapshot, session: input.session };
        try {
          const r = await serviceFor(ctx.config).create(ctx.env, ctx.config, input);
          ctx.audit({ action: "sandbox.create", target: r.sandbox.id, detail, outcome: "ok" });
          return r;
        } catch (e) {
          ctx.audit({ action: "sandbox.create", detail, outcome: "error", error: describeError(e) });
          throw e;
        }
      },
      async remove(ctx, a) {
        const { id: sid } = parse(args.id, a);
        const s = await serviceFor(ctx.config).remove(ctx.env, sid);
        ctx.audit({ action: "sandbox.delete", target: s.id, outcome: "ok" });
        return { deleted: s.id };
      },
      async extend(ctx, a) {
        await serviceFor(ctx.config).extend(ctx.env, ctx.config, parse(args.id, a).id);
        return {};
      },
      async run(ctx, a) {
        const r = parse(args.run, a);
        return serviceFor(ctx.config).run(ctx.env, ctx.config, r.id, r.command, r.timeoutSec ?? 60);
      },
      /** Starts an agent's command (sandbox_exec); this is the call worth auditing. */
      async start(ctx, a) {
        const r = parse(args.start, a);
        const detail = { command: r.command.length > 300 ? `${r.command.slice(0, 300)}… (${r.command.length} chars)` : r.command };
        try {
          const processId = await serviceFor(ctx.config).start(ctx.env, r.id, r.command);
          ctx.audit({ action: "sandbox.exec", target: r.id, detail, outcome: "ok" });
          return { processId };
        } catch (e) {
          ctx.audit({ action: "sandbox.exec", target: r.id, detail, outcome: "error", error: describeError(e) });
          throw e;
        }
      },
      async status(ctx, a) {
        const r = parse(args.process, a);
        const exitCode = await serviceFor(ctx.config).status(ctx.env, r.id, r.processId);
        return { exitCode: exitCode ?? null };
      },
      async stop(ctx, a) {
        const r = parse(args.process, a);
        await serviceFor(ctx.config).stop(ctx.env, r.id, r.processId);
        return {};
      },
      async uploadUrl(ctx, a) {
        const r = parse(args.file, a);
        return serviceFor(ctx.config).uploadUrl(ctx.env, r.id, r.path);
      },
      async downloadUrl(ctx, a) {
        const r = parse(args.file, a);
        return serviceFor(ctx.config).downloadUrl(ctx.env, r.id, r.path);
      },
      async fileInfo(ctx, a) {
        const r = parse(args.file, a);
        return serviceFor(ctx.config).fileInfo(ctx.env, r.id, r.path);
      },
    },
    async test(cfg) {
      try {
        await serviceFor(cfg).listAll();
        return { ok: true, message: "Connected to the sandbox provider; the key can list sandboxes." };
      } catch (e) {
        return { ok: false, message: describeError(e) };
      }
    },
    adminRoutes: {
      /** Every sandbox T3 Manager created, in every environment. */
      async sandboxes(cfg) {
        const all = await serviceFor(cfg).listAll();
        return { sandboxes: all.map(publicInfo).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")) };
      },
      /** The admin kill switch. */
      async terminate(cfg, a, ctx) {
        const { id: sid } = parse(args.id, a);
        const s = await serviceFor(cfg).terminate(sid);
        ctx.audit({ env: s.labels[LABEL_ENV], action: "sandbox.terminate", target: s.id, outcome: "ok" });
        return { terminated: s.id };
      },
    },
    background(ctx) {
      let running = false;
      const sweep = async () => {
        const cfg = ctx.config();
        // Before the dashboard's first push, the env list says nothing: don't delete anything on it.
        if (!cfg || !ctx.hasState() || running) return;
        running = true;
        try {
          const r = await serviceFor(cfg).sweep(new Set(ctx.envs()));
          for (const s of r.orphaned) {
            ctx.audit({ env: s.labels[LABEL_ENV], action: "sandbox.reap", target: s.id, detail: { reason: "environment may no longer use sandboxes" }, outcome: "ok", by: "hub" });
          }
          if (r.dead.length || r.orphaned.length) ctx.log(`sweep: removed ${r.dead.length} stopped and ${r.orphaned.length} orphaned sandbox(es)`);
        } catch (e) {
          ctx.log(`sweep failed: ${describeError(e)}`);
        } finally {
          running = false;
        }
      };
      const first = setTimeout(() => void sweep(), Math.min(FIRST_SWEEP_MS, deps.sweepMs ?? FIRST_SWEEP_MS));
      const every = setInterval(() => void sweep(), deps.sweepMs ?? SWEEP_EVERY_MS);
      first.unref?.();
      every.unref?.();
      return () => {
        clearTimeout(first);
        clearInterval(every);
      };
    },
    describeError: (e) => describeError(e),
  });
}
