import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DaytonaAuthenticationError, DaytonaError, DaytonaNotFoundError, DaytonaRateLimitError } from "@daytona/sdk";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../src/config.js";
import { describeError, withRetry } from "../src/daytona.js";
import { formatAge, shq, truncateMiddle } from "../src/output.js";
import { installShutdown } from "../src/shutdown.js";

describe("config", () => {
  it("needs enabled and a key", () => {
    expect(() => parseConfig({ enabled: false, apiKey: "k" })).toThrow(ConfigError);
    expect(() => parseConfig({ enabled: true, apiKey: " " })).toThrow(/Settings → Daytona/);
  });
  it("clamps limits and fills defaults", () => {
    const c = parseConfig({ enabled: true, apiKey: "k", envName: "alice", maxSandboxes: 99, autoStopMinutes: 1 });
    expect(c).toMatchObject({ envName: "alice", maxSandboxes: 20, autoStopMinutes: 5, maxCommandTimeoutSec: 1800 });
  });
  it("explains a missing or broken file", () => {
    expect(() => loadConfig("/nonexistent/config.json")).toThrow(/Settings → Daytona/);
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
  it("maps SDK errors to actionable text", () => {
    expect(describeError(new DaytonaAuthenticationError("no"))).toMatch(/rejected the API key/);
    expect(describeError(new DaytonaNotFoundError("sandbox x"))).toMatch(/deleted automatically once it stops/);
  });
  it("retries rate limits and 5xx but not 4xx", async () => {
    const rl = vi.fn().mockRejectedValueOnce(new DaytonaRateLimitError("slow down")).mockResolvedValue("ok");
    expect(await withRetry(rl, 3, 1)).toBe("ok");
    const five = vi.fn().mockRejectedValueOnce(new DaytonaError("boom", 502)).mockResolvedValue("ok");
    expect(await withRetry(five, 3, 1)).toBe("ok");
    const four = vi.fn().mockRejectedValue(new DaytonaNotFoundError("gone"));
    await expect(withRetry(four, 3, 1)).rejects.toThrow("gone");
    expect(four).toHaveBeenCalledTimes(1);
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
