import { handleError } from "./http/errors.js";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { currentUser, requireAuth, type AuthEnv } from "./auth.js";
import { config } from "./config.js";
import { dbState } from "./db.js";
import { docker } from "./docker.js";
import { settings, settingsWriteContext } from "./settings.js";
import { createAdminLocksApi } from "./locks.js";
import { createRuntime, type AppRuntime } from "./runtime/context.js";
import { assertRoutePolicies, defineRoutes } from "./http/policy.js";
import { Readiness, cachedCheck } from "./runtime/readiness.js";
import { RuntimeSupervisor } from "./runtime/supervisor.js";
import { Metrics } from "./runtime/metrics.js";
import { sseClosers } from "./runtime/shutdown.js";
import { registerRoutes as auditRoutes } from "./routes/audit.js";
import { registerRoutes as settingsRoutes } from "./routes/settings.js";
import { registerRoutes as activityRoutes } from "./routes/activity.js";
import { registerRoutes as envsRoutes } from "./routes/envs.js";
import { registerRoutes as apikeysRoutes } from "./routes/apikeys.js";
import { registerRoutes as sandboxRoutes } from "./routes/sandbox.js";
import { registerRoutes as authRoutes } from "./routes/auth.js";
import { registerRoutes as devapiRoutes } from "./routes/devapi.js";
import { registerRoutes as smallModelRoutes } from "./routes/small-model.js";
import { registerRoutes as desktopRoutes } from "./routes/desktop.js";
import { registerRoutes as resourcesRoutes } from "./routes/resources.js";
import { registerRoutes as skillsRoutes } from "./routes/skills.js";
import { registerRoutes as reviewBotRoutes } from "./routes/review-bot.js";
import { registerRoutes as meRoutes } from "./routes/me.js";
import { registerRoutes as usageRoutes } from "./routes/usage.js";
import { registerRoutes as inboxRoutes } from "./routes/inbox.js";
import { registerRoutes as setupRoutes } from "./routes/setup.js";
import { registerRoutes as envApiRoutes } from "./routes/env-api.js";
import { registerRoutes as webhooksRoutes } from "./routes/webhooks.js";
import { registerRoutes as gitRoutes } from "./routes/git.js";
import { registerRoutes as pteroRoutes } from "./routes/ptero.js";
import { registerRoutes as limitsRoutes } from "./routes/limits.js";
import { registerRoutes as usersRoutes } from "./routes/users.js";
import { registerRoutes as accountsRoutes } from "./routes/accounts.js";
import { registerRoutes as codemapsRoutes } from "./routes/codemaps.js";
import { registerRoutes as giteaRoutes } from "./routes/gitea.js";
import { registerRoutes as statusRoutes } from "./routes/status.js";
import { registerRoutes as agentsRoutes } from "./routes/agents.js";

export interface AppDeps {
  runtime?: AppRuntime;
  readiness?: Readiness;
  supervisor?: RuntimeSupervisor;
  metrics?: Metrics;
  metricsToken?: string;
}

/** Build handlers only; database bootstrap, timers, signals and listeners belong to main.ts. */
export function createApp(deps: AppDeps = {}) {
  const supervisor = deps.supervisor ?? deps.runtime?.supervisor ?? new RuntimeSupervisor();
  const runtime = deps.runtime ?? createRuntime(supervisor);
  const readiness = deps.readiness ?? new Readiness();
  if (!deps.readiness) {
    readiness.addReadinessCheck("database", () => dbState().state === "ready");
    readiness.addReadinessCheck("settings", () => settings.readiness());
    readiness.addReadinessCheck("docker", cachedCheck(() => docker.ping().then(() => true)));
    readiness.addReadinessCheck("env-networks", () => {
      const worker = supervisor.stats().find((s) => s.name === "env-networks");
      return !worker || worker.lastRunOk === true;
    });
  }
  const metrics = deps.metrics ?? new Metrics({
    workers: () => supervisor.stats(),
    meterLag: () => {
      const state = runtime.meter.state();
      return state.lastRunAt ? Math.max(0, (Date.now() - state.lastRunAt) / 1000) : 0;
    },
    containers: () => runtime.resourceMonitor.containerCounts(),
    sse: () => sseClosers.size,
  });
  const app = new Hono<AuthEnv>();
  const envApp = new Hono<AuthEnv>();
  app.use("*", metrics.middleware());
  app.get("/healthz", (c) => c.json({ ok: true }));
  envApp.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    const state = await readiness.status();
    return c.json(state, state.ready ? 200 : 503);
  });
  app.get("/metrics", async (c) => {
    const token = deps.metricsToken ?? process.env.METRICS_TOKEN;
    const bearer = token && c.req.header("authorization") === `Bearer ${token}`;
    if (!bearer) {
      const user = await currentUser(c);
      if (!user) return c.json({ error: "Sign in required" }, 401);
      if (user.role !== "admin") return c.json({ error: "Only admins can do that" }, 403);
    }
    c.header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    return c.body(metrics.render());
  });
  app.onError(handleError);
  envApp.onError(handleError);
  authRoutes(app, runtime);
  setupRoutes(app, runtime);
  devapiRoutes(app, runtime);
  desktopRoutes(app, runtime);
  webhooksRoutes(app, runtime);
  envApiRoutes(envApp, runtime);
  // An environment endpoint must never fall through to the cookie API or SPA.
  app.all("/api/env/*", (c) => c.json({ error: "Not found" }, 404));
  const api = new Hono<AuthEnv>();
  defineRoutes(api).use("*", requireAuth);
  defineRoutes(api).use("*", async (c,next) => {
    const match=c.req.header("if-match");
    const expectVersion=match === undefined ? undefined : Number(match.replaceAll('"',""));
    if (expectVersion !== undefined && (!Number.isInteger(expectVersion) || expectVersion < 0)) return c.json({error:"Invalid If-Match settings version"},400);
    await settingsWriteContext.run({actor:c.get("user").id,expectVersion},next);
  });
  api.route("/desktop", runtime.desktopAuth.cookieApi);
  api.route("/boards", runtime.boards.api);
  api.route("/settings", createAdminLocksApi());
  settingsRoutes(api, runtime);
  auditRoutes(api, runtime);
  activityRoutes(api, runtime);
  envsRoutes(api, runtime);
  apikeysRoutes(api, runtime);
  sandboxRoutes(api, runtime);
  smallModelRoutes(api, runtime);
  resourcesRoutes(api, runtime);
  skillsRoutes(api, runtime);
  reviewBotRoutes(api, runtime);
  meRoutes(api, runtime);
  usageRoutes(api, runtime);
  inboxRoutes(api);
  gitRoutes(api, runtime);
  pteroRoutes(api, runtime);
  limitsRoutes(api, runtime);
  usersRoutes(api, runtime);
  accountsRoutes(api, runtime);
  codemapsRoutes(api, runtime);
  giteaRoutes(api, runtime);
  statusRoutes(api, runtime);
  agentsRoutes(api, runtime);
  const routePolicies = assertRoutePolicies(api).map((r) => ({ ...r, path: `/api${r.path === "/" ? "" : r.path}` }));
  app.route("/api", api);
  if (existsSync(config.webDir)) {
    const indexHtml = readFileSync(path.join(config.webDir, "index.html"), "utf8");
    app.use("/assets/*", serveStatic({ root: path.relative(process.cwd(), config.webDir) }));
    app.use("/favicon.svg", serveStatic({ root: path.relative(process.cwd(), config.webDir) }));
    app.get("*", (c) => c.html(indexHtml));
  }
  return { app, envApp, runtime, supervisor, readiness, metrics, routePolicies,
    addReadinessCheck: readiness.addReadinessCheck.bind(readiness) };
}
export const application = createApp();
export const { app, envApp, addReadinessCheck } = application;
