import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let dataDir: string;
let settingsFile: string;

beforeEach(() => {
  vi.resetModules();
  dataDir = mkdtempSync(path.join(tmpdir(), "t3m-settings-"));
  settingsFile = path.join(dataDir, "settings.json");
  vi.stubEnv("DATA_DIR", dataDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

it.each(['{"tsAuthKey":"test-key"', "null", "[]"])("keeps invalid settings on disk", async (contents) => {
  writeFileSync(settingsFile, contents);
  await expect(import("../server/settings.js")).rejects.toThrow("Invalid settings file");
  expect(readFileSync(settingsFile, "utf8")).toBe(contents);
});

it("keeps the current and persisted values when saving fails", async () => {
  const { settings } = await import("../server/settings.js");
  settings.update({ image: "old-image" });
  mkdirSync(`${settingsFile}.tmp`);
  expect(() => settings.update({ image: "new-image" })).toThrow();
  expect(settings.raw.image).toBe("old-image");
  expect(JSON.parse(readFileSync(settingsFile, "utf8")).image).toBe("old-image");
});

it("merges new default prices into a saved table once, at startup", async () => {
  writeFileSync(settingsFile, JSON.stringify({ pricing: [{ match: "claude-*", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }] }));
  const { settings } = await import("../server/settings.js");
  const onDisk = JSON.parse(readFileSync(settingsFile, "utf8"));
  expect(onDisk.pricingMerges).toEqual(["gemini-2026-11"]);
  expect(onDisk.pricing[0].match).toBe("claude-*");
  expect(onDisk.pricing.some((r: { match: string }) => r.match === "gemini-3-flash*")).toBe(true);
  // An admin removes the Gemini rules; the next start leaves them out.
  settings.update({ pricing: [onDisk.pricing[0]] });
  vi.resetModules();
  await import("../server/settings.js");
  expect(JSON.parse(readFileSync(settingsFile, "utf8")).pricing).toHaveLength(1);
});

it("loads the small model as off, and keeps a saved one", async () => {
  const first = await import("../server/settings.js");
  expect(first.settings.raw.smallModel).toEqual({ model: "" });
  expect(first.settings.public().smallModel).toEqual({ model: "" });
  first.settings.update({ smallModel: { model: "claude-haiku-5-5" } });
  vi.resetModules();
  const again = await import("../server/settings.js");
  expect(again.settings.raw.smallModel).toEqual({ model: "claude-haiku-5-5" });
  expect(again.settings.public().smallModel).toEqual({ model: "claude-haiku-5-5" });
});
