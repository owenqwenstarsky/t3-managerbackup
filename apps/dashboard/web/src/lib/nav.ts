/**
 * The dashboard's pages and how the sidebar groups them. Plain data (icons are
 * components, not elements) so it can be tested without a DOM.
 */
import { BarChart3, Boxes, CircleUserRound, Gauge, Inbox, KanbanSquare, KeyRound, Map as MapIcon, Settings, Sparkles, Users, type LucideIcon } from "lucide-react";
import type { PublicUser } from "../../../server/shared/types";
import { splitHash } from "./hooks";

export type Page = "envs" | "boards" | "inbox" | "my-usage" | "account" | "accounts" | "usage" | "skills" | "codemaps" | "users" | "settings";

/** `main` and `admin` are sidebar sections; `account` is reached from the user block at the bottom. */
export type NavGroup = "main" | "admin" | "account";

export interface NavItem {
  id: Page;
  label: string;
  icon: LucideIcon;
  group: NavGroup;
  /** Only admins see it. */
  admin?: boolean;
  /** Only people who aren't admins see it. */
  userOnly?: boolean;
}

export const NAV: readonly NavItem[] = [
  { id: "envs", label: "Environments", icon: Boxes, group: "main" },
  { id: "boards", label: "Boards", icon: KanbanSquare, group: "main" },
  { id: "inbox", label: "Inbox", icon: Inbox, group: "main" },
  // Admins see everyone's limits on the Users page.
  { id: "my-usage", label: "My usage", icon: Gauge, group: "main", userOnly: true },
  { id: "accounts", label: "Model accounts", icon: KeyRound, group: "admin", admin: true },
  { id: "usage", label: "Usage", icon: BarChart3, group: "admin", admin: true },
  { id: "skills", label: "Skills", icon: Sparkles, group: "admin", admin: true },
  { id: "codemaps", label: "Code maps", icon: MapIcon, group: "admin", admin: true },
  { id: "users", label: "Users", icon: Users, group: "admin", admin: true },
  { id: "settings", label: "Settings", icon: Settings, group: "admin", admin: true },
  { id: "account", label: "Account", icon: CircleUserRound, group: "account" },
];

const GROUP_ORDER: readonly NavGroup[] = ["main", "admin", "account"];
export const GROUP_LABEL: Record<NavGroup, string | null> = { main: null, admin: "Admin", account: null };

/** The pages this person can open. */
export function navFor(user: Pick<PublicUser, "role">): NavItem[] {
  const admin = user.role === "admin";
  return NAV.filter((n) => (n.admin ? admin : n.userOnly ? !admin : true));
}

/** The visible pages, by sidebar group in display order. Empty groups are left out. */
export function navGroups(user: Pick<PublicUser, "role">): { group: NavGroup; label: string | null; items: NavItem[] }[] {
  const items = navFor(user);
  return GROUP_ORDER.map((group) => ({ group, label: GROUP_LABEL[group], items: items.filter((n) => n.group === group) })).filter((g) => g.items.length > 0);
}

/**
 * The hash route the desktop app opens (`#authorize-desktop?redirect_uri=…&state=…`): its
 * sign-in prompt, shown on its own without the app chrome.
 */
export const AUTHORIZE_DESKTOP = "authorize-desktop";

/** A NAV page, or the desktop app's sign-in prompt. */
export type Route = Page | typeof AUTHORIZE_DESKTOP;

/** The route a location hash points at; anything unknown is the Environments page. */
export function readRoute(hash: string): Route {
  const h = splitHash(hash).path.replace(/^\//, "");
  if (h === AUTHORIZE_DESKTOP) return AUTHORIZE_DESKTOP;
  return NAV.some((n) => n.id === h) ? (h as Page) : "envs";
}
