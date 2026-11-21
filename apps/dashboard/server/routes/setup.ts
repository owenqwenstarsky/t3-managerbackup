import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { csrfCheck, clientIp, setSessionCookie, type AuthEnv } from "../auth.js";
import { config } from "../config.js";
import { dbState } from "../db.js";
import { clearSetupCookie, checkSetupSecret, completeSetup, issueSetupCookie, needsSetup, setupInfo, setupKind, setupVerified } from "../setup.js";
import { directory, sessions } from "../users.js";
import { envKeys, keyFingerprint, setPolicy } from "../limits.js";
import { Pricer } from "../pricing.js";
import { LABEL_NAME, LABEL_OWNER, listEnvContainers } from "../docker.js";
import { envs, HttpError } from "../envs.js";
import { proxy } from "../proxy.js";
import { settings } from "../settings.js";
import { type CreatedUser, type UsageGuide } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(app: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, throttle, BUSY, jsonTooLarge, signInBodyLimit, sessionInfoFor } = deps;
  const setupApi = new Hono();

  async function existingEnvs() {
    const containers = await listEnvContainers().catch(() => []);
    return setupInfo(
      containers.map((ct) => ({
        name: ct.Labels[LABEL_NAME] ?? ct.Names[0]?.replace(/^\//, "") ?? ct.Id,
        owner: ct.Labels[LABEL_OWNER] || undefined,
        createdAt: ct.Created * 1000,
      })),
    );
  }

  async function usageGuide(): Promise<UsageGuide> {
    if (!config.proxyManagementKey) return { envs: [], error: "The model proxy isn't configured" };
    const now = Date.now();
    const byFp = new Map(envKeys().map(({ env, key }) => [keyFingerprint(key), env]));
    const pricer = new Pricer(settings.raw.pricing);
    type Raw = { series: { group: Record<string, string>; total: { input: number; output: number; cache_read: number; cache_creation: number } }[] };
    const spend = async (from: number) => {
      const raw = await proxy.usage<Raw>("timeseries", { from: String(from), to: String(now), group: "key,model", limit: "1000", step: "day" });
      const out = new Map<string, number>();
      for (const s of raw.series) {
        const env = byFp.get(s.group.key ?? "");
        if (!env) continue;
        const cost = pricer.cost(s.group.model ?? "", s.total) ?? 0;
        out.set(env, (out.get(env) ?? 0) + Math.round(cost * 1e6));
      }
      return out;
    };
    try {
      const [week, fiveHours] = await Promise.all([spend(now - 7 * 86400_000), spend(now - 5 * 3600_000)]);
      const envs = [...byFp.values()].map((env) => ({ env, last7dMicros: week.get(env) ?? 0, last5hMicros: fiveHours.get(env) ?? 0 }));
      return { envs: envs.sort((a, b) => b.last7dMicros - a.last7dMicros) };
    } catch (e) {
      return { envs: [], error: (e as Error).message };
    }
  }

  const usdLimit = z.number().min(0).max(1e6).nullable();

  const toMicros = (usd: number | null) => (usd === null ? null : Math.round(usd * 1e6));

  const setupAccount = z.object({ username: z.string().max(100), displayName: z.string().max(200), password: z.string().max(500) });

  const setupSchema = z.object({
    admin: setupAccount,
    assignments: z
      .array(
        z.object({
          env: z.string().max(100),
          to: z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("admin") }),
            z.object({ kind: z.literal("new"), username: z.string().max(100), displayName: z.string().max(200) }),
          ]),
        }),
      )
      .max(1000),
    limits: z.object({ enabled: z.boolean(), fiveHourUsd: usdLimit, weeklyUsd: usdLimit }).optional(),
  });

  setupApi.use("*", async (c, next) => {
    const csrf = csrfCheck(c);
    if (csrf) return csrf;
    if (dbState().state !== "ready") throw new HttpError(503, "The database isn't available yet");
    await directory.ensureLoaded();
    if (!needsSetup()) return c.json({ error: "T3 Manager is already set up" }, 409);
    await next();
  });

  defineRoutes(setupApi).post("/verify", allow("public"), signInBodyLimit, async (c) => {
    const { secret } = await body(c, z.object({ secret: z.string().max(500) }));
    const keys = { user: "(setup)", ip: clientIp(c) };
    const wait = throttle.wait(keys);
    if (wait > 0) return c.json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)} s.` }, 429);
    if (!throttle.begin(keys)) return c.json({ error: BUSY }, 429);
    try {
      if (!checkSetupSecret(secret)) {
        throttle.fail(keys);
        await new Promise((r) => setTimeout(r, 600));
        return c.json({ error: setupKind() === "upgrade" ? "That isn't the current admin password or the setup code" : "That isn't the setup code" }, 401);
      }
    } finally {
      throttle.end(keys);
    }
    throttle.succeed(keys);
    issueSetupCookie(c);
    return c.json({ ok: true });
  });

  setupApi.use("*", async (c, next) => {
    if (!setupVerified(c)) return c.json({ error: "Enter the setup code or the current admin password first", code: "setup_unverified" }, 401);
    await next();
  });

  defineRoutes(setupApi).get("/info", allow("public"), async (c) => c.json(await existingEnvs()));
  /** Recent spend per environment, to help pick limits. */

  defineRoutes(setupApi).get("/usage-guide", allow("public"), async (c) => c.json(await usageGuide()));

  defineRoutes(setupApi).post("/complete", allow("public"), bodyLimit({ maxSize: 3 * 1024 * 1024, onError: jsonTooLarge }), async (c) => {
    const input = await body(c, setupSchema);
    const known = new Set((await existingEnvs()).envs.map((e) => e.name));
    const unknown = input.assignments.filter((a) => !known.has(a.env)).map((a) => a.env);
    if (unknown.length) throw new HttpError(400, `Unknown environments: ${unknown.join(", ")}`);
    const limits = input.limits;
    const result = await completeSetup(input, async (q, admin) => {
      if (limits) await setPolicy(q, { enabled: limits.enabled, fiveHourMicros: toMicros(limits.fiveHourUsd), weeklyMicros: toMicros(limits.weeklyUsd) }, admin.id);
    });
    clearSetupCookie(c);
    const { token } = await sessions.create(result.admin.id, c.req.header("user-agent"), result.admin.password_hash);
    setSessionCookie(c, token);
    console.log(`Setup finished: admin ${result.admin.username}, ${result.created.length} new user(s).`);
    if (config.adminPassword) console.warn("ADMIN_PASSWORD is no longer used; you can remove it from .env.");
    void envs.syncGit().catch(() => undefined);
    return c.json({ session: await sessionInfoFor(result.admin.id), created: result.created satisfies CreatedUser[] });
  });

  app.route("/api/setup", setupApi);
}
