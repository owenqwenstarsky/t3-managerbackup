import { describe, expect, it } from "vitest";
import { formatResetsIn, splitWindows, viewWindow } from "../server/shared/limits.js";
import {
  buildPairLinks,
  derivePhase,
  parsePairingOutput,
  parsePastedCallback,
  parseTailscaleStatus,
  validateEnvName,
} from "../server/logic.js";
import { DEFAULT_PRICING, GEMINI_PRICING, Pricer, addMetrics, emptyMetrics, mergePricingDefaults } from "../server/pricing.js";

describe("validateEnvName", () => {
  it.each(["alice", "a", "bob-2", "x1"])("accepts %s", (n) => expect(validateEnvName(n)).toBeNull());
  it.each(["", "Alice", "-a", "a-", "1abc", "a_b", "a".repeat(33), "a b"])("rejects %j", (n) =>
    expect(validateEnvName(n)).not.toBeNull(),
  );
});

describe("parseTailscaleStatus", () => {
  it("reads a logged-in node", () => {
    const info = parseTailscaleStatus(
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: "t3-alice.tail1234.ts.net.", TailscaleIPs: ["100.64.0.5"], Online: true },
      }),
    );
    expect(info).toEqual({
      backendState: "Running",
      authUrl: undefined,
      dnsName: "t3-alice.tail1234.ts.net",
      ips: ["100.64.0.5"],
      online: true,
    });
  });
  it("reads the login URL", () => {
    const info = parseTailscaleStatus(JSON.stringify({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/x" }));
    expect(info.authUrl).toBe("https://login.tailscale.com/a/x");
  });
  it("drops values an environment could use against the dashboard", () => {
    const info = parseTailscaleStatus(
      JSON.stringify({
        BackendState: "NeedsLogin",
        AuthURL: "javascript:fetch('/api/users')",
        Self: { DNSName: "evil.example/phish?x=", TailscaleIPs: ["100.64.0.5", { x: 1 }, "<b>"], Online: "yes" },
      }),
    );
    expect(info).toEqual({ backendState: "NeedsLogin", authUrl: undefined, dnsName: undefined, ips: ["100.64.0.5"], online: undefined });
  });
});

describe("derivePhase", () => {
  const running = { backendState: "Running", ips: [], dnsName: "x.ts.net" };
  it("maps docker states", () => {
    expect(derivePhase({ dockerState: "exited" }).phase).toBe("stopped");
    expect(derivePhase({ dockerState: "created" }).phase).toBe("creating");
    expect(derivePhase({ dockerState: "restarting" }).phase).toBe("error");
  });
  it("walks the tailnet join", () => {
    expect(derivePhase({ dockerState: "running", tailscale: null }).phase).toBe("starting");
    expect(derivePhase({ dockerState: "running", tailscale: { backendState: "NeedsLogin", ips: [] } }).phase).toBe("joining");
    expect(
      derivePhase({ dockerState: "running", tailscale: { backendState: "NeedsLogin", authUrl: "u", ips: [] } }).phase,
    ).toBe("needs-login");
    expect(derivePhase({ dockerState: "running", tailscale: running, health: "starting" }).phase).toBe("starting");
    expect(derivePhase({ dockerState: "running", tailscale: running, health: "healthy" }).phase).toBe("ready");
    expect(derivePhase({ dockerState: "running", tailscale: running, health: "healthy", serveFailed: true }).phase).toBe(
      "serve-failed",
    );
  });
});

describe("pair links", () => {
  it("matches T3 Code's formats", () => {
    const l = buildPairLinks("https://t3-alice.tail1234.ts.net", "KKT7E49RBUKU", "Alice phone");
    expect(l.pairUrl).toBe("https://t3-alice.tail1234.ts.net/pair#token=KKT7E49RBUKU");
    expect(l.hostedUrl).toBe(
      "https://app.t3.codes/pair?host=https%3A%2F%2Ft3-alice.tail1234.ts.net&label=Alice+phone#token=KKT7E49RBUKU",
    );
    expect(l.appLink).toBe(
      "t3code://pair?pairingUrl=https%3A%2F%2Ft3-alice.tail1234.ts.net%2Fpair%23token%3DKKT7E49RBUKU",
    );
  });
  it("parses CLI output with surrounding noise", () => {
    const out = 'warn: something\n{\n  "id": "1",\n  "credential": "ABC",\n  "expiresAt": "2026-11-07T04:33:49.196Z"\n}\n';
    expect(parsePairingOutput(out)).toEqual({ id: "1", credential: "ABC", expiresAt: "2026-11-07T04:33:49.196Z" });
    expect(() => parsePairingOutput("error")).toThrow();
  });
});

describe("parsePastedCallback", () => {
  it("accepts the full redirect URL", () => {
    const r = parsePastedCallback("http://localhost:54545/callback?code=abc123&state=st1", "st1");
    expect(r).toMatchObject({ kind: "redirect", code: "abc123", state: "st1" });
  });
  it("accepts an address without scheme and quotes", () => {
    const r = parsePastedCallback(' "localhost:1455/auth/callback?code=zz9988&state=s" ', "s");
    expect(r.kind).toBe("redirect");
  });
  it("accepts code#state", () => {
    expect(parsePastedCallback("abcdef123456#st1", "st1")).toEqual({ kind: "code", code: "abcdef123456", state: "st1" });
  });
  it("accepts a bare code", () => {
    expect(parsePastedCallback("abcdef123456", "st1")).toEqual({ kind: "code", code: "abcdef123456", state: "st1" });
  });
  it("rejects mismatched state, errors and junk", () => {
    expect(parsePastedCallback("http://localhost:54545/callback?code=a&state=other", "st1").kind).toBe("invalid");
    expect(parsePastedCallback("http://localhost:54545/callback?error=access_denied", "st1").kind).toBe("invalid");
    expect(parsePastedCallback("abcdef#nope", "st1").kind).toBe("invalid");
    expect(parsePastedCallback("hello world", "st1").kind).toBe("invalid");
    expect(parsePastedCallback("", "st1").kind).toBe("invalid");
  });
});

describe("pricing", () => {
  const pricer = new Pricer(DEFAULT_PRICING);
  it("matches the most specific rule first", () => {
    expect(pricer.ruleFor("claude-opus-5-5")?.input).toBe(4);
    expect(pricer.ruleFor("claude-opus-5")?.input).toBe(5);
    expect(pricer.ruleFor("claude-opus-4-1-20250805")?.input).toBe(15);
    expect(pricer.ruleFor("claude-opus-4-8")?.input).toBe(5);
    expect(pricer.ruleFor("claude-fable-5-1")?.cacheRead).toBe(0.25);
    expect(pricer.ruleFor("anthropic/claude-sonnet-5-5")?.input).toBe(2);
    expect(pricer.ruleFor("claude-sonnet-5-5")?.cacheRead).toBe(0.1);
    expect(pricer.ruleFor("claude-sonnet-5")?.cacheRead).toBe(0.2);
    expect(pricer.ruleFor("claude-fable-5-2")?.input).toBe(8);
    expect(pricer.ruleFor("claude-mythos-5-2")?.cacheRead).toBe(0.2);
    expect(pricer.ruleFor("claude-fable-5")?.cacheRead).toBe(1);
    expect(pricer.ruleFor("gpt-6-astra")?.input).toBe(10);
    expect(pricer.ruleFor("gpt-6.2-astra")?.input).toBe(8);
    expect(pricer.ruleFor("gpt-6.2-sol")?.cacheRead).toBe(0.1);
    expect(pricer.ruleFor("openai/gpt-6.1-sol")?.cacheRead).toBe(0.1);
    expect(pricer.ruleFor("gpt-6-sol")?.cacheRead).toBe(0.2);
    expect(pricer.ruleFor("gpt-5.6-terra")?.output).toBe(12);
    expect(pricer.ruleFor("gpt-5.4-mini")?.input).toBe(0.75);
    expect(pricer.ruleFor("gpt-5.4")?.input).toBe(2.5);
    expect(pricer.ruleFor("gpt-5-mini-2025-08-07")?.input).toBe(0.25);
    expect(pricer.ruleFor("gpt-5")?.input).toBe(1.25);
    expect(pricer.ruleFor("gpt-oss-120b-medium")).toBeNull();
    expect(pricer.ruleFor("codex-auto-review")).toBeNull();
  });
  it("prices the Gemini models Antigravity accounts serve", () => {
    expect(pricer.ruleFor("gemini-4-argon-high")?.output).toBe(10);
    expect(pricer.ruleFor("gemini-3.8-flash-high")?.input).toBe(0.75);
    expect(pricer.ruleFor("gemini-3-flash")?.cacheRead).toBe(0.05);
    expect(pricer.ruleFor("gemini-3.1-flash-lite")?.input).toBe(0.25);
    expect(pricer.ruleFor("gemini-3.5-flash-lite")?.output).toBe(2.5);
    expect(pricer.ruleFor("gemini-2.5-flash-lite")?.input).toBe(0.1);
    expect(pricer.ruleFor("gemini-2.5-flash")?.input).toBe(0.3);
    expect(pricer.ruleFor("models/gemini-2.5-pro")?.input).toBe(1.25);
    // Antigravity's own Claude names fall under the Anthropic rules.
    expect(pricer.ruleFor("claude-opus-5-5-high")?.input).toBe(4);
    expect(pricer.ruleFor("claude-sonnet-4-6")?.input).toBe(3);
  });
  it("merges new default rules into a saved table once, keeping an admin's own", () => {
    const own = [
      { match: "claude-*", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      { match: "gemini-2.5-*", input: 9, output: 9, cacheRead: 0, cacheWrite: 0 },
    ];
    const first = mergePricingDefaults(own, undefined);
    expect(first.applied).toEqual(["gemini-2026-11"]);
    expect(first.pricing.slice(0, 2)).toEqual(own);
    // gemini-2.5-pro/-flash/-flash-lite are already priced by the admin's rule.
    expect(first.pricing.map((r) => r.match)).not.toContain("gemini-2.5-flash*");
    expect(first.pricing).toHaveLength(2 + GEMINI_PRICING.length - 3);
    expect(new Pricer(first.pricing).ruleFor("gemini-2.5-flash")?.input).toBe(9);
    expect(new Pricer(first.pricing).ruleFor("gemini-3-flash")?.input).toBe(0.5);
    // Applied once: removing a merged rule later sticks.
    const edited = first.pricing.filter((r) => r.match !== "gemini-3-flash*");
    expect(mergePricingDefaults(edited, first.applied).pricing).toEqual(edited);
    // A catch-all already prices everything.
    const all = [{ match: "*", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }];
    expect(mergePricingDefaults(all, []).pricing).toEqual(all);
    // No saved table: the defaults include every batch.
    expect(mergePricingDefaults(undefined, undefined)).toEqual({ pricing: DEFAULT_PRICING, applied: ["gemini-2026-11"] });
  });
  it("computes cost from normalized tokens", () => {
    // 1M uncached input + 1M output + 10M cache reads + 0.1M cache writes on Opus 5.5
    const c = pricer.cost("claude-opus-5-5", { input: 1e6, output: 1e6, cache_read: 1e7, cache_creation: 1e5 });
    expect(c).toBeCloseTo(4 + 20 + 2 + 0.5, 6);
  });
  it("tracks unpriced tokens separately and weights latency", () => {
    const acc = emptyMetrics();
    const m = { ...emptyMetrics(), requests: 1, total: 100, input: 100, avg_latency_ms: 1000 };
    addMetrics(acc, m, 0.5);
    addMetrics(acc, { ...m, requests: 3, avg_latency_ms: 2000 }, null);
    expect(acc.cost).toBe(0.5);
    expect(acc.unpriced_tokens).toBe(100);
    expect(acc.requests).toBe(4);
    expect(acc.avg_latency_ms).toBe(1750);
  });
});

describe("subscription limits", () => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  it("formats time until reset", () => {
    expect(formatResetsIn(30_000)).toBe("1m");
    expect(formatResetsIn(45 * 60_000)).toBe("45m");
    expect(formatResetsIn((2 * 60 + 14) * 60_000)).toBe("2h 14m");
    expect(formatResetsIn(3 * 3600_000)).toBe("3h");
    expect(formatResetsIn((3 * 24 + 4) * 3600_000)).toBe("3d 4h");
  });
  it("computes remaining and tone", () => {
    const v = viewWindow({ id: "5h", label: "5-hour", used_percent: 85, resets_at: "2026-11-07T13:30:00Z" }, now);
    expect(v.remaining).toBe(15);
    expect(v.tone).toBe("warning");
    expect(v.resetsIn).toBe("1h 30m");
    expect(viewWindow({ id: "7d", label: "Weekly", used_percent: 100 }, now).tone).toBe("critical");
    expect(viewWindow({ id: "7d", label: "Weekly", used_percent: 10 }, now).tone).toBe("good");
  });
  it("treats a passed reset as a fresh window", () => {
    const v = viewWindow({ id: "5h", label: "5-hour", used_percent: 97, resets_at: "2026-11-07T11:59:00Z" }, now);
    expect(v.hasReset).toBe(true);
    expect(v.remaining).toBe(100);
    expect(v.resetsIn).toBeUndefined();
  });
  it("puts 5-hour and weekly first", () => {
    const { main, other } = splitWindows(
      {
        auth_id: "a", provider: "claude", source: "live", limit_reached: false,
        windows: [
          { id: "7d_opus", label: "Weekly · Opus", used_percent: 1 },
          { id: "7d", label: "Weekly", used_percent: 2 },
          { id: "5h", label: "5-hour", used_percent: 3 },
        ],
      },
      now,
    );
    expect(main.map((v) => v.id)).toEqual(["5h", "7d"]);
    expect(other.map((v) => v.id)).toEqual(["7d_opus"]);
    expect(splitWindows(undefined, now)).toEqual({ main: [], other: [] });
  });
});
