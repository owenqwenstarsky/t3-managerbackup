import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Boxes, KeyRound, LogOut, Moon, RefreshCw, Settings as SettingsIcon, Sparkles, Sun, WifiOff } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { errorMessage, useConfirm, useToast } from "./components/feedback";
import { Button, Card, Field, IconButton, Notice, Skeleton, Spinner, cx, inputClass } from "./components/ui";
import { api } from "./lib/api";
import { buildHash, pendingNavigationBlock, splitHash, useDocumentTitle, useHashParams } from "./lib/hooks";
import { AccountsPage } from "./pages/Accounts";
import { EnvironmentsPage } from "./pages/Environments";
import { SettingsPage } from "./pages/Settings";
import { SkillsPage } from "./pages/Skills";
import { UsagePage } from "./pages/Usage";

type Page = "envs" | "accounts" | "usage" | "skills" | "settings";
const NAV: { id: Page; label: string; short: string; icon: ReactNode }[] = [
  { id: "envs", label: "Environments", short: "Envs", icon: <Boxes className="size-4" /> },
  { id: "accounts", label: "Accounts", short: "Accounts", icon: <KeyRound className="size-4" /> },
  { id: "usage", label: "Usage", short: "Usage", icon: <BarChart3 className="size-4" /> },
  { id: "skills", label: "Skills", short: "Skills", icon: <Sparkles className="size-4" /> },
  { id: "settings", label: "Settings", short: "Settings", icon: <SettingsIcon className="size-4" /> },
];

function readHash(): Page {
  const h = splitHash(window.location.hash).path.replace(/^\//, "") as Page;
  return NAV.some((n) => n.id === h) ? h : "envs";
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
  const session = useQuery({ queryKey: ["session"], queryFn: () => api<{ authenticated: boolean; authRequired: boolean }>("/session") });
  const [page, setPage] = useState<Page>(readHash);
  const [signingOut, setSigningOut] = useState(false);
  const theme = useTheme();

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
      await qc.invalidateQueries();
    } catch (e) {
      toast.error("Could not sign out", errorMessage(e));
    } finally {
      setSigningOut(false);
    }
  };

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
  if (!session.data?.authenticated) return <Login onDone={() => qc.invalidateQueries()} />;

  return (
    <div className="min-h-screen">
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
            {NAV.map((n) => {
              const active = page === n.id;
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
          {session.data.authRequired && <IconButton label="Sign out" icon={<LogOut className="size-4" />} loading={signingOut} onClick={signOut} />}
        </div>
      </header>
      <main id="main" tabIndex={-1} className="outline-none mx-auto max-w-[1440px] px-4 sm:px-6 py-6">
        {page === "envs" && <EnvironmentsPage onOpenUsage={(env) => void go("usage", { env })} />}
        {page === "accounts" && <AccountsPage />}
        {page === "usage" && <UsageWithEnv />}
        {page === "skills" && <SkillsPage />}
        {page === "settings" && <SettingsPage />}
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

function Login({ onDone }: { onDone: () => void }) {
  useDocumentTitle("Sign in");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="min-h-screen grid place-items-center p-4">
      <Card className="w-full max-w-sm p-6">
        <div className="flex items-center gap-2 font-semibold mb-5">
          <img src="/favicon.svg" alt="" className="size-7" />
          <span className="text-lg">T3 Manager</span>
        </div>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            try {
              await api("/login", { body: { password } });
              onDone();
            } catch (err) {
              setError((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label="Admin password">
            <input autoFocus type="password" autoComplete="current-password" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          {error && <Notice tone="critical">{error}</Notice>}
          <Button variant="primary" className="w-full" loading={busy} disabled={!password} type="submit">
            Sign in
          </Button>
        </form>
      </Card>
    </div>
  );
}
