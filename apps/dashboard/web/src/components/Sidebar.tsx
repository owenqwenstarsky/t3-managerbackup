/**
 * The signed-in app's frame: a sidebar on wide screens (collapsible to an icon
 * rail), and a top bar with a slide-in drawer below the `lg` breakpoint.
 */
import { KeyRound, LogOut, Menu as MenuIcon, Moon, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Sun, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import type { PublicUser } from "../../../server/shared/types";
import { buildHash } from "../lib/hooks";
import { NAV, navGroups, type NavItem, type Page } from "../lib/nav";
import { inboxActionCount, useInbox } from "../pages/Inbox";
import { Menu, Spinner, Tooltip, cx, useDialog } from "./ui";

const COLLAPSE_KEY = "t3m-sidebar";
/** Tailwind's `lg`: the sidebar is shown at this width and up, the top bar below it. */
const DESKTOP = "(min-width: 1024px)";

function useCollapsed() {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === "collapsed";
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSE_KEY, c ? "expanded" : "collapsed");
      } catch {
        // storage unavailable: the choice lasts until reload
      }
      return !c;
    });
  return [collapsed, toggle] as const;
}

interface ShellProps {
  me: PublicUser;
  current: Page;
  /** Navigates within the app (asks first if the page has unsaved changes). */
  go: (p: Page) => void;
  theme: { isDark: boolean; toggle: () => void };
  onChangePassword: () => void;
  onSignOut: () => void;
  signingOut: boolean;
  children: ReactNode;
}

export function AppShell(props: ShellProps) {
  const { current, children } = props;
  const [collapsed, toggleCollapsed] = useCollapsed();
  const [drawer, setDrawer] = useState(false);
  const inbox = useInbox(60_000);
  const waiting = inboxActionCount(inbox.data);
  const currentLabel = NAV.find((n) => n.id === current)?.label ?? "";

  // The drawer only exists below `lg`; growing the window past it closes the drawer (and its scroll lock).
  useEffect(() => {
    if (!drawer) return;
    const mq = window.matchMedia(DESKTOP);
    const onChange = () => mq.matches && setDrawer(false);
    mq.addEventListener("change", onChange);
    onChange();
    return () => mq.removeEventListener("change", onChange);
  }, [drawer]);

  return (
    <div className="min-h-screen lg:pl-(--sidebar-w)" style={{ "--sidebar-w": collapsed ? "4rem" : "15rem" } as CSSProperties}>
      <a
        href="#main"
        onClick={(e) => {
          // The hash is the router, so move focus instead of navigating.
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:shadow-lg"
      >
        Skip to content
      </a>

      <aside aria-label="Sidebar" className="fixed inset-y-0 left-0 z-30 hidden w-(--sidebar-w) flex-col border-r border-line bg-surface lg:flex">
        <SidebarBody {...props} collapsed={collapsed} waiting={waiting} onToggleCollapsed={toggleCollapsed} />
      </aside>

      <header className="sticky top-0 z-40 flex h-14 items-center gap-2 border-b border-line bg-surface/85 px-3 backdrop-blur sm:px-4 lg:hidden">
        <button
          type="button"
          onClick={() => setDrawer(true)}
          aria-label={waiting ? `Open navigation (${waiting} waiting in your inbox)` : "Open navigation"}
          aria-expanded={drawer}
          className="relative grid size-10 place-items-center rounded-lg text-ink-2 hover:bg-surface-2 hover:text-ink"
        >
          <MenuIcon className="size-5" />
          {waiting > 0 && <span aria-hidden className="absolute right-2 top-2 size-2 rounded-full bg-accent ring-2 ring-surface" />}
        </button>
        <img src="/favicon.svg" alt="" className="size-6 shrink-0" />
        <span className="min-w-0 truncate text-[15px] font-semibold">{currentLabel}</span>
      </header>

      {drawer && <Drawer {...props} waiting={waiting} onClose={() => setDrawer(false)} />}

      <main id="main" tabIndex={-1} className="mx-auto min-w-0 max-w-[1440px] px-4 py-6 outline-none sm:px-6">
        {children}
      </main>
    </div>
  );
}

function Drawer(props: ShellProps & { waiting: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialog(true, ref, props.onClose);
  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" onClick={props.onClose} aria-hidden />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        tabIndex={-1}
        className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] animate-[drawer-in_180ms_ease-out] flex-col border-r border-line bg-surface shadow-2xl outline-none"
      >
        <SidebarBody {...props} collapsed={false} drawer />
      </div>
    </div>
  );
}

/** Header, grouped links and the user block: the same in the sidebar and in the drawer. */
function SidebarBody({
  me,
  current,
  go,
  theme,
  onChangePassword,
  onSignOut,
  signingOut,
  collapsed,
  waiting,
  drawer,
  onToggleCollapsed,
  onClose,
}: ShellProps & { collapsed: boolean; waiting: number; drawer?: boolean; onToggleCollapsed?: () => void; onClose?: () => void }) {
  const [tip, setTip] = useState<{ label: string; top: number } | null>(null);
  const groups = navGroups(me).filter((g) => g.group !== "account");
  const account = NAV.find((n) => n.id === "account")!;

  /** Plain clicks go through `go` (and its unsaved-changes check); modified clicks open the link as usual. */
  const follow = (id: Page) => (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    // Close the drawer first, so a "Leave this page?" prompt isn't hidden behind it.
    onClose?.();
    go(id);
  };
  /** The icon rail's labels. A fixed tooltip, since the scrolling link list would clip one inside it. */
  const railTip = (label: string) =>
    collapsed
      ? {
          onMouseEnter: (e: MouseEvent<HTMLElement>) => setTip({ label, top: centerOf(e.currentTarget) }),
          onFocus: (e: { currentTarget: HTMLElement }) => setTip({ label, top: centerOf(e.currentTarget) }),
          onMouseLeave: () => setTip(null),
          onBlur: () => setTip(null),
        }
      : {};

  return (
    <>
      <div className={cx("flex h-14 shrink-0 items-center gap-2 border-b border-line", collapsed ? "justify-center px-2" : "px-4")}>
        {!collapsed && (
          <>
            <img src="/favicon.svg" alt="" className="size-6 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-semibold">T3 Manager</span>
          </>
        )}
        {drawer ? (
          <RailButton label="Close navigation" onClick={onClose} icon={<X className="size-4" />} />
        ) : (
          <RailButton
            label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            tooltip={collapsed ? "right" : "bottom"}
            onClick={onToggleCollapsed}
            icon={collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
          />
        )}
      </div>

      <nav aria-label="Main" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-3" onScroll={() => setTip(null)}>
        {groups.map((g, gi) => (
          <div key={g.group} className={cx(gi > 0 && "mt-4")}>
            {g.label &&
              (collapsed ? (
                <div role="separator" className="mx-2 mb-3 border-t border-line" />
              ) : (
                <h2 className="mb-1 px-2.5 text-[11px] font-semibold uppercase tracking-wider text-ink-3">{g.label}</h2>
              ))}
            <ul className="space-y-0.5">
              {g.items.map((n) => (
                <li key={n.id}>
                  <NavLink item={n} active={current === n.id} collapsed={collapsed} drawer={drawer} count={n.id === "inbox" ? waiting : 0} onClick={follow(n.id)} tipHandlers={railTip(n.label)} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className={cx("shrink-0 border-t border-line p-2", collapsed ? "flex flex-col items-center gap-1" : "flex items-center gap-1")}>
        <a
          href={buildHash(account.id)}
          aria-current={current === account.id ? "page" : undefined}
          aria-label={collapsed ? `Your account: ${me.displayName}` : undefined}
          onClick={follow(account.id)}
          {...railTip(`${me.displayName} · Account`)}
          className={cx(
            "flex min-w-0 items-center gap-2.5 rounded-lg transition",
            collapsed ? "justify-center p-1.5" : "flex-1 px-2 py-1.5",
            current === account.id ? "bg-surface-2" : "hover:bg-surface-2",
          )}
        >
          <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-accent-wash text-xs font-semibold text-accent">
            {initial(me.displayName || me.username)}
          </span>
          {!collapsed && (
            <span className="min-w-0 leading-tight">
              <span className="block truncate text-[13px] font-medium text-ink">{me.displayName}</span>
              <span className="block truncate text-[11px] text-ink-3">
                {me.username}
                {me.role === "admin" && " · admin"}
              </span>
            </span>
          )}
        </a>
        <RailButton
          label={theme.isDark ? "Switch to light theme" : "Switch to dark theme"}
          tooltip={collapsed ? "right" : "top"}
          onClick={theme.toggle}
          icon={theme.isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
        />
        <Menu
          label="Account options"
          side="top"
          align={collapsed ? "start" : "end"}
          icon={signingOut ? <Spinner className="size-4" /> : <MoreHorizontal className="size-4" />}
          items={[
            // In the drawer, close it first so the password dialog isn't stacked on top of it.
            {
              label: "Change password…",
              icon: <KeyRound className="size-4" />,
              onClick: () => {
                onClose?.();
                onChangePassword();
              },
            },
            {
              label: "Sign out",
              icon: <LogOut className="size-4" />,
              onClick: () => {
                onClose?.();
                onSignOut();
              },
            },
          ]}
        />
      </div>

      {collapsed && tip && (
        <span
          aria-hidden
          className="pointer-events-none fixed z-50 w-max max-w-72 -translate-y-1/2 rounded-md bg-ink px-2 py-1 text-[11px] font-medium leading-snug text-page shadow-lg"
          style={{ top: tip.top, left: "calc(var(--sidebar-w) + 0.375rem)" }}
        >
          {tip.label}
        </span>
      )}
    </>
  );
}

function NavLink({
  item,
  active,
  collapsed,
  drawer,
  count,
  onClick,
  tipHandlers,
}: {
  item: NavItem;
  active: boolean;
  collapsed: boolean;
  drawer?: boolean;
  count: number;
  onClick: (e: MouseEvent) => void;
  tipHandlers: object;
}) {
  const Icon = item.icon;
  const shown = count > 99 ? "99+" : String(count);
  return (
    <a
      href={buildHash(item.id)}
      aria-current={active ? "page" : undefined}
      aria-label={count ? `${item.label} (${count} waiting)` : collapsed ? item.label : undefined}
      // In the drawer, focus starts on the page you're on.
      data-autofocus={drawer && active ? true : undefined}
      onClick={onClick}
      {...tipHandlers}
      className={cx(
        "relative flex items-center gap-2.5 rounded-lg font-medium transition",
        collapsed ? "mx-auto size-10 justify-center" : cx("px-2.5 text-[13.5px]", drawer ? "h-10" : "h-9"),
        active ? "bg-surface-2 text-ink" : "text-ink-2 hover:bg-surface-2/70 hover:text-ink",
      )}
    >
      <Icon className={cx("size-4 shrink-0", active ? "text-accent" : "text-ink-3")} />
      {!collapsed && <span className="min-w-0 flex-1 truncate">{item.label}</span>}
      {count > 0 &&
        (collapsed ? (
          <span aria-hidden className="absolute right-1.5 top-1.5 size-2 rounded-full bg-accent ring-2 ring-surface" />
        ) : (
          <span aria-hidden className="tabular min-w-5 rounded-full bg-accent px-1.5 text-center text-[11px] font-semibold leading-5 text-accent-ink">
            {shown}
          </span>
        ))}
    </a>
  );
}

/** A small icon button with a tooltip; `tooltip` picks the side. */
function RailButton({ label, icon, onClick, tooltip = "bottom" }: { label: string; icon: ReactNode; onClick?: () => void; tooltip?: "top" | "bottom" | "right" }) {
  return (
    <Tooltip content={label} side={tooltip} align={tooltip === "right" ? "center" : "end"}>
      <button type="button" aria-label={label} onClick={onClick} className="grid size-8 shrink-0 place-items-center rounded-lg text-ink-3 transition hover:bg-surface-2 hover:text-ink">
        {icon}
      </button>
    </Tooltip>
  );
}

function centerOf(el: HTMLElement): number {
  const r = el.getBoundingClientRect();
  return r.top + r.height / 2;
}

function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}
