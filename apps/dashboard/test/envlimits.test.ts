import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_SUMMARY_URL,
  CLAUDE_USAGE_URL,
  CODEX_CONSUME_URL,
  CODEX_CREDITS_URL,
  CODEX_USAGE_URL,
  createEnvLimitsApi,
  type EnvLimitsDeps,
} from "../server/envlimits";
import { ProxyError } from "../server/proxy";
import type { Account, AccountLimits } from "../server/shared/types";

const KEY = "t3m-dev-abc";
const NOW = Date.parse("2026-11-16T12:00:00Z");

const claude: AccountLimits = {
  auth_id: "claude-a.json",
  auth_index: "idx-claude",
  provider: "claude",
  source: "live",
  limit_reached: false,
  windows: [
    { id: "5h", label: "5-hour", used_percent: 42, resets_at: "2026-11-16T14:00:00Z" },
    { id: "7d", label: "Weekly", used_percent: 10, resets_at: "2026-11-20T00:00:00Z" },
    { id: "7d_opus", label: "Weekly · Opus", used_percent: 55, resets_at: "2026-11-20T00:00:00Z" },
  ],
  extra_usage: { enabled: true, used_credits: 5, monthly_limit: 50 },
};
const codex: AccountLimits = {
  auth_id: "codex-b.json",
  provider: "codex",
  plan: "pro",
  source: "headers",
  limit_reached: false,
  windows: [
    { id: "7d", label: "Weekly", used_percent: 30, resets_at: "2026-11-21T00:00:00Z", window_seconds: 604800 },
    { id: "5h", label: "5-hour", used_percent: 80, resets_at: "2026-11-16T13:00:00Z", window_seconds: 18000 },
    { id: "gpt_5h", label: "Scoped", used_percent: 5 },
  ],
  reset_credits: { available: 2, credits: [{ id: "cr-1", expires_at: "2026-12-01T00:00:00Z" }] },
};
const gemini: AccountLimits = { auth_id: "g.json", provider: "gemini", source: "none", limit_reached: false, windows: [] };
const antigravity: AccountLimits = {
  auth_id: "antigravity-c.json",
  auth_index: "idx-ag",
  provider: "antigravity",
  source: "live",
  limit_reached: false,
  windows: [
    { id: "5h", label: "Gemini · 5-hour", used_percent: 25, resets_at: "2026-11-16T14:00:00Z", window_seconds: 18000 },
    { id: "7d", label: "Gemini · Weekly", used_percent: 0, window_seconds: 604800 },
    { id: "argon_5h", label: "Argon · 5-hour", used_percent: 100, resets_at: "2026-11-16T13:00:00Z", window_seconds: 18000 },
    { id: "3p_7d", label: "Claude & GPT (shared) · Weekly", used_percent: 60, window_seconds: 604800 },
    { id: "images_daily", label: "Images · Daily images", used_percent: 50 },
  ],
};
const empty: AccountLimits = { auth_id: "c-new.json", provider: "claude", source: "none", limit_reached: false, windows: [], error: "token expired" };

const account = (id: string, over: Partial<Account> = {}): Account => ({
  id, name: id, provider: "claude", status: "active", disabled: false, unavailable: false, requiresSignIn: false, quotaBlocked: false, success: 0, failed: 0, recent: [], ...over,
});

function setup(over: Partial<EnvLimitsDeps> = {}) {
  const calls = { limits: 0, accounts: 0, consume: [] as string[], reset: [] as string[] };
  let clock = NOW;
  const deps: EnvLimitsDeps = {
    envKeys: () => [{ env: "dev", key: KEY }, { env: "other", key: "t3m-other-zzz" }],
    limits: async () => (calls.limits++, { accounts: [claude, codex, gemini, empty], ttl_seconds: 300 }),
    accounts: async () => (
      calls.accounts++,
      [account("claude-a.json", { email: "a@example.com", authIndex: "idx-claude" }), account("codex-b.json", { email: "b@example.com", provider: "codex", authIndex: "idx-codex", disabled: true })]
    ),
    consumeResetCredit: async (id) => (calls.consume.push(id), codex),
    resetCooldown: async (i) => void calls.reset.push(i),
    now: () => clock,
    ...over,
  };
  const app = createEnvLimitsApi(deps);
  const req = (path: string, init: RequestInit & { key?: string | null } = {}) => {
    const { key = KEY, ...rest } = init;
    const headers: Record<string, string> = { "Content-Type": "application/json", ...(rest.headers as Record<string, string>) };
    if (key) headers.Authorization = `Bearer ${key}`;
    return app.request(`/v0/management/${path}`, { ...rest, headers });
  };
  const apiCall = async (auth_index: string, url: string, method = "GET", data?: unknown) => {
    const res = await req("api-call", { method: "POST", body: JSON.stringify({ auth_index, method, url, header: { Authorization: "Bearer $TOKEN$" }, ...(data ? { data: JSON.stringify(data) } : {}) }) });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { status_code: number; body: string };
    return { status: out.status_code, body: JSON.parse(out.body) };
  };
  return { calls, req, apiCall, tick: (ms: number) => (clock += ms) };
}

describe("Antigravity pool accounts", () => {
  const withAntigravity = () => setup({ limits: async () => ({ accounts: [claude, antigravity, gemini], ttl_seconds: 300 }) });

  it("lists them with the project id T3 Code's reader requires; other Google providers stay out", async () => {
    const { files } = (await (await withAntigravity().req("auth-files")).json()) as { files: { id: string; provider: string; project_id?: string }[] };
    expect(files.map((f) => f.provider)).toEqual(["claude", "antigravity"]);
    expect(files[1]).toEqual({ id: "antigravity-c.json", auth_index: "idx-ag", provider: "antigravity", disabled: false, project_id: "t3m-pool" });
    expect(files[0].project_id).toBeUndefined();
  });

  it("answers the quota summary with one bucket per window", async () => {
    const t = withAntigravity();
    expect(await t.apiCall("idx-ag", ANTIGRAVITY_SUMMARY_URL, "POST", { project: "t3m-pool" })).toEqual({
      status: 200,
      body: {
        groups: [
          { displayName: "Gemini", buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.75, resetTime: "2026-11-16T14:00:00Z" }] },
          { displayName: "Gemini", buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 1 }] },
          { displayName: "Argon", buckets: [{ bucketId: "gemini-argon-5h", window: "5h", remainingFraction: 0, resetTime: "2026-11-16T13:00:00Z" }] },
          { displayName: "Claude & GPT (shared)", buckets: [{ bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.4 }] },
          { displayName: "Images", buckets: [{ bucketId: "images_daily", displayName: "Daily images", remainingFraction: 0.5 }] },
        ],
      },
    });
  });

  it("refuses GET, other accounts and the user-info lookup", async () => {
    const t = withAntigravity();
    expect((await t.apiCall("idx-ag", ANTIGRAVITY_SUMMARY_URL)).status).toBe(405);
    expect((await t.apiCall("idx-claude", ANTIGRAVITY_SUMMARY_URL, "POST", {})).status).toBe(400);
    expect((await t.apiCall("idx-ag", CLAUDE_USAGE_URL)).status).toBe(400);
    expect((await t.apiCall("idx-ag", "https://www.googleapis.com/oauth2/v2/userinfo")).status).toBe(404);
  });

  it("reports an account with no readings as a failed probe", async () => {
    const t = setup({ limits: async () => ({ accounts: [{ ...antigravity, windows: [], error: "refresh failed" }], ttl_seconds: 300 }) });
    expect(await t.apiCall("idx-ag", ANTIGRAVITY_SUMMARY_URL, "POST", {})).toEqual({ status: 502, body: { error: "refresh failed" } });
  });
});

describe("env limits API auth", () => {
  it("only accepts an environment's proxy key", async () => {
    const t = setup();
    expect((await t.req("auth-files", { key: null })).status).toBe(401);
    expect((await t.req("auth-files", { key: "t3m-dev-abd" })).status).toBe(401);
    expect((await t.req("auth-files", { key: null, headers: { Cookie: "t3m_session=whatever" } })).status).toBe(401);
    expect((await t.req("auth-files", { key: "t3m-other-zzz" })).status).toBe(200);
    expect(t.calls.limits).toBe(1);
  });

  it("ignores environments without a key", async () => {
    const t = setup({ envKeys: () => [{ env: "old", key: "" }] });
    expect((await t.req("auth-files", { key: "x" })).status).toBe(401);
  });
});

describe("auth-files", () => {
  it("lists the pool's claude and codex accounts with emails and plans", async () => {
    const t = setup();
    const res = await t.req("auth-files");
    expect(await res.json()).toEqual({
      files: [
        { id: "claude-a.json", auth_index: "idx-claude", provider: "claude", email: "a@example.com", disabled: false },
        { id: "codex-b.json", auth_index: "codex-b.json", provider: "codex", email: "b@example.com", disabled: true, id_token: { chatgpt_plan_type: "pro" } },
        { id: "c-new.json", auth_index: "c-new.json", provider: "claude", disabled: false },
      ],
    });
  });

  it("still lists accounts when the credential list fails", async () => {
    const t = setup({ accounts: async () => Promise.reject(new Error("down")) });
    const { files } = (await (await t.req("auth-files")).json()) as { files: { email?: string }[] };
    expect(files).toHaveLength(3);
    expect(files.every((f) => f.email === undefined)).toBe(true);
  });
});

describe("api-call", () => {
  it("answers Claude's usage endpoint from the pool's limits", async () => {
    const t = setup();
    expect(await t.apiCall("idx-claude", CLAUDE_USAGE_URL)).toEqual({
      status: 200,
      body: {
        five_hour: { utilization: 42, resets_at: "2026-11-16T14:00:00Z" },
        seven_day: { utilization: 10, resets_at: "2026-11-20T00:00:00Z" },
        limits: [{ kind: "weekly_scoped", percent: 55, resets_at: "2026-11-20T00:00:00Z", scope: { model: { display_name: "Opus" } } }],
        extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 5, utilization: null },
      },
    });
  });

  it("answers Codex's usage endpoint with positional windows in epoch seconds", async () => {
    const t = setup();
    expect(await t.apiCall("codex-b.json", CODEX_USAGE_URL)).toEqual({
      status: 200,
      body: {
        plan_type: "pro",
        rate_limit: {
          primary_window: { used_percent: 80, reset_at: Date.parse("2026-11-16T13:00:00Z") / 1000, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 30, reset_at: Date.parse("2026-11-21T00:00:00Z") / 1000, limit_window_seconds: 604800 },
        },
      },
    });
  });

  it("lists banked resets, padding a count-only report", async () => {
    const t = setup();
    const { body } = await t.apiCall("codex-b.json", CODEX_CREDITS_URL);
    expect(body.credits).toEqual([
      { id: "cr-1", status: "available", reset_type: "codex_rate_limits", expires_at: "2026-12-01T00:00:00Z" },
      { id: "t3m-pool-2", status: "available", reset_type: "codex_rate_limits", expires_at: new Date(NOW + 30 * 86400_000).toISOString() },
    ]);
  });

  it("never forwards other URLs and rejects mismatched or unknown accounts", async () => {
    const t = setup();
    expect((await t.apiCall("idx-claude", "https://api.anthropic.com/v1/messages", "POST", { x: 1 })).status).toBe(404);
    expect((await t.apiCall("idx-claude", "https://evil.example/api/oauth/usage")).status).toBe(404);
    expect((await t.apiCall("idx-claude", CODEX_USAGE_URL)).status).toBe(400);
    expect((await t.apiCall("nope", CLAUDE_USAGE_URL)).status).toBe(404);
    expect((await t.apiCall("idx-claude", CLAUDE_USAGE_URL, "POST", {})).status).toBe(405);
    expect(t.calls.consume).toEqual([]);
  });

  it("reports an account with no readings as a failed probe", async () => {
    const t = setup();
    expect(await t.apiCall("c-new.json", CLAUDE_USAGE_URL)).toEqual({ status: 502, body: { error: "token expired" } });
  });

  it("redeems a banked reset through the proxy and maps its outcome", async () => {
    const t = setup();
    expect(await t.apiCall("codex-b.json", CODEX_CONSUME_URL, "POST", { credit_id: "cr-1", redeem_request_id: "u" })).toEqual({ status: 200, body: { code: "reset" } });
    expect(t.calls.consume).toEqual(["codex-b.json"]);

    const none = setup({ consumeResetCredit: async () => Promise.reject(new ProxyError("no banked resets available", 409)) });
    expect((await none.apiCall("codex-b.json", CODEX_CONSUME_URL, "POST", {})).body).toEqual({ code: "no_credit" });
    const broken = setup({ consumeResetCredit: async () => Promise.reject(new ProxyError("chatgpt.com answered 500", 502)) });
    expect((await broken.apiCall("codex-b.json", CODEX_CONSUME_URL, "POST", {})).status).toBe(502);
    expect((await t.apiCall("codex-b.json", CODEX_CONSUME_URL, "GET")).status).toBe(405);
  });
});

describe("reset-quota", () => {
  it("clears the account's cooldown by the proxy's index", async () => {
    const t = setup();
    const res = await t.req("reset-quota", { method: "POST", body: JSON.stringify({ auth_index: "codex-b.json" }) });
    expect(res.status).toBe(200);
    expect(t.calls.reset).toEqual(["idx-codex"]);
    expect((await t.req("reset-quota", { method: "POST", body: JSON.stringify({ auth_index: "c-new.json" }) })).status).toBe(409);
    expect((await t.req("reset-quota", { method: "POST", body: JSON.stringify({ auth_index: "nope" }) })).status).toBe(404);
  });
});

describe("snapshot cache", () => {
  it("shares one proxy read across a refresh's calls and refetches after it expires or a redeem", async () => {
    const t = setup();
    await Promise.all([t.req("auth-files"), t.apiCall("idx-claude", CLAUDE_USAGE_URL), t.apiCall("codex-b.json", CODEX_USAGE_URL)]);
    expect(t.calls.limits).toBe(1);
    t.tick(14_000);
    await t.req("auth-files");
    expect(t.calls.limits).toBe(1);
    t.tick(2_000);
    await t.req("auth-files");
    expect(t.calls.limits).toBe(2);
    await t.apiCall("codex-b.json", CODEX_CONSUME_URL, "POST", {});
    await t.req("auth-files");
    expect(t.calls.limits).toBe(3);
  });
});

describe("configure-agents.sh registers the pool with T3 Code", () => {
  const SCRIPT = path.resolve(__dirname, "../../../images/t3-env/lib/configure-agents.sh");
  const run = (home: string, extra: Record<string, string>) =>
    execFileSync("bash", [SCRIPT], { env: { ...process.env, HOME: home, PROXY_URL: "http://proxy:8317", PROXY_KEY: "t3m-dev-abc", ...extra }, encoding: "utf8" });

  it("merges the source into settings.json, keeping other settings, and rewrites it on every start", () => {
    const home = mkdtempSync(path.join(tmpdir(), "t3m-limits-"));
    const t3home = path.join(home, ".t3");
    const settings = path.join(t3home, "userdata/settings.json");
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ defaultRuntimeMode: "auto", usageLimitSources: { mine: { kind: "cliproxy", url: "https://hub/" } } }));
    run(home, { T3M_DASHBOARD_URL: "http://dashboard:8080/", T3CODE_HOME: t3home });
    // T3 Code moved the key to its secret store and the user turned the source off.
    const moved = JSON.parse(readFileSync(settings, "utf8"));
    moved.usageLimitSources.t3manager = { ...moved.usageLimitSources.t3manager, managementKey: "", enabled: false };
    writeFileSync(settings, JSON.stringify(moved));
    run(home, { T3M_DASHBOARD_URL: "http://dashboard:8080", T3CODE_HOME: t3home });
    const out = JSON.parse(readFileSync(settings, "utf8"));
    expect(out.defaultRuntimeMode).toBe("auto");
    expect(out.usageLimitSources).toEqual({
      mine: { kind: "cliproxy", url: "https://hub/" },
      t3manager: { kind: "cliproxy", label: "T3 Manager pool", url: "http://dashboard:8080/api/env/cliproxy/", managementKey: "t3m-dev-abc", enabled: true },
    });
    expect(statSync(settings).mode & 0o777).toBe(0o600);
  });

  it("keeps a settings.json that isn't valid JSON and warns", () => {
    const home = mkdtempSync(path.join(tmpdir(), "t3m-limits-"));
    const t3home = path.join(home, ".t3");
    const settings = path.join(t3home, "userdata/settings.json");
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(settings, '{}\n "favorites": []\n}\n');
    const r = spawnSync("bash", [SCRIPT], {
      env: { ...process.env, HOME: home, PROXY_URL: "http://proxy:8317", PROXY_KEY: "t3m-dev-abc", T3M_DASHBOARD_URL: "http://dashboard:8080", T3CODE_HOME: t3home },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("is not valid JSON");
    expect(readFileSync(settings, "utf8")).toBe('{}\n "favorites": []\n}\n');
  });

  it("leaves T3 Code alone without a dashboard URL", () => {
    const home = mkdtempSync(path.join(tmpdir(), "t3m-limits-"));
    run(home, { T3CODE_HOME: path.join(home, ".t3") });
    expect(() => statSync(path.join(home, ".t3/userdata/settings.json"))).toThrow();
  });
});
