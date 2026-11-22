import { gatewayId, reconcileEnvNetworks } from "../docker.js";
import { ENV_NETWORK_CHECK_MS, envNetworkTicker } from "./envnetworks.js";
import { pruneAudit } from "../audit.js";
import { settings } from "../settings.js";
import { config } from "../config.js";
import { db } from "../db.js";
import { userKeys } from "../apikeys.js";
import { modelKeys } from "../modelkeys.js";
import { directory } from "../users.js";
import { mcpHub } from "../mcphub.js";
import { pullHubAudit, HUB_AUDIT_EVERY_MS } from "../hubaudit.js";
import { sweepGitea } from "../boards-sync.js";
import { defaultBoardDeps } from "../boards.js";
import { sweepIdentities } from "../shares.js";
import { sweepDesktopSessions, superviseDesktopCleanup } from "../desktopauth.js";
import { archiveSweep, snapshotSettled, ARCHIVE_SWEEP_MS, SNAPSHOT_SWEEP_MS } from "../boards-extra.js";
import { envs } from "../envs.js";
import { GC_EVERY_MS } from "../workers.js";
import { SKILLS_GIT_POLL_MS } from "../skillsgit.js";
import { SAMPLE_EVERY_MS } from "../resources.js";
import { needsSetup, setupCodeForLog, setupKind } from "../setup.js";
import type { AppRuntime } from "./context.js";
import type { RuntimeSupervisor } from "./supervisor.js";

/** Called after migrations and settings are ready. Every background worker has one owner. */
export function startRuntime(r: AppRuntime, supervisor: RuntimeSupervisor): void {
  superviseDesktopCleanup(supervisor);
  supervisor.loop({ name: "env-networks", everyMs: ENV_NETWORK_CHECK_MS, initialDelayMs: 0, run: envNetworkTicker({ gatewayId, reconcile: () => reconcileEnvNetworks(Object.keys(settings.raw.envs)) }) });
  supervisor.loop({name:"audit-retention",everyMs:3600_000,run:()=>pruneAudit(db(),settings.raw.audit.retentionDays,Date.now(),supervisor.signal).then(()=>undefined)});
  if (config.proxyManagementKey) supervisor.loop({ name: "meter", everyMs: 10_000, initialDelayMs: 1000, run: () => r.meter.tick() });
  supervisor.loop({ name: "key-refresh", everyMs: 60_000, initialDelayMs: 0, run: async () => {
    const results = await Promise.allSettled([userKeys.reload(), modelKeys.reload(), userKeys.prune(), directory.refresh()]);
    const failed = results.find((r) => r.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  } });
  supervisor.loop({ name: "desktop-cleanup", everyMs: 60_000, initialDelayMs: 0, run: () => sweepDesktopSessions(r.desktopDeps) });
  supervisor.loop({ name: "identity-sweep", everyMs: 5 * 60_000, initialDelayMs: 0, run: () => sweepIdentities() });
  supervisor.loop({ name: "hub-audit", everyMs: HUB_AUDIT_EVERY_MS, initialDelayMs: 0, run: () => pullHubAudit({
    db, fetch: (after, limit) => mcpHub.audit(after, limit), ownerOf: (env) => directory.ownerOf(env)?.id, configured: () => mcpHub.configured,
  }) });
  supervisor.loop({ name: "gitea-board-sweep", everyMs: 60_000, run: () => sweepGitea(defaultBoardDeps) });
  supervisor.loop({ name: "archive-sweep", everyMs: ARCHIVE_SWEEP_MS, run: () => archiveSweep(r.boardExtraDeps, r.boards.store) });
  supervisor.loop({ name: "transcript-sweep", everyMs: SNAPSHOT_SWEEP_MS, run: () => snapshotSettled(r.boardExtraDeps) });
  supervisor.loop({ name: "skills-git", everyMs: SKILLS_GIT_POLL_MS, initialDelayMs: 0, run: () => r.skillsGit.poll() });
  supervisor.loop({ name: "worker-gc", everyMs: GC_EVERY_MS, run: () => r.workerCleanup() });
  supervisor.loop({ name: "resource-monitor", everyMs: SAMPLE_EVERY_MS, initialDelayMs: 0, run: () => r.resourceMonitor.tick() });
  supervisor.service({ name: "codemaps", start: () => r.codemapRunner.start(supervisor), stop: () => r.codemapRunner.stop() });
  supervisor.service({ name: "reviews", start: () => r.reviewRunner.start(undefined, supervisor), stop: () => r.reviewRunner.stop() });
  supervisor.service({ name: "board-watcher", start: () => undefined, stop: () => r.boardWatcher.dispose() });
  supervisor.service({ name: "thread-streams", start: () => undefined, stop: () => r.streams.stopAll() });
  supervisor.service({ name: "skills-sync", start: () => undefined, stop: () => r.skillsGit.stop() });
  supervisor.track(directory.refresh().then(() => {
    if (needsSetup()) {
      const how = setupKind() === "upgrade" ? "the current ADMIN_PASSWORD or this setup code" : "this setup code";
      console.log(`T3 Manager needs setting up. Open the dashboard and enter ${how}:\n\n    ${setupCodeForLog()}\n`);
    } else if (config.adminPassword) console.warn("ADMIN_PASSWORD is set but no longer used. You can remove it from .env.");
  })).catch(() => undefined);
  for (const [name, run] of Object.entries({ recover: () => envs.recoverBackups(), git: () => envs.syncGit(), gitea: () => envs.syncGitea(), agents: () => envs.syncAgents(), sandbox: () => envs.syncSandbox() })) {
    void supervisor.run(`startup-${name}`, async () => {
      const result = await run();
      if (result && "failed" in result && result.failed.length) console.warn(`${name} settings not applied to: ${result.failed.map((f) => f.env).join(", ")}`);
    });
  }
  void supervisor.run("startup-hub", async () => {
    const result = await envs.syncHub();
    if (!result.hubError) return;
    let attempts = 0;
    const stop = supervisor.loop({ name: "hub-startup-retry", everyMs: 10_000, run: async () => {
      try { await envs.pushHubState(); stop(); }
      catch (error) { if (++attempts >= 6) stop(); throw error; }
    } });
  });
}
