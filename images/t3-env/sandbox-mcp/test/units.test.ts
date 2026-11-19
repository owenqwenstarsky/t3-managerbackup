import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, NOT_CONFIGURED, loadConfig, parseConfig } from "../src/config.js";
import { ProviderError, ToolError, describeError, isDead, isLive, isUsable, withRetry } from "../src/provider.js";
import { formatAge, shq, truncateMiddle } from "../src/output.js";
import { installShutdown } from "../src/shutdown.js";

describe("config", () => {
  it("needs enabled and a key", () => {
    expect(() => parseConfig({ enabled: false, apiKey: "k" })).toThrow(ConfigError);
    expect(() => parseConfig({ enabled: true, apiKey: " " })).toThrow(/Settings → Cloud sandboxes/);
  });
  it("clamps limits and fills defaults", () => {
    const c = parseConfig({ enabled: true, apiKey: "k", envName: "alice", maxSandboxes: 99, autoStopMinutes: 1 });
    expect(c).toMatchObject({ envName: "alice", maxSandboxes: 20, autoStopMinutes: 5, maxCommandTimeoutSec: 1800, defaultSize: "default", maxSize: "large" });
    expect(c.providerEnvironment).toBeUndefined();
    expect(c.defaultSnapshot).toBeUndefined();
  });
  it("keeps the default size within the largest size and ignores unknown sizes", () => {
    expect(parseConfig({ enabled: true, apiKey: "k", defaultSize: "large", maxSize: "small" })).toMatchObject({ defaultSize: "small", maxSize: "small" });
    expect(parseConfig({ enabled: true, apiKey: "k", defaultSize: "huge", maxSize: "giant" })).toMatchObject({ defaultSize: "default", maxSize: "large" });
    expect(parseConfig({ enabled: true, apiKey: "k", providerEnvironment: " ci " }).providerEnvironment).toBe("ci");
  });
  it("never names the provider in agent-facing text", () => {
    expect(NOT_CONFIGURED).not.toMatch(/boat|daytona/i);
  });
  it("explains a missing or broken file", () => {
    expect(() => loadConfig("/nonexistent/config.json")).toThrow(/Settings → Cloud sandboxes/);
    const f = path.join(mkdtempSync(path.join(tmpdir(), "t3m-cfg-")), "c.json");
    writeFileSync(f, "{");
    expect(() => loadConfig(f)).toThrow(/isn't valid JSON/);
  });
});

describe("output", () => {
  it("keeps short text and cuts the middle of long text", () => {
    expect(truncateMiddle("abc", 10)).toBe("abc");
    const t = truncateMiddle("a".repeat(50) + "b".repeat(50), 20, 5);
    expect(t).toBe(`aaaaa\n… [80 bytes omitted] …\n${"b".repeat(15)}`);
  });
  it("quotes for sh", () => {
    expect(shq("it's")).toBe(`'it'\\''s'`);
  });
  it("formats ages", () => {
    expect(formatAge(30_000)).toBe("30s");
    expect(formatAge(45 * 60_000)).toBe("45m");
    expect(formatAge(125 * 60_000)).toBe("2h05m");
  });
});

describe("errors and retries", () => {
  it("maps provider errors to actionable text without naming the provider", () => {
    const cases: [ProviderError, RegExp][] = [
      [new ProviderError(401, "unauthorized", "bad key"), /rejected the API key.*Settings → Cloud sandboxes/],
      [new ProviderError(402, "wallet_empty", "no money"), /run out of included time or credit: no money \(wallet_empty\)/],
      [new ProviderError(403, "machine_class_plan_required", "needs plan"), /refused the request: needs plan \(machine_class_plan_required\)/],
      [new ProviderError(404, "not_found", "sandbox x"), /deleted once it stops/],
      [new ProviderError(429, "rate_limited", "slow"), /rate or start limit/],
      [new ProviderError(0, undefined, "ECONNRESET"), /Couldn't reach the sandbox provider: ECONNRESET/],
      [new ProviderError(500, undefined, "boom"), /Sandbox provider error \(500\): boom/],
    ];
    for (const [e, re] of cases) {
      expect(describeError(e)).toMatch(re);
      expect(describeError(e)).not.toMatch(/boat|daytona/i);
    }
    expect(describeError(new ToolError("as is"))).toBe("as is");
  });
  it("never passes the provider's name or hosts through from its own error text", () => {
    const leaky = [
      new ProviderError(0, undefined, "getaddrinfo ENOTFOUND api.boat.dev"),
      new ProviderError(402, "wallet_empty", "Top up at https://boat.dev/billing"),
      new ProviderError(500, undefined, "Boat internal error"),
      new Error("request to https://boat.dev/api/v1/sandboxes failed"),
    ];
    for (const e of leaky) expect(describeError(e)).not.toMatch(/boat|daytona/i);
    expect(describeError(new ProviderError(0, undefined, "getaddrinfo ENOTFOUND api.boat.dev"))).toBe(
      "Couldn't reach the sandbox provider: getaddrinfo ENOTFOUND the sandbox provider",
    );
    // Ordinary words that merely contain the letters stay.
    expect(describeError(new Error("a boatload of output"))).toBe("a boatload of output");
  });
  it("retries rate limits, 5xx and network errors but not other 4xx", async () => {
    for (const status of [429, 502, 503, 0]) {
      const f = vi.fn().mockRejectedValueOnce(new ProviderError(status, undefined, "x")).mockResolvedValue("ok");
      expect(await withRetry(f, 3, 1)).toBe("ok");
    }
    const four = vi.fn().mockRejectedValue(new ProviderError(404, undefined, "gone"));
    await expect(withRetry(four, 3, 1)).rejects.toThrow("gone");
    expect(four).toHaveBeenCalledTimes(1);
    const always = vi.fn().mockRejectedValue(new ProviderError(503, undefined, "busy"));
    await expect(withRetry(always, 3, 1)).rejects.toThrow("busy");
    expect(always).toHaveBeenCalledTimes(3);
  });
  it("classifies sandbox states", () => {
    const s = (state: string) => ({ id: "x", name: "x", state, labels: {}, cpu: 0, memory: 0, disk: 0 });
    expect(["provisioning", "ready", "idle", "running"].every((st) => isLive(s(st)))).toBe(true);
    expect(["ready", "idle", "running"].every((st) => isUsable(s(st)))).toBe(true);
    expect(isUsable(s("provisioning"))).toBe(false);
    expect(["archived", "error", "cancelled"].every((st) => isDead(s(st)))).toBe(true);
    expect(isDead(s("archiving"))).toBe(false);
    expect(isLive(s("archiving"))).toBe(false);
  });
});

describe("shutdown", () => {
  it("cleans up once when stdin closes or a signal arrives, then exits", async () => {
    const stdin = new EventEmitter();
    const proc = new EventEmitter() as EventEmitter & { exit: (code?: number) => never };
    const exit = vi.fn();
    proc.exit = exit as never;
    const cleanup = vi.fn().mockResolvedValue(["sb-1"]);
    const log = vi.fn();
    const shutdown = installShutdown({ stdin, proc: proc as never, manager: { cleanup }, log });
    stdin.emit("end");
    proc.emit("SIGTERM");
    await shutdown("again");
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(log).toHaveBeenCalledWith("stdin closed: deleted 1 sandbox(es): sb-1");
  });
});
