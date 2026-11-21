import { describe, expect, it } from "vitest";
import type { ModelCatalog } from "../src/boards";
import { sameThreadModel, threadModelLabel } from "../src/boards";
import { effortChoices, modelChoices, modelProblem, offersFastMode, providerChoices, typedModel, withModel, withProvider } from "../src/modelpicker";

const catalog: ModelCatalog = {
  providers: [
    {
      id: "claudeAgent",
      driverKind: "claudeAgent",
      label: "Claude",
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "high", "max"], effortDefault: "high", fastMode: true },
        { id: "claude-haiku-5-5", label: "Haiku 5.5", efforts: [], fastMode: false },
      ],
    },
    { id: "codex", driverKind: "codex", label: "Codex", unavailable: "Not signed in.", models: [{ id: "gpt-6.1", label: "GPT 6.1", efforts: ["low", "medium"], fastMode: false }] },
  ],
};
const opus = { provider: "claudeAgent", model: "claude-opus-5-5", effort: "max", fastMode: true };

describe("model picker", () => {
  it("starts a provider on its first model, and '' is the default", () => {
    expect(withProvider(catalog, "")).toBeNull();
    expect(withProvider(catalog, "codex")).toEqual({ provider: "codex", model: "gpt-6.1", effort: "", fastMode: false });
  });
  it("keeps effort and fast mode only where the new model has them", () => {
    expect(withModel(catalog, opus, "claude-haiku-5-5")).toEqual({ provider: "claudeAgent", model: "claude-haiku-5-5", effort: "", fastMode: false });
    expect(withModel(catalog, { ...opus, effort: "low" }, "claude-opus-5-5")).toEqual({ ...opus, effort: "low" });
  });
  it("keeps a saved choice the environment doesn't list", () => {
    const gone = { provider: "old", model: "m", effort: "", fastMode: false };
    expect(providerChoices(catalog, gone, "Environment default").map((o) => o.label)).toEqual(["Environment default", "Claude", "Codex (unavailable)", "old (not listed)"]);
    expect(modelChoices(catalog, { ...opus, model: "claude-opus-4" }).at(-1)).toEqual({ value: "claude-opus-4", label: "claude-opus-4 (not listed)" });
  });
  it("offers the model's effort levels, or none", () => {
    expect(effortChoices(catalog, opus)?.map((o) => o.value)).toEqual(["", "low", "high", "max"]);
    expect(effortChoices(catalog, opus)?.[0].label).toBe("Default (High)");
    expect(effortChoices(catalog, { ...opus, model: "claude-haiku-5-5", effort: "" })).toBeNull();
    // Typed fields (no catalog): the usual levels.
    expect(effortChoices({ providers: [], error: "down" }, { ...opus, effort: "" })?.map((o) => o.value)).toEqual(["", "low", "medium", "high", "xhigh", "max"]);
    expect(offersFastMode(catalog, { ...opus, model: "claude-haiku-5-5" })).toBe(false);
    expect(offersFastMode(undefined, { ...opus, fastMode: false })).toBe(true);
  });
  it("turns typed fields into a selection, and both empty into the default", () => {
    expect(typedModel(null, { provider: "codex" })).toEqual({ provider: "codex", model: "", effort: "", fastMode: false });
    expect(modelProblem(typedModel(null, { provider: "codex" }))).toBe("Pick a model");
    expect(typedModel({ provider: "codex", model: "", effort: "", fastMode: false }, { provider: "" })).toBeNull();
    expect(modelProblem(null)).toBeNull();
  });
  it("labels and compares selections", () => {
    expect(threadModelLabel(opus)).toBe("claude-opus-5-5 · max · fast");
    expect(threadModelLabel(null)).toBe("Environment default");
    expect(sameThreadModel(opus, { ...opus })).toBe(true);
    expect(sameThreadModel(opus, null)).toBe(false);
    expect(sameThreadModel(null, undefined)).toBe(true);
  });
});

it("lets a host omit or customize the empty model placeholder", () => {
  const catalog = { providers: [{ id: "provider", driverKind: "test", label: "Provider", models: [] }] };
  const value = { provider: "provider", model: "", effort: "", fastMode: false };
  expect(modelChoices(catalog, value)).toEqual([{ value: "", label: "Pick a model…" }]);
  expect(modelChoices(catalog, value, { placeholder: false })).toEqual([]);
  expect(modelChoices(catalog, value, { placeholder: "Select a model" })).toEqual([{ value: "", label: "Select a model" }]);
});
