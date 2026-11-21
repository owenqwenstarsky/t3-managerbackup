import { CheckCircle2, Laptop, XCircle } from "lucide-react";
import { useState } from "react";
import type { DesktopAuthorizeInput, DesktopAuthorizeResult, PublicUser } from "../../../server/shared/types";
import { errorMessage } from "../components/feedback";
import { Button, Notice } from "../components/ui";
import { api } from "../lib/api";
import { platformName } from "../lib/format";
import { buildHash, splitHash, useDocumentTitle } from "../lib/hooks";
import { AuthShell } from "./SignIn";

// The hash route the desktop app opens (`#authorize-desktop?redirect_uri=…&state=…`) lives with the other routes.
export { AUTHORIZE_DESKTOP } from "../lib/nav";

/** Only the app's own loopback listener may receive the code. */
export function isLoopbackCallback(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  return (
    u.protocol === "http:" &&
    (u.hostname === "127.0.0.1" || u.hostname === "[::1]") &&
    u.port !== "" &&
    !u.username &&
    !u.password &&
    u.pathname === "/t3m/callback"
  );
}

type Request = Omit<DesktopAuthorizeInput, "deny">;

/** Reads the request from the hash, or null when something the server needs is missing or malformed. */
export function readAuthorizeRequest(hash: string): Request | null {
  const p = splitHash(hash).params;
  const redirectUri = p.get("redirect_uri") ?? "";
  const state = p.get("state") ?? "";
  const codeChallenge = p.get("code_challenge") ?? "";
  if (!isLoopbackCallback(redirectUri) || !state || !codeChallenge || p.get("code_challenge_method") !== "S256") return null;
  return {
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod: "S256",
    deviceName: p.get("device") ?? "",
    platform: p.get("platform") ?? "",
    appVersion: p.get("version") ?? "",
  };
}

/** Asks the signed-in user to let the T3 Manager desktop app act for them. Shown instead of the app chrome. */
export function AuthorizeDesktopPage({ me }: { me: PublicUser }) {
  useDocumentTitle("Authorize desktop app");
  const [req] = useState(() => readAuthorizeRequest(window.location.hash));
  const [busy, setBusy] = useState<"allow" | "deny" | "signout" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"allowed" | "denied" | null>(null);

  const decide = async (deny: boolean) => {
    if (!req) return;
    setBusy(deny ? "deny" : "allow");
    setError(null);
    try {
      const res = await api<DesktopAuthorizeResult>("/desktop/authorize", { body: deny ? { ...req, deny: true } : req });
      setDone(deny ? "denied" : "allowed");
      window.location.href = res.redirect;
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const signOut = async () => {
    setBusy("signout");
    try {
      await api("/logout", { method: "POST" });
    } catch {
      // Reload anyway: the session query shows whatever state we're really in.
    }
    // The hash survives the reload, so they come back here after signing in.
    window.location.reload();
  };

  const toDashboard = (
    <a href={buildHash("envs")} className="text-sm text-accent hover:underline">
      Go to dashboard
    </a>
  );

  if (done) {
    return (
      <AuthShell width="max-w-md">
        <div className="flex items-start gap-3">
          {done === "allowed" ? <CheckCircle2 className="size-6 shrink-0 mt-0.5" style={{ color: "var(--good)" }} /> : <XCircle className="size-6 shrink-0 mt-0.5 text-ink-3" />}
          <div className="min-w-0">
            <h1 className="font-semibold">{done === "allowed" ? "Desktop app signed in" : "Sign-in cancelled"}</h1>
            <p className="text-sm text-ink-3 mt-1">
              {done === "allowed" ? "Done — return to the T3 Manager app. You can close this tab." : "Cancelled. You can close this tab."}
            </p>
            <div className="mt-4">{toDashboard}</div>
          </div>
        </div>
      </AuthShell>
    );
  }

  if (!req) {
    return (
      <AuthShell width="max-w-md">
        <h1 className="font-semibold">Can't sign in the desktop app</h1>
        <div className="mt-3">
          <Notice tone="critical">This sign-in link is incomplete or invalid. Start the sign-in again from the app.</Notice>
        </div>
        <div className="mt-4">{toDashboard}</div>
      </AuthShell>
    );
  }

  const admin = me.role === "admin";
  const envCount = me.envs.length;
  return (
    <AuthShell width="max-w-md">
      <h1 className="font-semibold">Sign in to the T3 Manager desktop app?</h1>
      <div className="mt-4 flex items-center gap-3 rounded-xl border border-line bg-surface-2 p-3">
        <div className="rounded-lg bg-accent-wash p-2 text-accent">
          <Laptop className="size-5" />
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-ink">{req.deviceName || "Unnamed device"}</div>
          <div className="text-xs text-ink-3">
            {platformName(req.platform)}
            {req.appVersion && ` · version ${req.appVersion}`}
          </div>
        </div>
      </div>
      <p className="mt-4 text-sm text-ink-2">
        {admin
          ? "It will see every environment, and can pair with and start them."
          : `It will see your environments (${envCount}), and can pair with and start them.`}
      </p>
      <p className="mt-3 text-[13px] text-ink-3">
        Signed in as <span className="text-ink-2 font-medium">{me.displayName}</span> (@{me.username}).{" "}
        <button type="button" className="text-accent hover:underline disabled:opacity-50" disabled={busy !== null} onClick={() => void signOut()}>
          Not you? Sign out
        </button>
      </p>
      {error && (
        <div className="mt-4">
          <Notice tone="critical">{error}</Notice>
        </div>
      )}
      <div className="mt-5 flex gap-2">
        <Button variant="ghost" className="flex-1" loading={busy === "deny"} disabled={busy !== null} onClick={() => void decide(true)}>
          Cancel
        </Button>
        <Button variant="primary" className="flex-1" autoFocus loading={busy === "allow"} disabled={busy !== null} onClick={() => void decide(false)}>
          Authorize
        </Button>
      </div>
      <p className="mt-4 text-xs text-ink-3">Only authorize if you just started signing in from the desktop app. You can sign it out any time from Account.</p>
    </AuthShell>
  );
}
