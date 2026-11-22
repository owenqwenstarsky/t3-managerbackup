import { describe, expect, it } from "vitest";
import { EMPTY_FILTERS, auditEnv, auditFilterParams, auditOutcome, auditQuery, hasAuditFilters, readAuditFilters } from "../web/src/lib/audit.js";

describe("audit log filters", () => {
  it("reads filters from the hash and drops malformed values", () => {
    const f = readAuditFilters(new URLSearchParams("cat=hub&actor=u1&q=repo&from=2026-11-01&to=nope"));
    expect(f).toEqual({ cat: "hub", actor: "u1", target: "repo", from: "2026-11-01", to: "" });
    expect(readAuditFilters(new URLSearchParams("cat=bogus")).cat).toBe("all");
  });

  it("round-trips through the hash params, leaving empty ones out", () => {
    const f = { cat: "git" as const, actor: "", target: "gitea", from: "", to: "2026-11-20" };
    const p = auditFilterParams(f);
    expect(p).toEqual({ cat: "git", actor: undefined, q: "gitea", from: undefined, to: "2026-11-20" });
    const sp = new URLSearchParams(Object.entries(p).filter((e): e is [string, string] => !!e[1]));
    expect(readAuditFilters(sp)).toEqual(f);
    expect(hasAuditFilters(EMPTY_FILTERS)).toBe(false);
    expect(hasAuditFilters(f)).toBe(true);
  });

  it("turns filters into the API query, with whole local days", () => {
    const q = auditQuery({ cat: "auth", actor: "u1", target: "  x ", from: "2026-11-01", to: "2026-11-01" });
    expect(q.action).toBe("auth.");
    expect(q.actor).toBe("u1");
    expect(q.target).toBe("x");
    expect(q.from).toBe(new Date(2026, 10, 1).getTime());
    expect(q.to).toBe(new Date(2026, 10, 2).getTime() - 1);
    expect(auditQuery(EMPTY_FILTERS)).toEqual({ action: undefined, actor: undefined, target: undefined, from: undefined, to: undefined });
  });

  it("reads the environment and outcome from an entry's detail", () => {
    expect(auditEnv({ detail: { env: "alpha" } })).toBe("alpha");
    expect(auditEnv({ detail: ["env"] })).toBeNull();
    expect(auditEnv({ detail: null })).toBeNull();
    expect(auditOutcome({ detail: { outcome: "ok" } })).toEqual({ ok: true, label: "ok" });
    expect(auditOutcome({ detail: { outcome: "error" } })).toEqual({ ok: false, label: "error" });
    expect(auditOutcome({ detail: {} })).toBeNull();
  });
});
