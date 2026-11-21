import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Boxes, KanbanSquare, Map as MapIcon, CircleUserRound, Gauge, KeyRound, LogOut, Moon, RefreshCw, Settings as SettingsIcon, Sparkles, Sun, UserRound, Users as UsersIcon, WifiOff, Inbox as InboxIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PublicUser, SessionInfo } from "../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "./components/feedback";
import { Button, Card, IconButton, Menu, Modal, Skeleton, Spinner, cx } from "./components/ui";
import { api } from "./lib/api";
import { buildHash, pendingNavigationBlock, splitHash, useDocumentTitle, useHashParams } from "./lib/hooks";
import { MeContext } from "./lib/session";
import { AccountPage } from "./pages/Account";
import { AccountsPage } from "./pages/Accounts";
import { AUTHORIZE_DESKTOP, AuthorizeDesktopPage } from "./pages/AuthorizeDesktop";
import { BoardsPage } from "./pages/Boards";
import { CodeMapsPage } from "./pages/CodeMaps";
import { EnvironmentsPage } from "./pages/Environments";
import { MyUsagePage } from "./pages/MyUsage";
import { SettingsPage } from "./pages/Settings";
import { SetupWizard } from "./pages/Setup";
import { ChangePasswordScreen, DatabaseUnavailable, Login, PasswordForm } from "./pages/SignIn";
import { SkillsPage } from "./pages/Skills";
import { UsagePage } from "./pages/Usage";
import { UsersPage } from "./pages/Users";
import { InboxPage } from "./pages/Inbox";

type Page = "envs" | "boards" | "inbox" | "my-usage" | "account" | "accounts" | "usage" | "skills" | "codemaps" | "users" | "settings";
const NAV: { id: Page; label: string; short: string; icon: ReactNode; admin?: boolean; userOnly?: boolean }[] = [
  { id: "envs", label: "Environments", short: "Envs", icon: <Boxes className="size-4" /> },
  { id: "boards", label: "Boards", short: "Boards", icon: <KanbanSquare className="size-4" /> },
  { id: "inbox", label: "Inbox", short: "Inbox", icon: <InboxIcon className="size-4" /> },
  // Admins see everyone's limits on the Users page.
  { id: "my-usage", label: "My usage", short: "Usage", icon: <Gauge className="size-4" />, userOnly: true },
  { id: "account", label: "Account", short: "Account", icon: <CircleUserRound className="size-4" /> },
  { id: "accounts", label: "Accounts", short: "Accounts", icon: <KeyRound className="size-4" />, admin: true },
  { id: "usage", label: "Usage", short: "Usage", icon: <BarChart3 className="size-4" />, admin: true },
  { id: "skills", label: "Skills", short: "Skills", icon: <Sparkles className="size-4" />, admin: true },
  { id: "codemaps", label: "Code maps", short: "Maps", icon: <MapIcon className="size-4" />, admin: true },
  { id: "users", label: "Users", short: "Users", icon: <UsersIcon className="size-4" />, admin: true },
  { id: "settings", label: "Settings", short: "Settings", icon: <SettingsIcon className="size-4" />, admin: true },
];

function userIdOf(s: SessionInfo | undefined): string | null | undefined {
  if (!s) return undefined;
  return s.state === "signed-in" ? s.user.id : null;
}

function navFor(user: PublicUser) {
  const admin = user.role === "admin";
  return NAV.filter((n) => (n.admin ? admin : n.userOnly ? !admin : true));
}

/** A NAV page, or the desktop app's sign-in prompt (shown on its own, without the app chrome). */
type Route = Page | typeof AUTHORIZE_DESKTOP;

function readHash(): Route {
  const h = splitHash(window.location.hash).path.replace(/^\//, "");
  if (h === AUTHORIZE_DESKTOP) return AUTHORIZE_DESKTOP;
  return NAV.some((n) => n.id === h) ? (h as Page) : "envs";
}

function useTheme() {
  const [theme, setTheme] = useState<"light" | "dark" | null>(() => {
    try {
      return (localStorage.getItem("t3m-theme") as "light" | "dark" | null) ?? null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    try {
      if (theme) localStorage.setItem("t3m-theme", theme);
    } catch {
      // storage unavailable
    }
  }, [theme]);
  const isDark = theme ? theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  return { isDark, toggle: () => setTheme(isDark ? "light" : "dark") };
}

export function App() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const session = useQuery({
    queryKey: ["session"],
    queryFn: () => api<SessionInfo>("/session"),
    // While the database is down, check back on its own.
    refetchInterval: (q) => (q.state.data?.state === "db-unavailable" ? 5000 : false),
  });
  const [page, setPage] = useState<Route>(readHash);
  const [signingOut, setSigningOut] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  /** Set once setup is finished, so the one-time passwords stay up until dismissed even though the session is now signed in. */
  const [finishedSetup, setFinishedSetup] = useState<Extract<SessionInfo, { state: "setup" }> | null>(null);
  /** Takes a fresh session (after sign-in, setup or a password change) and reloads everything else. */
  const adopt = (s: SessionInfo) => {
    qc.setQueryData(["session"], s);
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "session" });
  };
  const theme = useTheme();
  const sessionUser = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const onHash = () => setPage(readHash());
    const onUnauth = () => qc.invalidateQueries({ queryKey: ["session"] });
    window.addEventListener("hashchange", onHash);
    window.addEventListener("t3m:unauthorized", onUnauth);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("t3m:unauthorized", onUnauth);
    };
  }, [qc]);

  /** Navigates within the app, asking first if a page has unsaved changes. */
  const go = async (p: Page, params?: Record<string, string | undefined>) => {
    const target = buildHash(p, params);
    if (target === window.location.hash) return;
    const block = pendingNavigationBlock();
    if (block && !(await confirm({ title: "Leave this page?", body: block, confirmLabel: "Leave without saving", danger: true }))) return;
    window.location.hash = target;
    setPage(p);
  };

  const signOut = async () => {
    setSigningOut(true);
    try {
      await api("/logout", { method: "POST" });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "session" });
      await qc.invalidateQueries({ queryKey: ["session"] });
    } catch (e) {
      toast.error("Could not sign out", errorMessage(e));
    } finally {
      setSigningOut(false);
    }
  };

  if (sessionUser.current !== userIdOf(session.data)) {
    // Signed out, or someone else signed in (maybe in another tab): nothing cached for the previous user may show.
    if (sessionUser.current) {
      const others = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== "session" };
      void qc.cancelQueries(others);
      qc.removeQueries(others);
    }
    sessionUser.current = userIdOf(session.data);
  }

  if (session.isLoading) {
    return (
      <div className="min-h-screen grid place-items-center">
        <Spinner label="Loading T3 Manager" />
      </div>
    );
  }
  if (session.error && !session.data) {
    return (
      <div className="min-h-screen grid place-items-center p-4">
        <Card className="w-full max-w-sm p-6 text-center">
          <WifiOff className="size-7 mx-auto text-ink-3" />
          <h1 className="mt-3 font-semibold">Can't reach the dashboard server</h1>
          <p className="mt-1 text-sm text-ink-3">{errorMessage(session.error)}</p>
          <Button className="mt-5" icon={<RefreshCw className="size-4" />} loading={session.isFetching} onClick={() => session.refetch()}>
            Try again
          </Button>
        </Card>
      </div>
    );
  }
  const s = session.data;
  if (!s) return null;
  const setupSession = finishedSetup ?? (s.state === "setup" ? s : null);
  if (setupSession) {
    return (
      <SetupWizard
        session={setupSession}
        onFinished={() => setFinishedSetup(setupSession)}
        onDone={(next) => {
          setFinishedSetup(null);
          adopt(next);
        }}
      />
    );
  }
  if (s.state === "db-unavailable") return <DatabaseUnavailable error={s.error} retrying={session.isFetching} onRetry={() => session.refetch()} />;
  if (s.state === "signed-out") return <Login onDone={adopt} />;
  if (s.state !== "signed-in") return null; // setup is handled above
  const me = s.user;
  if (me.mustChangePassword) return <ChangePasswordScreen user={me} onDone={adopt} onSignOut={signOut} />;
  // After every gate above, so a signed-out person signs in first and lands back here (the hash is left alone).
  if (page === AUTHORIZE_DESKTOP) return <AuthorizeDesktopPage key={me.id} me={me} />;
  const nav = navFor(me);
  const current: Page = nav.find((n) => n.id === page)?.id ?? "envs";

  return (
    // Keyed by user, so nothing open (a pairing token, a form) carries over to someone else.
    <div className="min-h-screen" key={me.id}>
      <a
        href="#main"
        onClick={(e) => {
          // The hash is the router, so move focus instead of navigating.
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:shadow-lg">
        Skip to content
      </a>
      <header className="sticky top-0 z-40 border-b border-line bg-surface/85 backdrop-blur">
        <div className="mx-auto max-w-[1440px] px-3 sm:px-6 h-14 flex items-center gap-2 sm:gap-6">
          <div className="flex shrink-0 items-center gap-2 font-semibold">
            <img src="/favicon.svg" alt="" className="size-6" />
            <span className="hidden md:inline">T3 Manager</span>
          </div>
          <nav aria-label="Main" className="flex min-w-0 flex-1 sm:flex-none gap-0.5 sm:gap-1 overflow-x-auto scrollbar-none">
            {nav.map((n) => {
              const active = current === n.id;
              return (
                <a
                  key={n.id}
                  href={buildHash(n.id)}
                  aria-current={active ? "page" : undefined}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    void go(n.id);
                  }}
                  className={cx(
                    "inline-flex flex-1 sm:flex-none flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1.5 rounded-lg px-2 sm:px-3 h-11 sm:h-8 font-medium transition whitespace-nowrap",
                    active ? "bg-surface-2 text-ink" : "text-ink-3 hover:text-ink",
                  )}
                >
                  {n.icon}
                  <span className="text-[10.5px] leading-none sm:hidden">{n.short}</span>
                  <span className="hidden sm:inline text-sm">{n.label}</span>
                </a>
              );
            })}
          </nav>
          <div className="hidden sm:block flex-1" />
          <IconButton
            label={theme.isDark ? "Switch to light theme" : "Switch to dark theme"}
            icon={theme.isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
            onClick={theme.toggle}
          />
          <div className="flex items-center gap-1">
            <span className="hidden lg:block max-w-40 truncate text-[13px] text-ink-3" title={`${me.displayName} (${me.username})`}>
              {me.displayName}
            </span>
            <Menu
              label={`Signed in as ${me.displayName}`}
              icon={signingOut ? <Spinner className="size-4" /> : <UserRound className="size-4" />}
              items={[
                { label: "Change password…", icon: <KeyRound className="size-4" />, onClick: () => setChangingPassword(true), hint: `${me.username}${me.role === "admin" ? " · admin" : ""}` },
                { label: "Sign out", icon: <LogOut className="size-4" />, onClick: () => void signOut() },
              ]}
            />
          </div>
        </div>
      </header>
      {changingPassword && (
        <Modal open onClose={() => setChangingPassword(false)} title="Change your password" subtitle="Your other signed-in browsers are signed out.">
          <PasswordForm
            forced={false}
            onCancel={() => setChangingPassword(false)}
            onDone={(next) => {
              setChangingPassword(false);
              qc.setQueryData(["session"], next);
              toast.success("Password changed");
            }}
          />
        </Modal>
      )}
      <main id="main" tabIndex={-1} className="outline-none mx-auto max-w-[1440px] px-4 sm:px-6 py-6">
        <MeContext.Provider value={me}>
          {current === "envs" && <EnvironmentsPage onOpenUsage={(env) => void go("usage", { env })} />}
          {current === "boards" && <BoardsPage />}
          {current === "inbox" && <InboxPage />}
          {current === "my-usage" && <MyUsagePage />}
          {current === "account" && <AccountPage />}
          {current === "accounts" && <AccountsPage />}
          {current === "usage" && <UsageWithEnv />}
          {current === "skills" && <SkillsPage />}
          {current === "codemaps" && <CodeMapsPage />}
          {current === "users" && <UsersPage />}
          {current === "settings" && <SettingsPage />}
        </MeContext.Provider>
      </main>
    </div>
  );
}

/**
 * Usage page. `#/usage?env=<name>` (from an environment card) is resolved to that
 * environment's key fingerprint and replaced by a normal `key` filter in the URL.
 */
function UsageWithEnv() {
  useDocumentTitle("Usage");
  const [params, setParams] = useHashParams();
  const env = params.get("env") ?? undefined;
  const keys = useQuery({
    queryKey: ["usage-env-key", env],
    enabled: !!env,
    queryFn: () => api<{ rows: { value: string; label: string }[] }>("/usage/windows?dim=key"),
  });
  useEffect(() => {
    if (!env || keys.isLoading) return;
    const key = keys.data?.rows.find((r) => r.label === env)?.value;
    setParams({ env: undefined, key: key ?? undefined });
  }, [env, keys.isLoading, keys.data, setParams]);
  const resolving = !!env;
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Usage</h1>
        <p className="text-sm text-ink-3 mt-0.5">Every request through the model proxy, by environment, account and model.</p>
      </div>
      {resolving ? (
        <div className="space-y-4">
          <Skeleton className="h-8 w-full max-w-xl" />
          <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-24" />
            ))}
          </div>
          <Skeleton className="h-80" />
        </div>
      ) : (
        <UsagePage />
      )}
    </div>
  );
}
