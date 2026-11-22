import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { allow, assertRoutePolicies, defineRoutes } from "../server/http/policy";
import type { AuthEnv } from "../server/auth";
import type { Db } from "../server/db";
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-rbac-"));
let app: Hono;
let database: Db;
let cookie: string;
// One row per former USER_ROUTES entry. Every alternative is exercised.
const formerUserRoutes: [string, string[]][] = [
  ["POST", ["/desktop/authorize"]], ["GET", ["/desktop/grants"]], ["DELETE", ["/desktop/grants/missing"]],
  ["GET", ["/me"]], ["POST", ["/me/password"]], ["GET", ["/me/usage"]],
  ["GET", ["/me/api-keys"]], ["POST", ["/me/api-keys"]], ["PATCH", ["/me/api-keys/missing"]], ["DELETE", ["/me/api-keys/missing"]],
  ["GET", ["/me/shares"]], ["POST", ["/me/shares/missing/stop"]], ["GET", ["/status"]], ["GET", ["/envs"]], ["GET", ["/envs/mine"]],
  ["GET", ["/envs/mine/logs", "/envs/mine/sessions"]], ["GET", ["/resources/usage"]],
  ["POST", ["/envs/mine/start", "/envs/mine/stop", "/envs/mine/restart", "/envs/mine/update", "/envs/mine/pair"]], ["DELETE", ["/envs/mine/sessions/missing"]],
  ["GET", ["/boards"]], ["GET", ["/boards/AB", "/boards/AB/stream"]], ["POST", ["/boards/AB/items"]],
  ["GET", ["/boards/items/missing"]], ["PATCH", ["/boards/items/missing"]], ["DELETE", ["/boards/items/missing"]],
  ["POST", ["/boards/items/missing/comments", "/boards/items/missing/links"]], ["DELETE", ["/boards/items/missing/links/missing"]],
  ["GET", ["/boards/items/missing/targets", "/boards/items/missing/projects"]], ["GET", ["/boards/AB/models"]],
  ["POST", ["/boards/items/missing/plan", "/boards/items/missing/plan/feedback", "/boards/items/missing/implement", "/boards/items/missing/run"]],
  ["POST", ["/boards/items/missing/review", "/boards/items/missing/review/stop"]],
  ["POST", ["/boards/items/missing/deps", "/boards/items/missing/archive", "/boards/items/missing/unarchive", "/boards/items/missing/clone"]],
  ["DELETE", ["/boards/items/missing/deps/missing"]], ["GET", ["/boards/AB/archived"]],
  ["GET", ["/boards/items/missing/links/missing/transcript"]], ["POST", ["/boards/items/missing/refine"]], ["GET", ["/me/inbox"]],
];
beforeAll(async () => {
  const d = await import("../server/db"); database = await d.pgliteDb(); await d.migrate(database); d.useDb(database); await (await import("./helpers/settings.js")).initializeSettings(database);
  const { users, owners, sessions } = await import("../server/users");
  const admin = await users.create({ username: "root", displayName: "Root", password: "password-1", role: "admin" }, null);
  const user = await users.create({ username: "alice", displayName: "Alice", password: "password-1", role: "user" }, admin.id);
  await owners.set("mine", user.id, admin.id); cookie = `t3m_sid=${(await sessions.create(user.id)).token}`;
  const { envs } = await import("../server/envs"); const { docker } = await import("../server/docker");
  vi.spyOn(docker, "ping").mockResolvedValue("OK"); vi.spyOn(envs, "list").mockResolvedValue([]); vi.spyOn(envs, "action").mockResolvedValue();
  for (const name of ["get", "logs", "sessions", "update", "pair", "revokeSession"] as const) vi.spyOn(envs, name).mockRejectedValue(new Error("No Docker in policy test"));
  vi.spyOn(console, "error").mockImplementation(() => {}); app = (await import("../server/index")).app as Hono;
});
afterAll(async () => { vi.restoreAllMocks(); await database?.close(); });
describe("former user access", () => {
  it("retains all 37 entries", () => expect(formerUserRoutes).toHaveLength(37));
  it.each(formerUserRoutes)("%s %j remains reachable for a signed-in user", async (method, paths) => {
    for (const path of paths) expect((await app.request(`/api${path}`, { method, headers: { cookie, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) })).status, `${method} ${path}`).not.toBe(403);
  });
});
it.each([["GET", "/users"], ["GET", "/settings"], ["GET", "/accounts"], ["GET", "/api-keys"], ["PUT", "/limits"], ["POST", "/envs"], ["PUT", "/envs/mine/features"], ["POST", "/boards"], ["PATCH", "/boards/AB"], ["PUT", "/boards/AB/archive-policy"]])("%s %s stays admin-only", async (method, path) => {
  expect((await app.request(`/api${path}`, { method, headers: { cookie, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) })).status).toBe(403);
});
it("keeps another person's environment hidden", async () => {
  expect((await app.request("/api/envs/theirs", { headers: { cookie } })).status).toBe(404);
});
it("rejects unregistered endpoints, including another handler on a protected path", () => {
  const router = new Hono<AuthEnv>(); defineRoutes(router).get("/safe", allow("user"), (c) => c.text("ok"));
  expect(assertRoutePolicies(router)).toEqual([{ method: "GET", path: "/safe", policy: "user" }]);
  router.get("/safe", (c) => c.text("unguarded")); expect(() => assertRoutePolicies(router)).toThrow("Missing route policy: GET /safe");
  const child = new Hono(); child.get("/unguarded", (c) => c.text("no")); const parent = new Hono(); parent.route("/child", child);
  expect(() => assertRoutePolicies(parent)).toThrow("GET /child/unguarded");
});
