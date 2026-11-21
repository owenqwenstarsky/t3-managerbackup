import { describe, expect, it } from "vitest";
import { AUTHORIZE_DESKTOP, NAV, navFor, navGroups, readRoute } from "../web/src/lib/nav.js";

const admin = { role: "admin" as const };
const user = { role: "user" as const };
const ids = (items: { id: string }[]) => items.map((n) => n.id);

describe("dashboard navigation", () => {
  it("shows admins every admin page but not their own usage page", () => {
    expect(ids(navFor(admin))).toEqual(["envs", "boards", "inbox", "accounts", "usage", "skills", "codemaps", "users", "settings", "account"]);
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
    expect(ids(groups[1].items)).toEqual(["accounts", "usage", "skills", "codemaps", "users", "settings"]);
  });

  it("leaves out the Admin group for people who aren't admins", () => {
    const groups = navGroups(user);
    expect(groups.map((g) => g.group)).toEqual(["main", "account"]);
    expect(ids(groups[0].items)).toEqual(["envs", "boards", "inbox", "my-usage"]);
  });

  it("labels the proxy accounts page the way the page titles itself", () => {
    expect(NAV.find((n) => n.id === "accounts")?.label).toBe("Model accounts");
  });

  it("reads routes from the hash and falls back to Environments", () => {
    expect(readRoute("#/boards?b=TM&item=1")).toBe("boards");
    expect(readRoute("#/settings")).toBe("settings");
    expect(readRoute("")).toBe("envs");
    expect(readRoute("#/nope")).toBe("envs");
    expect(readRoute(`#${AUTHORIZE_DESKTOP}?redirect_uri=x&state=y`)).toBe(AUTHORIZE_DESKTOP);
    expect(readRoute(`#/${AUTHORIZE_DESKTOP}`)).toBe(AUTHORIZE_DESKTOP);
  });
});
