import { Hono } from "hono";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import { Readiness, cachedCheck } from "../server/runtime/readiness";
import { Metrics } from "../server/runtime/metrics";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-health-"));
let createApp: typeof import("../server/app").createApp;
const who = vi.hoisted(() => ({ current: null as null | { role: "user" | "admin" } }));
vi.mock("../server/auth", async (original) => ({ ...await original<object>(), currentUser: async () => who.current }));
beforeAll(async () => { createApp = (await import("../server/app")).createApp; });

it("health is public on both listeners; readiness explains failed checks and shutdown", async () => {
  const readiness = new Readiness();
  let ready = false;
  readiness.addReadinessCheck("database", () => ready);
  const { app, envApp } = createApp({ readiness });
  expect((await app.request("/healthz")).status).toBe(200);
  expect((await envApp.request("/healthz")).status).toBe(200);
  const failed = await app.request("/readyz");
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ ready: false, reasons: ["database"] });
  ready = true;
  expect((await app.request("/readyz")).status).toBe(200);
  readiness.shutdown();
  expect(await (await app.request("/readyz")).json()).toEqual({ ready: false, reasons: ["shutting down"] });
  expect((await envApp.request("/api/session")).status).toBe(404);
  expect((await app.request("/api/env/boards/agent/boards")).status).toBe(404);
});
it("caches concurrent Docker readiness checks for ten seconds", async () => {
  vi.useFakeTimers();
  const ping = vi.fn(async () => true);
  const check = cachedCheck(ping);
  await Promise.all([check(), check()]);
  expect(ping).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  await check();
  expect(ping).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});
it("metrics require an admin session or the configured token", async () => {
  who.current = null;
  const { app } = createApp({ metricsToken: "secret" });
  expect((await app.request("/metrics")).status).toBe(401);
  expect((await app.request("/metrics", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await app.request("/metrics", { headers: { authorization: "Bearer secret" } })).status).toBe(200);
  who.current = { role: "user" };
  expect((await app.request("/metrics")).status).toBe(403);
  who.current = { role: "admin" };
  expect((await app.request("/metrics")).status).toBe(200);
  who.current = null;
  expect((await createApp({ metricsToken: "" }).app.request("/metrics", { headers: { authorization: "Bearer " } })).status).toBe(401);
});
it("HTTP histograms label registered patterns, never environment names or arbitrary URLs", async () => {
  const metrics = new Metrics();
  const app = new Hono();
  app.use("*", metrics.middleware());
  app.get("/metrics", (c) => c.text(metrics.render()));
  app.get("/sample/:id", (c) => c.text("ok"));
  await app.request("/sample/one");
  await app.request("/sample/two");
  await app.request("/missing-1234");
  const text = await (await app.request("/metrics", { headers: { authorization: "Bearer secret" } })).text();
  expect(text).toContain('route="/sample/:id"');
  expect(text).toContain('route="/*"');
  expect(text).not.toMatch(/sample\/(one|two)|missing-1234/);
  expect(text).toContain('route="/sample/:id",status="200"} 2');
});

it("uses METRICS_TOKEN from the environment and exports worker, meter, container and SSE metrics", async () => {
  vi.stubEnv("METRICS_TOKEN", "environment-token");
  who.current = null;
  const metrics = new Metrics({ workers: () => [{ name: "meter", runs: 2, errors: 1, lastOk: 12_000, durationMs: 5, running: true }],
    meterLag: () => 3, containers: () => ({ running: 4, exited: 1 }), sse: () => 2 });
  const { app } = createApp({ metrics });
  const response = await app.request("/metrics", { headers: { authorization: "Bearer environment-token" } });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain('t3m_worker_runs_total{worker="meter"} 2');
  expect(text).toContain('t3m_worker_errors_total{worker="meter"} 1');
  expect(text).toContain('t3m_worker_last_success_seconds{worker="meter"} 12');
  expect(text).toContain('t3m_worker_running{worker="meter"} 1');
  expect(text).toContain('t3m_meter_lag_seconds 3');
  expect(text).toContain('t3m_containers{state="exited"} 1');
  expect(text).toContain('t3m_sse_connections 2');
  vi.unstubAllEnvs();
});

it("reports network reconciliation failure through readiness and clears it on recovery", async () => {
  const { RuntimeSupervisor } = await import("../server/runtime/supervisor.js");
  const supervisor = new RuntimeSupervisor();
  const warn = vi.spyOn(console,"warn").mockImplementation(()=>undefined);
  const { app } = createApp({supervisor});
  await supervisor.run("env-networks",async()=>{throw new Error("gateway missing");});
  expect(supervisor.stats()[0]).toMatchObject({errors:1,lastRunOk:false,lastError:"gateway missing"});
  expect((await (await app.request("/readyz")).json()).reasons).toContain("env-networks");
  await supervisor.run("env-networks",async()=>undefined);
  expect(supervisor.stats()[0]).toMatchObject({errors:1,lastRunOk:true});
  expect((await (await app.request("/readyz")).json()).reasons).not.toContain("env-networks");
  await supervisor.stop(); warn.mockRestore();
});
