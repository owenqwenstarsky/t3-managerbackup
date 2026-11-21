import { serve } from "@hono/node-server";
import { application } from "./app.js";
import { loadSettings, settings } from "./settings.js";
import { config } from "./config.js";
import { connectDb, db, dbState } from "./db.js";
import { envOperations } from "./envs.js";
import { lockWaiters } from "./locks.js";
import { sseClosers, createShutdown, type HttpServer } from "./runtime/shutdown.js";
import { startRuntime } from "./runtime/start.js";

export async function start(): Promise<void> {
  const { app, envApp, readiness, supervisor, runtime } = application;
  const servers: HttpServer[] = [];
  const shutdown = createShutdown({
    unready: () => readiness.shutdown(), servers,
    closeStreams: () => { sseClosers.close(); runtime.streams.stopAll(); },
    releaseLocks: () => lockWaiters.close(), supervisor,
    drainOperations: () => envOperations.drain(),
    closeDb: async () => { if (dbState().state === "ready") await db().close(); },
    exit: (code) => process.exit(code),
  });
  process.once("SIGTERM", () => { void shutdown(); });
  process.once("SIGINT", () => { void shutdown(); });
  // Serve only after migrations, encryption keys and the settings snapshot have loaded.
  await supervisor.track(connectDb(config.databaseUrl, console, supervisor.signal));
  if (supervisor.signal.aborted) return;
  if (dbState().state === "ready") {
    await supervisor.track(loadSettings(db()));
    if (settings.readiness() === true) startRuntime(runtime, supervisor);
  }
  servers.push(serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    console.log(`T3 Manager dashboard on http://${info.address}:${info.port}`);
  }));
  servers.push(serve({ fetch: envApp.fetch, port: config.envApiPort, hostname: config.host }, (info) => {
    console.log(`T3 Manager environment API on http://${info.address}:${info.port}`);
  }));

}

if (!process.env.VITEST) void start().catch((error) => { console.error(error); process.exitCode = 1; });
