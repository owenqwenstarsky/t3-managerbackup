import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, WifiOff } from "lucide-react";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import type { SessionInfo } from "../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "./components/feedback";
import { AppShell } from "./components/Sidebar";
import { Button, Card, Modal, Skeleton, Spinner } from "./components/ui";
import { api } from "./lib/api";
import { buildHash, pendingNavigationBlock, useDocumentTitle, useHashParams } from "./lib/hooks";
import { AUTHORIZE_DESKTOP, navFor, parseRoute, type Page, type Route } from "./lib/nav";
import { MeContext } from "./lib/session";
// Sign-in screens stay in the main bundle: they're the first thing a signed-out visitor sees.
import { ChangePasswordScreen, DatabaseUnavailable, Login, PasswordForm } from "./pages/SignIn";

// Every page loads on first visit, so opening the dashboard doesn't download all of them.
const AccountPage = lazy(() => import("./pages/Account").then((m) => ({ default: m.AccountPage })));
const AccountsPage = lazy(() => import("./pages/Accounts").then((m) => ({ default: m.AccountsPage })));
const AuditPage = lazy(() => import("./pages/Audit").then((m) => ({ default: m.AuditPage })));
const AuthorizeDesktopPage = lazy(() => import("./pages/AuthorizeDesktop").then((m) => ({ default: m.AuthorizeDesktopPage })));
const BoardsPage = lazy(() => import("./pages/Boards").then((m) => ({ default: m.BoardsPage })));
const CodeMapsPage = lazy(() => import("./pages/CodeMaps").then((m) => ({ default: m.CodeMapsPage })));
const EnvironmentsPage = lazy(() => import("./pages/Environments").then((m) => ({ default: m.EnvironmentsPage })));
const InboxPage = lazy(() => import("./pages/Inbox").then((m) => ({ default: m.InboxPage })));
const MyUsagePage = lazy(() => import("./pages/MyUsage").then((m) => ({ default: m.MyUsagePage })));
const SettingsPage = lazy(() => import("./pages/settings/SettingsLayout").then((m) => ({ default: m.SettingsPage })));
const SetupWizard = lazy(() => import("./pages/Setup").then((m) => ({ default: m.SetupWizard })));
const SkillsPage = lazy(() => import("./pages/skills/SkillsPage").then((m) => ({ default: m.SkillsPage })));
const UsagePage = lazy(() => import("./pages/Usage").then((m) => ({ default: m.UsagePage })));
const UsersPage = lazy(() => import("./pages/Users").then((m) => ({ default: m.UsersPage })));

function userIdOf(s: SessionInfo | undefined): string | null | undefined {
  if (!s) return undefined;
  return s.state === "signed-in" ? s.user.id : null;
}

/** The route in the address bar. Old-style links (`#/settings?section=git`) are swapped for their new form first. */
function readHash(): Route {
  const r = parseRoute(window.location.hash);
  if (r.redirect) window.history.replaceState(window.history.state, "", r.redirect);
  return r.route;
}

/** While a page's code loads: the same full-screen spinner as the session check. */
function ScreenFallback() {
  return (
    <div className="min-h-screen grid place-items-center">
      <Spinner label="Loading T3 Manager" />
    </div>
  );
}

/** While a page's code loads inside the app shell: the page skeleton the pages show while their data loads. */
function PageFallback() {
  return (
    <div className="space-y-6" aria-busy="true">
      <div className="space-y-2">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <Skeleton className="h-48 rounded-[14px]" />
      <Skeleton className="h-48 rounded-[14px]" />
    </div>
  );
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
    return <ScreenFallback />;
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
      <Suspense fallback={<ScreenFallback />}>
        <SetupWizard
          session={setupSession}
          onFinished={() => setFinishedSetup(setupSession)}
          onDone={(next) => {
            setFinishedSetup(null);
            adopt(next);
          }}
        />
      </Suspense>
    );
  }
  if (s.state === "db-unavailable") return <DatabaseUnavailable error={s.error} retrying={session.isFetching} onRetry={() => session.refetch()} />;
  if (s.state === "signed-out") return <Login onDone={adopt} />;
  if (s.state !== "signed-in") return null; // setup is handled above
  const me = s.user;
  if (me.mustChangePassword) return <ChangePasswordScreen user={me} onDone={adopt} onSignOut={signOut} />;
  // After every gate above, so a signed-out person signs in first and lands back here (the hash is left alone).
  if (page === AUTHORIZE_DESKTOP) {
    return (
      <Suspense fallback={<ScreenFallback />}>
        <AuthorizeDesktopPage key={me.id} me={me} />
      </Suspense>
    );
  }
  const current: Page = navFor(me).find((n) => n.id === page)?.id ?? "envs";

  return (
    // Keyed by user, so nothing open (a pairing token, a form) carries over to someone else.
    <AppShell
      key={me.id}
      me={me}
      current={current}
      go={(p) => void go(p)}
      theme={theme}
      onChangePassword={() => setChangingPassword(true)}
      onSignOut={() => void signOut()}
      signingOut={signingOut}
    >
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
      <MeContext.Provider value={me}>
        <Suspense fallback={<PageFallback />}>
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
          {current === "audit" && <AuditPage />}
          {current === "settings" && <SettingsPage />}
        </Suspense>
      </MeContext.Provider>
    </AppShell>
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
