import { describe, expect, it } from "vitest";
import { hasScope, IMPLIES, LEGACY_SCOPES, matchPreset, normalizeScopes, PRESETS, SCOPE_INFO, SCOPES, scopesFor, validateScopes } from "../server/shared/scopes";

describe("scopes", () => {
  it("describe every scope once", () => {
    expect(SCOPE_INFO.map((s) => s.scope).sort()).toEqual([...SCOPES].sort());
  });

  it("add implied scopes and drop ones the kind can't hold", () => {
    expect(normalizeScopes("user", ["threads:write", "envs:control"])).toEqual(["envs:read", "envs:control", "threads:read", "threads:write"]);
    expect(normalizeScopes("user", ["users:write", "models", "bogus"])).toEqual(["models"]);
    expect(normalizeScopes("management", ["proxy:write"])).toEqual(["proxy:read", "proxy:write"]);
    for (const [scope, implied] of Object.entries(IMPLIES)) {
      for (const i of implied!) expect(hasScope([scope as never], i)).toBe(true);
    }
    expect(hasScope(["threads:read"], "threads:write")).toBe(false);
  });

  it("keep user keys away from management scopes", () => {
    expect(scopesFor("user")).not.toContain("users:read");
    expect(scopesFor("management")).not.toContain("usage:read");
    expect(validateScopes("user", ["envs:admin"])).toMatch(/user key can't have the envs:admin scope/);
    expect(validateScopes("management", ["nope"])).toMatch(/Unknown scope nope/);
    expect(validateScopes("user", [])).toMatch(/at least one/);
    expect(validateScopes("user", ["models"])).toBeNull();
  });

  it("have presets that are already normalized and distinct", () => {
    for (const kind of ["user", "management"] as const) {
      const seen = new Set<string>();
      for (const p of PRESETS[kind]) {
        expect(p.scopes).toEqual(normalizeScopes(kind, p.scopes));
        expect(seen.has(p.scopes.join())).toBe(false);
        seen.add(p.scopes.join());
        expect(matchPreset(kind, p.scopes)?.id).toBe(p.id);
      }
    }
    expect(matchPreset("user", ["models"])).toBeUndefined();
    expect(PRESETS.management.find((p) => p.id === "admin")!.scopes).toEqual(scopesFor("management"));
  });

  it("give legacy keys exactly what they could do before", () => {
    expect(LEGACY_SCOPES).toEqual(["envs:read", "threads:read", "threads:write"]);
    expect(matchPreset("management", LEGACY_SCOPES)?.id).toBe("threads");
  });
});
