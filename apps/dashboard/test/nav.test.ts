import { describe, expect, it } from "vitest";
import { AUTHORIZE_DESKTOP, NAV, navFor, navGroups, parseRoute, readRoute, sectionHash } from "../web/src/lib/nav.js";

const admin = { role: "admin" as const };
const user = { role: "user" as const };
const ids = (items: { id: string }[]) => items.map((n) => n.id);

describe("dashboard navigation", () => {
  it("shows admins every admin page but not their own usage page", () => {
    expect(ids(navFor(admin))).toEqual(["envs", "boards", "inbox", "accounts", "usage", "skills", "codemaps", "users", "audit", "settings", "account"]);
  });

  it("shows people their own usage and no admin pages", () => {
    expect(ids(navFor(user))).toEqual(["envs", "boards", "inbox", "my-usage", "account"]);
    expect(navFor(user).some((n) => n.admin)).toBe(false);
  });

  it("groups the sidebar as main, then Admin, then the account block", () => {
    const groups = navGroups(admin);
    expect(groups.map((g) => [g.group, g.label])).toEqual([
      ["main", null],
      ["admin", "Admin"],
      ["account", null],
    ]);
    expect(ids(groups[0].items)).toEqual(["envs", "boards", "inbox"]);
    expect(ids(groups[1].items)).toEqual(["accounts", "usage", "skills", "codemaps", "users", "audit", "settings"]);
  });

  it("leaves out the Admin group for people who aren't admins", () => {
    const groups = navGroups(user);
    expect(groups.map((g) => g.group)).toEqual(["main", "account"]);
    expect(ids(groups[0].items)).toEqual(["envs", "boards", "inbox", "my-usage"]);
  });

  it("labels the proxy accounts page the way the page titles itself", () => {
    expect(NAV.find((n) => n.id === "accounts")?.label).toBe("Model accounts");
  });

  it("reads the audit log route", () => {
    expect(readRoute("#/audit?cat=hub&from=2026-11-01")).toBe("audit");
    expect(NAV.find((n) => n.id === "audit")).toMatchObject({ label: "Audit log", group: "admin", admin: true });
  });

  it("reads routes from the hash and falls back to Environments", () => {
    expect(readRoute("#/boards?b=TM&item=1")).toBe("boards");
    expect(readRoute("#/settings")).toBe("settings");
    expect(readRoute("")).toBe("envs");
    expect(readRoute("#/nope")).toBe("envs");
    expect(readRoute(`#${AUTHORIZE_DESKTOP}?redirect_uri=x&state=y`)).toBe(AUTHORIZE_DESKTOP);
    expect(readRoute(`#/${AUTHORIZE_DESKTOP}`)).toBe(AUTHORIZE_DESKTOP);
  });

  it("reads sub-pages from the path", () => {
    expect(readRoute("#/settings/git")).toBe("settings");
    expect(parseRoute("#/settings/git")).toEqual({ route: "settings", section: "git", redirect: null });
    expect(parseRoute("#/settings/small-model?x=1")).toEqual({ route: "settings", section: "small-model", redirect: null });
    expect(parseRoute("#/settings/")).toEqual({ route: "settings", section: null, redirect: null });
    expect(parseRoute("#/settings")).toEqual({ route: "settings", section: null, redirect: null });
    expect(parseRoute("#/boards?b=TM")).toEqual({ route: "boards", section: null, redirect: null });
  });

  it("leaves unknown pages and sub-pages of them on Environments", () => {
    expect(parseRoute("#/nope/git")).toEqual({ route: "envs", section: null, redirect: null });
    expect(parseRoute(`#/${AUTHORIZE_DESKTOP}?redirect_uri=x`)).toEqual({ route: AUTHORIZE_DESKTOP, section: null, redirect: null });
  });

  it("redirects old ?section= links to the sub-page path", () => {
    expect(parseRoute("#/settings?section=git")).toEqual({ route: "settings", section: "git", redirect: "#/settings/git" });
    expect(parseRoute("#/settings?section=pricing&x=1")).toEqual({ route: "settings", section: "pricing", redirect: "#/settings/pricing?x=1" });
    // The path wins over a stale query param, and isn't redirected.
    expect(parseRoute("#/settings/git?section=tailnet").section).toBe("git");
  });

  it("builds sub-page hashes", () => {
    expect(sectionHash("settings", "git")).toBe("#/settings/git");
    expect(parseRoute(sectionHash("settings", "small-model")).section).toBe("small-model");
  });
});
