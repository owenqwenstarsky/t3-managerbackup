/**
 * What the dashboard tells the MCP hub about each environment (cloud
 * sandboxes, its own Pterodactyl access) and how it copies the hub's audit
 * log into audit_log.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../server/db";
import { agentActivity, pullHubAudit } from "../server/hubaudit";
import { buildHubState, type HubAuditEntry, modulesFor, newMcpToken, pteroScope, tokenHash } from "../server/mcphub";
import { DEFAULT_PTERO, hubApplyScript, type PteroSettings } from "../server/ptero";
import { DEFAULT_SANDBOX, type SandboxSettings } from "../server/sandbox";
import type { EnvRecord } from "../server/settings";

const ptero: PteroSettings = {
  ...DEFAULT_PTERO,
  enabled: true,
  apiKey: "ptlc_secret",
  panelUrl: "https://panel.example",
  servers: [
    { id: "1a2b3c4d", name: "Lobby", mode: "full" },
    { id: "9f8e7d6c", name: "Survival", mode: "read-only" },
  ],
};
const sandbox = (over: Partial<SandboxSettings> = {}): SandboxSettings => ({ ...DEFAULT_SANDBOX, enabled: true, apiKey: "boat_secret", ...over });

describe("hub state", () => {
  const tokens = { alice: newMcpToken(), bob: newMcpToken(), carol: newMcpToken() };
  const envs: Record<string, EnvRecord> = {
    alice: { createdAt: 1, mcpToken: tokens.alice, features: { ptero: true, sandbox: true }, pteroAccess: { base: "read-only", servers: { "9f8e7d6c": "full", deadbeef: "full" } } },
    bob: { createdAt: 1, mcpToken: tokens.bob, features: { ptero: true } },
    carol: { createdAt: 1, mcpToken: tokens.carol, pteroAccess: { base: "hidden", servers: {} } },
  };

  it("gives sandboxes to every environment, with the key only in the module config", () => {
    const s = buildHubState({ envs, ptero, sandbox: sandbox(), publicUrl: "http://mcp-hub:8318" });
    expect(s.envs.map((e) => [e.name, e.modules])).toEqual([
      ["alice", ["ptero", "sandbox"]],
      ["bob", ["ptero", "sandbox"]],
      ["carol", ["sandbox"]],
    ]);
    expect(s.modules.sandbox).toMatchObject({ apiKey: "boat_secret", maxSandboxes: 3 });
    expect(JSON.stringify(s.envs)).not.toContain("boat_secret");
    expect(s.envs[0]!.tokenHash).toBe(tokenHash(tokens.alice));
  });

  it("gives sandboxes only to picked environments when access is selected, and none when off", () => {
    const s = buildHubState({ envs, ptero, sandbox: sandbox({ access: "selected" }), publicUrl: "x" });
    expect(s.envs.filter((e) => e.modules.includes("sandbox")).map((e) => e.name)).toEqual(["alice"]);
    const off = buildHubState({ envs, ptero, sandbox: sandbox({ enabled: false }), publicUrl: "x" });
    expect(off.modules.sandbox).toBeUndefined();
    expect(off.envs.some((e) => e.modules.includes("sandbox"))).toBe(false);
    expect(modulesFor(envs.carol, ptero, undefined, sandbox({ access: "selected" }))).toEqual([]);
  });

  it("sends an environment's own Pterodactyl access, without servers that aren't listed any more", () => {
    const s = buildHubState({ envs, ptero, publicUrl: "x" });
    expect(s.envs.find((e) => e.name === "alice")?.scopes).toEqual({ ptero: { base: "read-only", servers: { "9f8e7d6c": "full" } } });
    expect(s.envs.find((e) => e.name === "bob")?.scopes).toBeUndefined();
    // carol has an access record but no Pterodactyl tools: nothing to send.
    expect(s.envs.find((e) => e.name === "carol")).toBeUndefined();
    expect(pteroScope({ base: "inherit", servers: {} }, ptero)).toBeUndefined();
    expect(pteroScope({ base: "inherit", servers: { deadbeef: "full" } }, ptero)).toBeUndefined();
    expect(pteroScope(undefined, ptero)).toBeUndefined();
  });

  it("asks for an image update when sandboxes need the hub-aware server", () => {
    expect(hubApplyScript(["sandbox"])).toContain("/usr/local/share/t3m/features/sandbox-hub");
    expect(hubApplyScript(["ptero"])).not.toContain("sandbox-hub");
  });
});

describe("hub audit log", () => {
  let db: Db;
  let log: { epoch: string; entries: HubAuditEntry[] };
  const owners: Record<string, string> = {};
  const deps = () => ({
    db: () => db,
    configured: () => true,
    ownerOf: (env: string) => owners[env],
    fetch: async (after: number, limit: number) => ({
      epoch: log.epoch,
      head: log.entries.at(-1)?.seq ?? 0,
      entries: log.entries.filter((e) => e.seq > after).slice(0, limit),
    }),
  });
  const entry = (seq: number, over: Partial<HubAuditEntry> = {}): HubAuditEntry => ({
    seq,
    at: 1000 + seq,
    env: "alice",
    module: "ptero",
    action: "ptero_power",
    target: "Lobby",
    detail: { server: "Lobby", signal: "restart" },
    outcome: "ok",
    ...over,
  });

  beforeAll(async () => {
    const D = await import("../server/db");
    db = await D.pgliteDb();
    await D.migrate(db);
    owners.alice = "6f1c1f9e-2a51-4a3b-9d39-6f8a1a7e0c11";
    await db.query("INSERT INTO users (id, username, display_name, role, password_hash, created_at) VALUES ($1, 'alice', 'Alice', 'user', 'x', 0)", [owners.alice]);
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });
  beforeEach(async () => {
    await db.query("DELETE FROM audit_log WHERE action LIKE 'hub.%'");
    await db.query("DELETE FROM hub_audit_cursor");
  });

  it("copies new entries once, with the environment's owner as the actor", async () => {
    log = { epoch: "e1", entries: [entry(1), entry(2, { module: "sandbox", action: "sandbox.create", target: "sb-1", detail: { size: "small" } })] };
    expect(await pullHubAudit(deps())).toBe(2);
    expect(await pullHubAudit(deps())).toBe(0);
    log.entries.push(entry(3, { outcome: "error", error: "read-only", action: "ptero_write_file" }));
    expect(await pullHubAudit(deps())).toBe(1);
    const rows = await agentActivity(db, {});
    expect(rows.map((r) => [r.action, r.env, r.module, r.outcome, r.actor])).toEqual([
      ["ptero_write_file", "alice", "ptero", "error", owners.alice],
      ["sandbox.create", "alice", "sandbox", "ok", owners.alice],
      ["ptero_power", "alice", "ptero", "ok", owners.alice],
    ]);
    expect(rows[0]!.error).toBe("read-only");
    expect(rows[2]!.args).toEqual({ server: "Lobby", signal: "restart" });
    expect((await agentActivity(db, { module: "sandbox" })).map((r) => r.action)).toEqual(["sandbox.create"]);
    expect((await agentActivity(db, { outcome: "error" })).length).toBe(1);
    expect((await agentActivity(db, { env: "bob" })).length).toBe(0);
    expect((await agentActivity(db, { before: rows[1]!.id })).map((r) => r.action)).toEqual(["ptero_power"]);
  });

  it("starts over from the beginning when the hub's log is new", async () => {
    log = { epoch: "e1", entries: [entry(1), entry(2), entry(3)] };
    await pullHubAudit(deps());
    log = { epoch: "e2", entries: [entry(1, { action: "ptero_delete" })] };
    expect(await pullHubAudit(deps())).toBe(1);
    expect((await agentActivity(db, {}))[0]!.action).toBe("ptero_delete");
  });

  it("reads long backlogs page by page", async () => {
    log = { epoch: "e1", entries: Array.from({ length: 1203 }, (_, i) => entry(i + 1, { env: "nobody" })) };
    expect(await pullHubAudit(deps())).toBe(1203);
    const rows = await agentActivity(db, { limit: 500 });
    expect(rows.length).toBe(500);
    expect(rows[0]!.actor).toBeNull();
  });

  it("does nothing while the hub isn't set up", async () => {
    log = { epoch: "e1", entries: [entry(1)] };
    expect(await pullHubAudit({ ...deps(), configured: () => false })).toBe(0);
  });
});
