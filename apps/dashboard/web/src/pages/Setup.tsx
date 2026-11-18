import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Check, Gauge, KeyRound, ShieldCheck, Users } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { CreatedUser, SessionInfo, SetupInfo, UsageGuide } from "../../../server/shared/types";
import { errorMessage } from "../components/feedback";
import { Button, CopyButton, Field, Notice, Segmented, Skeleton, Toggle, cx, inputClass } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { usd } from "../lib/format";
import { useDocumentTitle } from "../lib/hooks";
import { AuthShell } from "./SignIn";

/**
 * First-run setup, and the upgrade from the single shared password: verify,
 * create the first admin, give existing environments to users, then show the
 * temporary passwords once. Nothing is saved until Finish; the answers (never
 * passwords) are kept in this tab so a reload picks up where it left off.
 */

type StepId = "verify" | "admin" | "envs" | "limits" | "review" | "done";

export interface OwnerGroup {
  /** The old free-text owner ("" for none). */
  owner: string;
  envs: string[];
  to: "admin" | "new";
  username: string;
  displayName: string;
}

interface Draft {
  admin: { username: string; displayName: string };
  groups: OwnerGroup[];
  /** Dollars as typed; "" = no limit for that window. */
  limits?: { enabled: boolean; fiveHour: string; weekly: string };
}

const NO_LIMITS = { enabled: false, fiveHour: "", weekly: "" };
/** "" → null; a bad number → undefined. */
function dollars(v: string): number | null | undefined {
  const t = v.trim().replace(/^\$/, "");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 1e6 ? n : undefined;
}

const DRAFT_KEY = "t3m-setup-draft";

function loadDraft(): Draft | null {
  try {
    return JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? "null") as Draft | null;
  } catch {
    return null;
  }
}
function saveDraft(d: Draft | null): void {
  try {
    if (d) sessionStorage.setItem(DRAFT_KEY, JSON.stringify(d));
    else sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // storage unavailable
  }
}

/** A username from free text, matching the server's usernameFrom(). */
export function usernameFrom(text: string): string {
  const base = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/@.*$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, 32);
  return base.length >= 2 ? base : `user-${base || "x"}`.slice(0, 32);
}

/** Groups environments by their old owner: one new user per owner, the admin for those with none. */
export function groupByOwner(envs: SetupInfo["envs"]): OwnerGroup[] {
  const groups = new Map<string, OwnerGroup>();
  for (const e of envs) {
    const owner = e.owner?.trim() ?? "";
    const key = owner.toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { owner, envs: [], to: owner ? "new" : "admin", username: owner ? usernameFrom(owner) : "", displayName: owner };
      groups.set(key, g);
    }
    g.envs.push(e.name);
  }
  return [...groups.values()].sort((a, b) => (a.owner === "" ? 1 : b.owner === "" ? -1 : a.owner.localeCompare(b.owner)));
}

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;

export function SetupWizard({
  session,
  onFinished,
  onDone,
}: {
  session: Extract<SessionInfo, { state: "setup" }>;
  /** Setup is committed (the browser is now signed in); the passwords are still on screen. */
  onFinished: () => void;
  onDone: (s: SessionInfo) => void;
}) {
  useDocumentTitle("Set up T3 Manager");
  const upgrade = session.kind === "upgrade";
  const [verified, setVerified] = useState(session.verified);
  const info = useQuery({ queryKey: ["setup-info"], queryFn: () => api<SetupInfo>("/setup/info"), enabled: verified, staleTime: Infinity });
  const [draft, setDraft] = useState<Draft | null>(loadDraft);
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [step, setStep] = useState<StepId>(verified ? "admin" : "verify");
  const [result, setResult] = useState<{ session: SessionInfo; created: CreatedUser[] } | null>(null);
  /** Where to continue after verifying again (the setup cookie lasts two hours). */
  const [resume, setResume] = useState<StepId | null>(null);

  // Start a draft from the instance once we can read it.
  useEffect(() => {
    if (!info.data || draft) return;
    setDraft({ admin: { username: "", displayName: "" }, groups: groupByOwner(info.data.envs) });
  }, [info.data, draft]);
  useEffect(() => {
    if (step !== "done") saveDraft(draft);
  }, [draft, step]);

  const hasEnvs = (info.data?.envs.length ?? 0) > 0;
  const steps: { id: StepId; label: string }[] = [
    { id: "verify", label: "Verify" },
    { id: "admin", label: "Your account" },
    ...(hasEnvs ? [{ id: "envs" as const, label: "Environments" }] : []),
    { id: "limits", label: "Usage limits" },
    { id: "review", label: "Review" },
    { id: "done", label: "Done" },
  ];
  const index = steps.findIndex((s) => s.id === step);
  const next = () => setStep(steps[Math.min(index + 1, steps.length - 1)].id);
  const back = () => setStep(steps[Math.max(index - 1, 1)].id);

  return (
    <AuthShell width="max-w-2xl">
      <h1 className="text-lg font-semibold">{upgrade ? "Move T3 Manager to user accounts" : "Set up T3 Manager"}</h1>
      <p className="text-sm text-ink-3 mt-1">
        {upgrade
          ? "T3 Manager now has user accounts instead of one shared password. Create your admin account and decide who each environment belongs to."
          : "Create the first admin account. You can add users afterwards."}
      </p>
      <ol className="mt-5 mb-6 flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label="Setup steps">
        {steps.map((s, i) => (
          <li key={s.id} aria-current={s.id === step ? "step" : undefined} className={cx("inline-flex items-center gap-1.5", i === index ? "text-ink font-medium" : "text-ink-3")}>
            <span className={cx("grid size-5 place-items-center rounded-full border text-[11px]", i < index ? "border-accent bg-accent text-accent-ink" : i === index ? "border-accent text-accent" : "border-line")}>
              {i < index ? <Check className="size-3" /> : i + 1}
            </span>
            {s.label}
          </li>
        ))}
      </ol>

      {step === "verify" && (
        <VerifyStep
          upgrade={upgrade}
          expired={resume !== null}
          onVerified={() => {
            setVerified(true);
            setStep(resume ?? "admin");
            setResume(null);
          }}
        />
      )}

      {step !== "verify" && step !== "done" && (!draft || info.isLoading) && (
        <div className="space-y-3">
          <Skeleton className="h-9" />
          <Skeleton className="h-9" />
          {info.error && <Notice tone="critical">{errorMessage(info.error)}</Notice>}
        </div>
      )}

      {step === "admin" && draft && (
        <AdminStep
          draft={draft}
          setDraft={setDraft}
          password={password}
          setPassword={setPassword}
          password2={password2}
          setPassword2={setPassword2}
          onNext={next}
        />
      )}

      {step === "envs" && draft && <EnvsStep draft={draft} setDraft={setDraft} onBack={back} onNext={next} />}

      {step === "limits" && draft && <LimitsStep draft={draft} setDraft={setDraft} onBack={back} onNext={next} />}

      {step === "review" && draft && (
        <ReviewStep
          draft={draft}
          password={password}
          legacyPassword={!!info.data?.legacyPassword}
          onBack={back}
          onEditAccount={() => setStep("admin")}
          onUnverified={() => {
            setVerified(false);
            setResume("review");
            setStep("verify");
          }}
          onDone={(r) => {
            saveDraft(null);
            setResult(r);
            setStep("done");
            onFinished();
          }}
        />
      )}

      {step === "done" && result && <DoneStep result={result} legacyPassword={!!info.data?.legacyPassword} onOpen={() => onDone(result.session)} />}
    </AuthShell>
  );
}

function StepNav({ onBack, next }: { onBack?: () => void; next: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 pt-2">
      {onBack ? (
        <Button variant="ghost" type="button" icon={<ArrowLeft className="size-4" />} onClick={onBack}>
          Back
        </Button>
      ) : (
        <span />
      )}
      {next}
    </div>
  );
}

function VerifyStep({ upgrade, expired, onVerified }: { upgrade: boolean; expired: boolean; onVerified: () => void }) {
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api("/setup/verify", { body: { secret } });
          onVerified();
        } catch (err) {
          setError(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      {expired && <Notice tone="info">Setup was left open for a while, so enter this again to finish. Your answers so far are kept.</Notice>}
      <div className="flex items-start gap-3 rounded-lg bg-surface-2 p-3 text-[13px]">
        <ShieldCheck className="size-5 shrink-0 text-accent" />
        <div>
          {upgrade ? (
            <>
              Enter the <strong>current admin password</strong> (<code className="font-mono text-xs">ADMIN_PASSWORD</code> in <code className="font-mono text-xs">deploy/.env</code>), or
              the setup code from the dashboard's log.
            </>
          ) : (
            <>Enter the setup code from the dashboard's log. It proves you run this server.</>
          )}
          <div className="mt-1.5 font-mono text-xs text-ink-3">docker compose logs dashboard | grep -A2 "needs setting up"</div>
        </div>
      </div>
      <Field label={upgrade ? "Admin password or setup code" : "Setup code"}>
        <input
          autoFocus
          type={upgrade ? "password" : "text"}
          autoComplete="off"
          spellCheck={false}
          className={inputClass}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={upgrade ? "" : "ABCD-EFGH-IJKL"}
        />
      </Field>
      {error && <Notice tone="critical">{error}</Notice>}
      <StepNav
        next={
          <Button variant="primary" type="submit" loading={busy} disabled={!secret.trim()} icon={<ArrowRight className="size-4" />}>
            Continue
          </Button>
        }
      />
    </form>
  );
}

function AdminStep({
  draft,
  setDraft,
  password,
  setPassword,
  password2,
  setPassword2,
  onNext,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  password: string;
  setPassword: (v: string) => void;
  password2: string;
  setPassword2: (v: string) => void;
  onNext: () => void;
}) {
  const { username, displayName } = draft.admin;
  const set = (patch: Partial<Draft["admin"]>) => setDraft({ ...draft, admin: { ...draft.admin, ...patch } });
  const badName = username !== "" && !USERNAME_RE.test(username);
  const mismatch = password2 !== "" && password !== password2;
  const ok = USERNAME_RE.test(username) && displayName.trim() !== "" && password.length >= 8 && password === password2;
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onNext();
      }}
    >
      <div className="grid sm:grid-cols-2 gap-4">
        <Field label="Your name" hint="Shown on environment cards and in git commits ({owner}).">
          <input autoFocus className={inputClass} value={displayName} onChange={(e) => set({ displayName: e.target.value })} placeholder="Alice Example" maxLength={80} />
        </Field>
        <Field label="Username" hint="Lowercase letters, digits, dots, dashes, underscores.">
          <input
            className={inputClass}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            onChange={(e) => set({ username: e.target.value.toLowerCase() })}
            onFocus={() => !username && displayName && set({ username: usernameFrom(displayName) })}
            placeholder="alice"
            maxLength={32}
          />
        </Field>
        <Field label="Password" hint="At least 8 characters.">
          <input type="password" autoComplete="new-password" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="Password again">
          <input type="password" autoComplete="new-password" className={inputClass} value={password2} onChange={(e) => setPassword2(e.target.value)} />
        </Field>
      </div>
      {badName && <Notice tone="warning">Usernames are 2–32 characters: lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit.</Notice>}
      {mismatch && <Notice tone="warning">The two passwords don't match.</Notice>}
      <StepNav
        next={
          <Button variant="primary" type="submit" disabled={!ok} icon={<ArrowRight className="size-4" />}>
            Continue
          </Button>
        }
      />
    </form>
  );
}

function EnvsStep({ draft, setDraft, onBack, onNext }: { draft: Draft; setDraft: (d: Draft) => void; onBack: () => void; onNext: () => void }) {
  const setGroup = (i: number, patch: Partial<OwnerGroup>) => setDraft({ ...draft, groups: draft.groups.map((g, j) => (j === i ? { ...g, ...patch } : g)) });
  const invalid = draft.groups.some((g) => g.to === "new" && (!USERNAME_RE.test(g.username) || !g.displayName.trim() || g.username === draft.admin.username));
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-2">
        Each environment gets an owner. Owners see their environments, can start, stop and pair them, and their usage counts toward their limits. Grouped by the "Who is it for?" text
        each environment had. Two groups with the same username become one user.
      </p>
      <ul className="space-y-3">
        {draft.groups.map((g, i) => (
          <li key={g.owner || "(none)"} className="rounded-lg border border-line p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[13px] font-medium">{g.owner ? `“${g.owner}”` : "No owner set"}</div>
                <div className="text-xs text-ink-3 font-mono break-words">{g.envs.join(", ")}</div>
              </div>
              <Segmented
                label={`Owner of ${g.envs.join(", ")}`}
                value={g.to}
                onChange={(to) => setGroup(i, { to, username: g.username || usernameFrom(g.owner || g.envs[0]), displayName: g.displayName || g.owner || g.envs[0] })}
                options={[
                  { value: "admin", label: "Me" },
                  { value: "new", label: "New user" },
                ]}
              />
            </div>
            {g.to === "new" && (
              <div className="mt-3 grid sm:grid-cols-2 gap-3">
                <Field label="Name">
                  <input className={inputClass} value={g.displayName} onChange={(e) => setGroup(i, { displayName: e.target.value })} maxLength={80} />
                </Field>
                <Field label="Username" hint={g.username === draft.admin.username ? "That's your username: choose Me instead." : undefined}>
                  <input
                    className={cx(inputClass, g.username && !USERNAME_RE.test(g.username) && "border-critical")}
                    autoCapitalize="none"
                    spellCheck={false}
                    value={g.username}
                    onChange={(e) => setGroup(i, { username: e.target.value.toLowerCase() })}
                    maxLength={32}
                  />
                </Field>
              </div>
            )}
          </li>
        ))}
      </ul>
      <StepNav
        onBack={onBack}
        next={
          <Button variant="primary" disabled={invalid} icon={<ArrowRight className="size-4" />} onClick={onNext}>
            Continue
          </Button>
        }
      />
    </div>
  );
}

function limitsSummary(l: NonNullable<Draft["limits"]>): string {
  if (!l.enabled) return "None yet (set them later on the Users page)";
  const f = dollars(l.fiveHour);
  const w = dollars(l.weekly);
  const part = (v: number | null | undefined, name: string) => (v === null || v === undefined ? `no ${name} limit` : `${usd(v)} per ${name === "5-hour" ? "5 hours" : "week"}`);
  return `${part(f, "5-hour")}, ${part(w, "weekly")}`;
}

function LimitsStep({ draft, setDraft, onBack, onNext }: { draft: Draft; setDraft: (d: Draft) => void; onBack: () => void; onNext: () => void }) {
  const l = draft.limits ?? NO_LIMITS;
  const set = (patch: Partial<typeof l>) => setDraft({ ...draft, limits: { ...l, ...patch } });
  const guide = useQuery({ queryKey: ["setup-usage-guide"], queryFn: () => api<UsageGuide>("/setup/usage-guide"), staleTime: 60_000 });
  // Spend per proposed user (environments grouped the way step 3 assigns them).
  const perUser = new Map<string, { name: string; week: number; fiveHours: number }>();
  for (const g of draft.groups) {
    const key = g.to === "admin" ? `admin:${draft.admin.username}` : g.username;
    const name = g.to === "admin" ? `${draft.admin.displayName || "You"} (admin, not limited)` : g.displayName || g.username;
    const row = perUser.get(key) ?? { name, week: 0, fiveHours: 0 };
    for (const env of g.envs) {
      const e = guide.data?.envs.find((x) => x.env === env);
      row.week += e?.last7dMicros ?? 0;
      row.fiveHours += e?.last5hMicros ?? 0;
    }
    perUser.set(key, row);
  }
  const bad = l.enabled && (dollars(l.fiveHour) === undefined || dollars(l.weekly) === undefined);
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-lg bg-surface-2 p-3 text-[13px]">
        <Gauge className="size-5 shrink-0 text-accent" />
        <div>
          Like a Claude or ChatGPT subscription: each user gets a <strong>5-hour session</strong> and a <strong>weekly</strong> budget, both starting at their first
          request. When either runs out, their environments pause until it resets. Users see a percentage; you set dollars, priced with Settings → Pricing. Admins can
          reset anyone's limits, or give someone different ones.
        </div>
      </div>
      <Toggle checked={l.enabled} onChange={(enabled) => set({ enabled })} label="Limit users' usage" />
      {l.enabled && (
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="5-hour limit (USD)" hint="Empty: no 5-hour limit.">
            <input inputMode="decimal" className={inputClass} value={l.fiveHour} onChange={(e) => set({ fiveHour: e.target.value })} placeholder="e.g. 20" />
          </Field>
          <Field label="Weekly limit (USD)" hint="Empty: no weekly limit.">
            <input inputMode="decimal" className={inputClass} value={l.weekly} onChange={(e) => set({ weekly: e.target.value })} placeholder="e.g. 150" />
          </Field>
        </div>
      )}
      {bad && <Notice tone="warning">Enter amounts in dollars, like 20 or 12.50.</Notice>}
      <div>
        <h2 className="text-[13px] font-medium mb-2">What people spent recently</h2>
        {guide.isLoading ? (
          <Skeleton className="h-16" />
        ) : guide.data?.error ? (
          <p className="text-xs text-ink-3">Not available: {guide.data.error}</p>
        ) : (
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-left text-xs text-ink-3">
                <th className="py-1 font-medium">User</th>
                <th className="py-1 font-medium text-right">Last 5 hours</th>
                <th className="py-1 font-medium text-right">Last 7 days</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {[...perUser.values()].map((r) => (
                <tr key={r.name}>
                  <td className="py-1.5">{r.name}</td>
                  <td className="py-1.5 text-right tabular">{usd(r.fiveHours / 1e6)}</td>
                  <td className="py-1.5 text-right tabular">{usd(r.week / 1e6)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <StepNav
        onBack={onBack}
        next={
          <Button variant="primary" disabled={bad} icon={<ArrowRight className="size-4" />} onClick={onNext}>
            Continue
          </Button>
        }
      />
    </div>
  );
}

function ReviewStep({
  draft,
  password,
  legacyPassword,
  onBack,
  onEditAccount,
  onUnverified,
  onDone,
}: {
  draft: Draft;
  password: string;
  legacyPassword: boolean;
  onBack: () => void;
  onEditAccount: () => void;
  onUnverified: () => void;
  onDone: (r: { session: SessionInfo; created: CreatedUser[] }) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newUsers = useMemo(() => {
    const m = new Map<string, { displayName: string; envs: string[] }>();
    for (const g of draft.groups.filter((x) => x.to === "new")) {
      const u = m.get(g.username) ?? { displayName: g.displayName, envs: [] };
      u.envs.push(...g.envs);
      m.set(g.username, u);
    }
    return [...m.entries()];
  }, [draft.groups]);
  const mine = draft.groups.filter((g) => g.to === "admin").flatMap((g) => g.envs);
  // A reload loses the password (it's never stored): ask for it again.
  if (!password) {
    return (
      <div className="space-y-4">
        <Notice tone="info">The page was reloaded, so your password needs entering again.</Notice>
        <Button onClick={onEditAccount}>Back to your account</Button>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <dl className="rounded-lg border border-line divide-y divide-line text-[13px]">
        <div className="flex gap-3 p-3">
          <dt className="w-32 shrink-0 text-ink-3">Admin</dt>
          <dd>
            {draft.admin.displayName} <span className="text-ink-3">({draft.admin.username})</span>
            {mine.length > 0 && <div className="text-xs text-ink-3 font-mono mt-0.5">{mine.join(", ")}</div>}
          </dd>
        </div>
        <div className="flex gap-3 p-3">
          <dt className="w-32 shrink-0 text-ink-3">Usage limits</dt>
          <dd>{limitsSummary(draft.limits ?? NO_LIMITS)}</dd>
        </div>
        {newUsers.map(([username, u]) => (
          <div key={username} className="flex gap-3 p-3">
            <dt className="w-32 shrink-0 text-ink-3">New user</dt>
            <dd>
              {u.displayName} <span className="text-ink-3">({username})</span>
              <div className="text-xs text-ink-3 font-mono mt-0.5">{u.envs.join(", ")}</div>
            </dd>
          </div>
        ))}
      </dl>
      {newUsers.length > 0 && <p className="text-xs text-ink-3">New users get a temporary password, shown on the next step. They choose their own when they first sign in.</p>}
      {legacyPassword && <p className="text-xs text-ink-3">After this, the old shared password no longer signs anyone in.</p>}
      {error && <Notice tone="critical">{error}</Notice>}
      <StepNav
        onBack={onBack}
        next={
          <Button
            variant="primary"
            loading={busy}
            icon={<Check className="size-4" />}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                const r = await api<{ session: SessionInfo; created: CreatedUser[] }>("/setup/complete", {
                  body: {
                    admin: { ...draft.admin, password },
                    assignments: draft.groups.flatMap((g) =>
                      g.envs.map((env) => ({ env, to: g.to === "admin" ? { kind: "admin" } : { kind: "new", username: g.username, displayName: g.displayName.trim() } })),
                    ),
                    limits: (() => {
                      const l = draft.limits ?? NO_LIMITS;
                      return { enabled: l.enabled, fiveHourUsd: l.enabled ? (dollars(l.fiveHour) ?? null) : null, weeklyUsd: l.enabled ? (dollars(l.weekly) ?? null) : null };
                    })(),
                  },
                });
                onDone(r);
              } catch (err) {
                if (err instanceof ApiError && err.code === "setup_unverified") return onUnverified();
                setError(errorMessage(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Finish setup
          </Button>
        }
      />
    </div>
  );
}

function DoneStep({ result, legacyPassword, onOpen }: { result: { created: CreatedUser[] }; legacyPassword: boolean; onOpen: () => void }) {
  const all = result.created.map((c) => `${c.user.username}\t${c.temporaryPassword}`).join("\n");
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-[15px] font-medium">
        <Check className="size-5 text-good-ink" /> T3 Manager is set up.
      </div>
      {result.created.length > 0 && (
        <div>
          <div className="flex items-center justify-between gap-2 mb-2">
            <h2 className="text-[13px] font-medium inline-flex items-center gap-1.5">
              <Users className="size-4" /> Temporary passwords
            </h2>
            <CopyButton text={all} label="Copy all" />
          </div>
          <Notice tone="warning">These are shown only once. Send each person theirs; they choose a new password when they first sign in.</Notice>
          <ul className="mt-2 rounded-lg border border-line divide-y divide-line">
            {result.created.map((c) => (
              <li key={c.user.id} className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-[13px]">
                <span>
                  {c.user.displayName} <span className="text-ink-3">({c.user.username})</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <code className="font-mono text-xs rounded bg-surface-2 px-1.5 py-0.5">{c.temporaryPassword}</code>
                  <CopyButton text={c.temporaryPassword} label={`Copy ${c.user.username}'s password`} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {legacyPassword && (
        <div className="flex items-start gap-2 text-xs text-ink-3">
          <KeyRound className="size-4 shrink-0" />
          <span>
            <code className="font-mono">ADMIN_PASSWORD</code> isn't used any more: you can remove it from <code className="font-mono">deploy/.env</code>. If you lose your password, run{" "}
            <code className="font-mono">docker compose exec dashboard node dist/server/cli.js reset-admin &lt;username&gt;</code>.
          </span>
        </div>
      )}
      <StepNav
        next={
          <Button variant="primary" icon={<ArrowRight className="size-4" />} onClick={onOpen}>
            Open T3 Manager
          </Button>
        }
      />
    </div>
  );
}
