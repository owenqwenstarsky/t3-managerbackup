import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AuthEnv } from "../auth.js";
import { verifyWebhookSignature } from "../codemaps.js";
import { defaultBoardDeps } from "../boards.js";
import { sweepGitea } from "../boards-sync.js";
import { settings } from "../settings.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(app: Hono<AuthEnv>, deps: AppRuntime) {
  const { jsonTooLarge, codemapRunner, reviewRunner, skillsGit } = deps;
  const r = defineRoutes(app);
  r.post("/api/hooks/skills", allow("public"), bodyLimit({ maxSize: 25 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
    const s = settings.raw.skillsGit;
    const raw = Buffer.from(await c.req.arrayBuffer());
    const sig = c.req.header("x-gitea-signature") ?? c.req.header("x-hub-signature-256");
    if (!verifyWebhookSignature(s.webhookSecret, raw, sig)) return c.json({ error: "bad signature" }, 401);
    if (!s.enabled) return c.json({ ok: true, ignored: "skill sync is off" }, 202);
    void deps.supervisor.track(skillsGit.sync()).catch(() => undefined);
    return c.json({ ok: true }, 202);
  });

  /**
   * Gitea push and pull request webhooks (signed with the review bot's webhook
   * secret): the board sweep and the review bot look right away instead of at
   * their next poll. The payload only triggers; what changed is read from Gitea.
   */

  r.post("/api/hooks/gitea", allow("public"), bodyLimit({ maxSize: 25 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const sig = c.req.header("x-gitea-signature") ?? c.req.header("x-hub-signature-256");
    if (!verifyWebhookSignature(settings.raw.reviewBot.webhookSecret, raw, sig)) return c.json({ error: "bad signature" }, 401);
    void deps.supervisor.track(sweepGitea(defaultBoardDeps)).catch(() => undefined);
    reviewRunner.kick();
    return c.json({ ok: true }, 202);
  });

  r.post("/api/hooks/codemap/:repoId", allow("public"), bodyLimit({ maxSize: 25 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
    const s = settings.raw.codemaps;
    const raw = Buffer.from(await c.req.arrayBuffer());
    const sig = c.req.header("x-gitea-signature") ?? c.req.header("x-hub-signature-256");
    if (!verifyWebhookSignature(s.webhookSecret, raw, sig)) return c.json({ error: "bad signature" }, 401);
    const id = c.req.param("repoId");
    if (!s.repos.some((r) => r.id === id)) return c.json({ error: "unknown repo" }, 404);
    if (!s.enabled) return c.json({ ok: true, ignored: "code maps are off" }, 202);
    codemapRunner.kick({ repo: id });
    return c.json({ ok: true }, 202);
  });

}
