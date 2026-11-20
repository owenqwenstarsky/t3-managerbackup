import { describe, expect, it, vi } from "vitest";
import { modelOptions } from "../server/reviewbot";
import { catalogFrom, catalogWithOptions, makeModelCatalogs, resolveSelection, type CapabilitiesResult } from "../server/threadmodels";

/** orchestrator_capabilities as T3 Code answers it, trimmed to what we read. */
const RESULT: CapabilitiesResult = {
  providers: [
    {
      providerInstanceId: "claudeAgent",
      driverKind: "claudeAgent",
      displayName: "Claude",
      models: [
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "high" }, { id: "fastMode", values: [false, true] }] },
        { id: "claude-haiku-5-5", options: [] },
      ],
      constraints: [],
    },
    { providerInstanceId: "codex", driverKind: "codex", displayName: "Codex", models: [{ id: "gpt-6.1", options: [{ id: "reasoningEffort", values: ["minimal", "low", "medium", "high"] }] }], constraints: [] },
    { providerInstanceId: "gemini", driverKind: "acp", displayName: null, models: [{ id: "gemini-3-pro" }], constraints: [] },
    { providerInstanceId: "cursor", driverKind: "cursor", displayName: "Cursor", models: [], constraints: ["Provider is not authenticated."] },
  ],
};

describe("catalogFrom", () => {
  it("reads providers, models, effort levels and fast mode", () => {
    const c = catalogFrom(RESULT);
    expect(c.providers.map((p) => [p.id, p.label, p.unavailable ?? null])).toEqual([
      ["claudeAgent", "Claude", null],
      ["codex", "Codex", null],
      ["gemini", "gemini", null],
      ["cursor", "Cursor", "Provider is not authenticated."],
    ]);
    expect(c.providers[0].models).toEqual([
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], effortDefault: "high", fastMode: true },
      { id: "claude-haiku-5-5", label: "claude-haiku-5-5", efforts: [], fastMode: false },
    ]);
    expect(c.providers[1].models[0].efforts).toEqual(["minimal", "low", "medium", "high"]);
    expect(c.providers[2].models[0]).toEqual({ id: "gemini-3-pro", label: "gemini-3-pro", efforts: [], fastMode: false });
  });

  it("survives junk from the environment", () => {
    expect(catalogFrom({} as CapabilitiesResult)).toEqual({ providers: [] });
    expect(catalogFrom({ providers: [{ providerInstanceId: 5 as unknown as string, models: "x" as never }, { providerInstanceId: "a", models: [{ id: "m", options: [{ id: "effort", values: [true] }] }] }] }).providers).toEqual([
      { id: "a", driverKind: "a", label: "a", models: [{ id: "m", label: "m", efforts: [], fastMode: false }] },
    ]);
  });
});

describe("resolveSelection", () => {
  const catalog = catalogWithOptions(RESULT);
  it("uses the model's own option ids", () => {
    expect(resolveSelection({ provider: "claudeAgent", model: "claude-opus-5-5", effort: "max", fastMode: true }, catalog)).toEqual({
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "max" }, { id: "fastMode", value: true }],
    });
    expect(resolveSelection({ provider: "codex", model: "gpt-6.1", effort: "minimal", fastMode: false }, catalog)).toEqual({ provider: "codex", model: "gpt-6.1", options: [{ id: "reasoningEffort", value: "minimal" }] });
  });
  it("drops what the model doesn't offer", () => {
    expect(resolveSelection({ provider: "claudeAgent", model: "claude-haiku-5-5", effort: "high", fastMode: true }, catalog)).toEqual({ provider: "claudeAgent", model: "claude-haiku-5-5" });
    expect(resolveSelection({ provider: "codex", model: "gpt-6.1", effort: "max", fastMode: false }, catalog)).toEqual({ provider: "codex", model: "gpt-6.1" });
  });
  it("guesses by provider without a catalog, like the review bot always did", () => {
    const m = { provider: "codex", model: "gpt-x", effort: "high", fastMode: true };
    expect(resolveSelection(m, null)).toEqual({ provider: "codex", model: "gpt-x", options: [{ id: "reasoningEffort", value: "high" }, { id: "fastMode", value: true }] });
    // A model the catalog doesn't list is guessed too.
    expect(resolveSelection(m, catalog)).toEqual(resolveSelection(m, null));
    expect(resolveSelection({ ...m, provider: "gemini" }, null)).toEqual({ provider: "gemini", model: "gpt-x", options: [{ id: "fastMode", value: true }] });
    expect(modelOptions({ provider: "claudeAgent", model: "x", effort: "high", fastMode: false })).toEqual([{ id: "effort", value: "high" }]);
    expect(resolveSelection(null, catalog)).toBeNull();
  });
});

describe("makeModelCatalogs", () => {
  it("caches each environment for a minute and retries after a failure", async () => {
    let now = 0;
    const capabilities = vi.fn(async (env: string) => {
      if (env === "down") throw new Error("unreachable");
      return RESULT;
    });
    const catalogs = makeModelCatalogs({ capabilities, now: () => now });
    expect((await catalogs.get("a")).providers).toHaveLength(4);
    await catalogs.get("a");
    expect(capabilities).toHaveBeenCalledTimes(1);
    now += 60_001;
    await catalogs.get("a");
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(await catalogs.get("down")).toEqual({ providers: [], error: "unreachable" });
    await catalogs.get("down");
    expect(capabilities).toHaveBeenCalledTimes(4);
  });
});
