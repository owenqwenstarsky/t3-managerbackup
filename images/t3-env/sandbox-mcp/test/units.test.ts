import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, NOT_CONFIGURED, parseConfig, readHubAccess } from "../src/config.js";
import { ProviderError, ToolError, describeError, isDead, isLive, isUsable, withRetry } from "../src/provider.js";
import { formatAge, shq, truncateMiddle } from "../src/output.js";
import { installShutdown } from "../src/shutdown.js";

const HUB = { url: "http://hub:8318", token: "t3mh_x" };

describe("config", () => {
  it("clamps the hub's limits and fills defaults", () => {
    const c = parseConfig({ envName: "alice", maxSandboxes: 99, autoStopMinutes: 1 }, HUB);
    expect(c).toMatchObject({ hub: HUB, envName: "alice", maxSandboxes: 20, autoStopMinutes: 5, maxCommandTimeoutSec: 1800, defaultSize: "default", maxSize: "large" });
    expect(c).toMatchObject({ home: "/home/user", transferRoots: ["/home/user", "/tmp"], staging: "/tmp" });
    expect(c.defaultSnapshot).toBeUndefined();
    expect(() => parseConfig(null, HUB)).toThrow(ConfigError);
  });
  it("keeps the default size within the largest size and ignores unknown sizes", () => {
    expect(parseConfig({ defaultSize: "large", maxSize: "small" }, HUB)).toMatchObject({ defaultSize: "small", maxSize: "small" });
    expect(parseConfig({ defaultSize: "huge", maxSize: "giant" }, HUB)).toMatchObject({ defaultSize: "default", maxSize: "large" });
  });
  it("never names the provider in agent-facing text", () => {
    expect(NOT_CONFIGURED).not.toMatch(/boat|daytona/i);
  });
  it("is on only when hub.json lists the sandbox module", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3m-cfg-"));
    const f = (name: string, body: string) => {
      const p = path.join(dir, name);
      writeFileSync(p, body);
      return p;
    };
    expect(() => readHubAccess("/nonexistent/hub.json")).toThrow(/Settings → Cloud sandboxes/);
    expect(() => readHubAccess(f("bad.json", "{"))).toThrow(/isn't valid JSON/);
    expect(() => readHubAccess(f("off.json", JSON.stringify({ url: "http://hub:8318", token: "x", modules: ["ptero"] })))).toThrow(ConfigError);
    expect(() => readHubAccess(f("none.json", JSON.stringify({ modules: [] })))).toThrow(ConfigError);
    expect(readHubAccess(f("on.json", JSON.stringify({ url: "http://hub:8318/", token: "x", modules: ["sandbox"] })))).toEqual({ url: "http://hub:8318", token: "x" });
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
  it("passes the hub's agent-facing messages through and never names the provider", () => {
    expect(describeError(new ToolError("as is"))).toBe("as is");
    expect(describeError(new ProviderError(0, "hub", "ECONNREFUSED"))).toBe("Couldn't reach the T3 Manager MCP hub: ECONNREFUSED");
    expect(describeError(new ProviderError(0, undefined, "getaddrinfo ENOTFOUND files.boat.dev"))).toBe(
      "Couldn't reach the sandbox provider: getaddrinfo ENOTFOUND the sandbox provider",
    );
    expect(describeError(new ProviderError(500, undefined, "Boat internal error"))).not.toMatch(/boat/i);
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
