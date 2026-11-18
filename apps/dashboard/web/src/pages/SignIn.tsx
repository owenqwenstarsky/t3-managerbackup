import { Database, RefreshCw } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { PublicUser, SessionInfo } from "../../../server/shared/types";
import { errorMessage } from "../components/feedback";
import { Button, Card, Field, Notice, inputClass } from "../components/ui";
import { api } from "../lib/api";
import { useDocumentTitle } from "../lib/hooks";

/** A centered card with the logo: sign-in, password change, setup. */
export function AuthShell({ children, width = "max-w-sm" }: { children: ReactNode; width?: string }) {
  return (
    <div className="min-h-screen grid place-items-center p-4">
      <Card className={`w-full ${width} p-6`}>
        <div className="flex items-center gap-2 font-semibold mb-5">
          <img src="/favicon.svg" alt="" className="size-7" />
          <span className="text-lg">T3 Manager</span>
        </div>
        {children}
      </Card>
    </div>
  );
}

export function Login({ onDone }: { onDone: (s: SessionInfo) => void }) {
  useDocumentTitle("Sign in");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <AuthShell>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            onDone(await api<SessionInfo>("/login", { body: { username, password } }));
          } catch (err) {
            setError(errorMessage(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Username">
          <input autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} className={inputClass} value={username} onChange={(e) => setUsername(e.target.value)} />
        </Field>
        <Field label="Password">
          <input type="password" autoComplete="current-password" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        {error && <Notice tone="critical">{error}</Notice>}
        <Button variant="primary" className="w-full" loading={busy} disabled={!username || !password} type="submit">
          Sign in
        </Button>
        <p className="text-xs text-ink-3">Forgot your password? Ask an admin to set a temporary one.</p>
      </form>
    </AuthShell>
  );
}

/** New password form. `forced`: after signing in with a temporary password (no current password asked). */
export function PasswordForm({ forced, onDone, onCancel }: { forced: boolean; onDone: (s: SessionInfo) => void; onCancel?: () => void }) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = again !== "" && again !== password;
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (mismatch) return;
        setBusy(true);
        setError(null);
        try {
          onDone(await api<SessionInfo>("/me/password", { body: { password, ...(forced ? {} : { current }) } }));
        } catch (err) {
          setError(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      {!forced && (
        <Field label="Current password">
          <input autoFocus type="password" autoComplete="current-password" className={inputClass} value={current} onChange={(e) => setCurrent(e.target.value)} />
        </Field>
      )}
      <Field label="New password" hint="At least 8 characters.">
        <input autoFocus={forced} type="password" autoComplete="new-password" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Field label="New password again">
        <input type="password" autoComplete="new-password" className={inputClass} value={again} onChange={(e) => setAgain(e.target.value)} />
      </Field>
      {mismatch && <Notice tone="warning">The two passwords don't match.</Notice>}
      {error && <Notice tone="critical">{error}</Notice>}
      <div className="flex gap-2">
        {onCancel && (
          <Button variant="ghost" className="flex-1" type="button" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button variant="primary" className="flex-1" loading={busy} disabled={password.length < 8 || password !== again || (!forced && !current)} type="submit">
          Save password
        </Button>
      </div>
    </form>
  );
}

export function ChangePasswordScreen({ user, onDone, onSignOut }: { user: PublicUser; onDone: (s: SessionInfo) => void; onSignOut: () => void }) {
  useDocumentTitle("Choose a password");
  return (
    <AuthShell>
      <h1 className="font-semibold">Choose your password</h1>
      <p className="text-sm text-ink-3 mt-1 mb-4">
        Hi {user.displayName}. You signed in with a temporary password; pick your own to continue.
      </p>
      <PasswordForm forced onDone={onDone} />
      <button className="mt-4 text-xs text-ink-3 hover:text-ink" onClick={onSignOut}>
        Sign out
      </button>
    </AuthShell>
  );
}

export function DatabaseUnavailable({ error, retrying, onRetry }: { error: string; retrying: boolean; onRetry: () => void }) {
  useDocumentTitle("Database unreachable");
  return (
    <AuthShell width="max-w-md">
      <div className="flex items-start gap-3">
        <Database className="size-6 text-ink-3 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <h1 className="font-semibold">Can't reach the database</h1>
          <p className="text-sm text-ink-3 mt-1">T3 Manager keeps users and usage limits in Postgres. Sign-in works again as soon as it's reachable.</p>
          <pre className="mt-3 whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-2 font-mono text-xs text-ink-2">{error}</pre>
          <p className="text-xs text-ink-3 mt-3">
            Check <code className="font-mono">DATABASE_URL</code> and <code className="font-mono">POSTGRES_PASSWORD</code> in <code className="font-mono">deploy/.env</code>, and{" "}
            <code className="font-mono">docker compose logs postgres dashboard</code>.
          </p>
          <Button className="mt-4" icon={<RefreshCw className="size-4" />} loading={retrying} onClick={onRetry}>
            Try again
          </Button>
        </div>
      </div>
    </AuthShell>
  );
}
