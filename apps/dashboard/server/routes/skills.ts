import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { newWebhookSecret } from "../codemaps.js";
import { isPool } from "../workers.js";
import { validateSkillsGit } from "../skillsgit.js";
import { envs, HttpError } from "../envs.js";
import { settings } from "../settings.js";
import { skillStore } from "../skillstore.js";
import { SKILL_LIMITS } from "../skills.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, checkOrThrow, syncSkills, skillsGit, attachment } = deps;
  const skillsState = () => {
    const skills = skillStore.list();
    const g = settings.raw.skillsGit;
    return {
      skills,
      usage: skillStore.usage(skills),
      git: { enabled: g.enabled, url: g.url, branch: g.branch, path: g.path, env: g.env, managed: g.managed, lastSha: g.lastSha, lastSyncAt: g.lastSyncAt, lastError: g.lastError, webhookSecret: g.webhookSecret },
    };
  };
  /** After a change: the new state, and where it went. */

  const skillsReply = async (c: Context, extra: Record<string, unknown> = {}) => c.json({ ...skillsState(), ...extra, sync: await syncSkills() });

  const skillPathQuery = (c: Context) => c.req.query("path") ?? "";
  /** Text as UTF-8, binary as base64. */

  const fileContent = z.object({ content: z.string(), encoding: z.enum(["utf8", "base64"]).default("utf8") });

  const decode = (f: { content: string; encoding: "utf8" | "base64" }) => Buffer.from(f.content, f.encoding);

  const r = defineRoutes(api);
  r.get("/skills", allow("admin"), (c) => c.json(skillsState()));

  r.post("/skills", allow("admin"), async (c) => {
    const input = await body(c, z.object({ name: z.string().max(100), description: z.string().max(SKILL_LIMITS.maxDescriptionLength * 2).default("") }));
    skillStore.create(input.name.trim(), input.description);
    return skillsReply(c);
  });

  r.post("/skills/sync", allow("admin"), (c) => skillsReply(c));

  r.put("/skills/git", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({ enabled: z.boolean().optional(), url: z.string().trim().max(500).optional(), branch: z.string().trim().max(200).optional(), path: z.string().trim().max(200).optional(), env: z.string().trim().max(63).optional() }),
    );
    const cur = settings.raw.skillsGit;
    const next = { ...cur, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
    next.path = next.path.replace(/^\/+|\/+$/g, "");
    checkOrThrow(validateSkillsGit(next));
    if (next.env && next.env !== cur.env && !isPool(next.env) && !(await envs.list()).some((e) => e.name === next.env)) throw new HttpError(400, `No environment named ${next.env}`);
    // A different repository or folder: what the old one synced is no longer Git's to delete.
    const moved = next.url !== cur.url || next.path !== cur.path;
    await settings.update({ skillsGit: { ...next, ...(moved ? { managed: [], lastSha: undefined, lastError: undefined } : {}) } });
    if (next.enabled) void skillsGit.sync(true).catch(() => undefined);
    return c.json(skillsState());
  });
  /** Syncs now, even when the branch hasn't moved. */

  r.post("/skills/git/sync", allow("admin"), async (c) => {
    const s = settings.raw.skillsGit;
    if (!s.url || !s.env) throw new HttpError(409, "Set up the repository and environment first");
    let result: Awaited<ReturnType<typeof skillsGit.sync>> | undefined;
    try {
      result = await skillsGit.sync(true);
    } catch (e) {
      throw new HttpError(502, `Sync failed: ${(e as Error).message}`);
    }
    return c.json({ ...skillsState(), result });
  });

  r.post("/skills/git/webhook-secret", allow("admin"), async (c) => {
    await settings.update({ skillsGit: { ...settings.raw.skillsGit, webhookSecret: newWebhookSecret() } });
    return c.json(skillsState());
  });

  r.post("/skills/import", allow("admin"),
    // Base64 grows the upload by a third.
    bodyLimit({ maxSize: Math.ceil(SKILL_LIMITS.maxTotalBytes * 1.4) + 64 * 1024, onError: (c) => c.json({ error: "That upload is too large" }, 413) }),
    async (c) => {
      const input = await body(
        c,
        z.object({
          files: z.array(z.object({ path: z.string().max(1000), data: z.string() })).min(1).max(SKILL_LIMITS.maxFilesPerSkill * 10),
          into: z.object({ skill: z.string(), dir: z.string().optional() }).optional(),
          replace: z.boolean().default(false),
          fallbackName: z.string().max(200).optional(),
        }),
      );
      const result = skillStore.import(
        input.files.map((f) => ({ path: f.path, data: Buffer.from(f.data, "base64") })),
        { into: input.into, replace: input.replace, fallbackName: input.fallbackName },
      );
      return skillsReply(c, { imported: result });
    },
  );

  r.get("/skills/:name/file", allow("admin"), (c) => c.json(skillStore.read(c.req.param("name"), skillPathQuery(c))));

  r.get("/skills/:name/raw", allow("admin"), (c) => {
    const { path: p, data } = skillStore.raw(c.req.param("name"), skillPathQuery(c));
    return c.body(new Uint8Array(data), 200, { "Content-Type": "application/octet-stream", "Content-Disposition": attachment(p.split("/").pop() ?? p) });
  });

  r.get("/skills/:name/zip", allow("admin"), (c) => {
    const name = c.req.param("name");
    return c.body(new Uint8Array(skillStore.zip(name)), 200, { "Content-Type": "application/zip", "Content-Disposition": attachment(`${name}.zip`) });
  });

  r.put("/skills/:name/file", allow("admin"),
    bodyLimit({ maxSize: Math.ceil(SKILL_LIMITS.maxFileBytes * 1.4) + 64 * 1024, onError: (c) => c.json({ error: "That file is too large" }, 413) }),
    async (c) => {
      const input = await body(c, fileContent.extend({ path: z.string().max(1000), create: z.boolean().default(false) }));
      const p = skillStore.writeFile(c.req.param("name"), input.path, decode(input), { create: input.create });
      return skillsReply(c, { path: p });
    },
  );

  r.delete("/skills/:name/file", allow("admin"), async (c) => {
    skillStore.deleteFile(c.req.param("name"), skillPathQuery(c));
    return skillsReply(c);
  });

  r.post("/skills/:name/move", allow("admin"), async (c) => {
    const input = await body(c, z.object({ from: z.string().max(1000), to: z.string().max(1000) }));
    const p = skillStore.move(c.req.param("name"), input.from, input.to);
    return skillsReply(c, { path: p });
  });

  r.post("/skills/:name/rename", allow("admin"), async (c) => {
    const input = await body(c, z.object({ to: z.string().max(100) }));
    skillStore.rename(c.req.param("name"), input.to.trim());
    return skillsReply(c);
  });

  r.delete("/skills/:name", allow("admin"), async (c) => {
    skillStore.deleteSkill(c.req.param("name"));
    return skillsReply(c);
  });

}
