import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  FlaskConical,
  Gauge,
  History,
  KeyRound,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Snowflake,
  TimerReset,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isCoolingDown, resetCredits, splitWindows, type LimitView } from "../../../server/shared/limits";
import type { Account, AccountLimits, LimitsResponse, OAuthStart, OAuthStatus } from "../../../server/shared/types";
import { Sparkline } from "../components/charts";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import {
  Button,
  CopyButton,
  EmptyState,
  Menu,
  Modal,
  Notice,
  PageHeader,
  RelativeTime,
  SectionTitle,
  Select,
  Skeleton,
  Spinner,
  StatusBadge,
  Toggle,
  Tooltip,
  UpdatedAt,
  cx,
  inputClass,
  type Tone,
} from "../components/ui";
import { api } from "../lib/api";
import { ago, num } from "../lib/format";
import { useDocumentTitle, useNow } from "../lib/hooks";

type Provider = OAuthStart["provider"];
const PROVIDERS: { id: Provider; name: string; blurb: string; needs: string; match: (p: string) => boolean }[] = [
  {
    id: "claude",
    name: "Claude",
    blurb: "Claude Pro / Max subscriptions, used by Claude Code",
    needs: "Claude Code in your environments needs at least one.",
    match: (p) => p === "claude" || p === "anthropic",
  },
  {
    id: "codex",
    name: "ChatGPT",
    blurb: "ChatGPT Plus / Pro / Team subscriptions, used by Codex",
    needs: "Codex in your environments needs at least one.",
    match: (p) => p === "codex" || p.startsWith("codex"),
  },
  {
    id: "antigravity",
    name: "Google Antigravity",
    blurb: "Google AI Pro / Ultra subscriptions, used by Gemini CLI",
    needs: "Gemini CLI in your environments needs at least one.",
    match: (p) => p === "antigravity",
  },
];
const providerInfo = (id: Provider) => PROVIDERS.find((p) => p.id === id)!;

const isCodex = (a: Account) => providerInfo("codex").match(a.provider);
/** ChatGPT and Claude both hand out banked usage-limit resets; only ChatGPT's can be redeemed from here. */
const hasBankedResets = (a: Account) => isCodex(a) || providerInfo("claude").match(a.provider);

function accountState(a: Account, l: AccountLimits | undefined, now: number): { tone: Tone; label: string } {
  if (a.disabled) return { tone: "neutral", label: "Disabled" };
  if (a.requiresSignIn) return { tone: "critical", label: "Sign in again" };
  if (a.quotaBlocked || l?.limit_reached) return { tone: "warning", label: "Usage limit reached" };
  if (isCoolingDown(a, now)) return { tone: "serious", label: "Cooling down" };
  if (a.status === "error") return { tone: "critical", label: "Error" };
  return { tone: "good", label: "Active" };
}

interface WindowRow {
  value: string;
  windows: Record<string, { total: number; requests: number }>;
}

const ROUTING_OPTIONS = [
  { value: "round-robin", label: "Spread load (round-robin)" },
  { value: "weighted-round-robin", label: "Spread by remaining limit (weighted)" },
  { value: "fill-first", label: "Use one until its limit (fill-first)" },
];

export function AccountsPage() {
  useDocumentTitle("Accounts");
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const accounts = useQuery({ queryKey: ["accounts"], queryFn: () => api<Account[]>("/accounts"), refetchInterval: 10_000 });
  const windows = useQuery({ queryKey: ["windows", "account"], queryFn: () => api<{ rows: WindowRow[] }>("/usage/windows?dim=account"), refetchInterval: 30_000 });
  const routing = useQuery({ queryKey: ["routing"], queryFn: () => api<{ strategy?: string }>("/routing") });
  const byAccount = useMemo(() => new Map((windows.data?.rows ?? []).map((r) => [r.value, r.windows])), [windows.data]);
  // The proxy caches each account's live limits for 5 minutes, so polling here is cheap.
  const limits = useQuery({ queryKey: ["limits"], queryFn: () => api<LimitsResponse>("/accounts/limits"), refetchInterval: 60_000 });
  const limitsById = useMemo(() => new Map((limits.data?.accounts ?? []).map((l) => [l.auth_id, l])), [limits.data]);
  const mergeLimits = (fresh: AccountLimits[]) =>
    qc.setQueryData<LimitsResponse>(["limits"], (old) => {
      if (!old) return { accounts: fresh, ttl_seconds: 300 };
      const next = new Map(old.accounts.map((l) => [l.auth_id, l]));
      for (const l of fresh) next.set(l.auth_id, l);
      return { ...old, accounts: [...next.values()] };
    });
  const now = useNow(30_000);
  const [adding, setAdding] = useState<Provider | null>(null);
  const [removing, setRemoving] = useState<Account | null>(null);
  const label = (a: Account) => a.email || a.label || a.name;

  const invalidate = () => qc.invalidateQueries({ queryKey: ["accounts"] });

  const refreshLimits = useMutation({
    mutationFn: (a: Account) => api<LimitsResponse>("/accounts/limits/refresh", { body: { id: a.id } }),
    onSuccess: (res, a) => {
      mergeLimits(res.accounts);
      const err = res.accounts.find((l) => l.auth_id === a.id)?.error;
      if (err) toast.warning(`Live limit check failed for ${label(a)}`, err);
    },
    onError: (e, a) => toast.error(`Could not check limits for ${label(a)}`, errorMessage(e)),
  });
  const toggle = useMutation({
    mutationFn: (a: Account) => api(`/accounts/${encodeURIComponent(a.name)}/disabled`, { body: { disabled: !a.disabled } }),
    onSuccess: (_, a) => toast.success(a.disabled ? `${label(a)} enabled` : `${label(a)} disabled`, a.disabled ? undefined : "It no longer serves requests until you turn it back on."),
    onError: (e, a) => toast.error(`Could not ${a.disabled ? "enable" : "disable"} ${label(a)}`, errorMessage(e)),
    onSettled: invalidate,
  });
  const refresh = useMutation({
    mutationFn: (a: Account) => api(`/accounts/${encodeURIComponent(a.name)}/refresh`, { method: "POST" }),
    onSuccess: (_, a) => toast.success(`Sign-in refreshed for ${label(a)}`),
    onError: (e, a) => toast.error(`Could not refresh the sign-in for ${label(a)}`, errorMessage(e)),
    onSettled: invalidate,
  });
  const verify = useMutation({
    mutationFn: (a: Account) => api(`/accounts/${encodeURIComponent(a.name)}/verify`, { method: "POST" }),
    onSuccess: (_, a) => toast.success("Test request answered", `${label(a)} answered a one-token request.`),
    onError: (e, a) => toast.error(`Test request failed for ${label(a)}`, errorMessage(e)),
    onSettled: invalidate,
  });
  const clearCooldown = useMutation({
    mutationFn: (a: Account) => api(`/accounts/${encodeURIComponent(a.name)}/cooldown/reset`, { method: "POST" }),
    onSuccess: (_, a) => toast.success(`Cooldown cleared for ${label(a)}`, "The proxy will try it again on the next request."),
    onError: (e, a) => toast.error(`Could not clear the cooldown for ${label(a)}`, errorMessage(e)),
    onSettled: invalidate,
  });
  const resetCooldowns = useMutation({
    mutationFn: () => api<{ reset: number; failed: { name: string; error: string }[] }>("/accounts/cooldowns/reset", { method: "POST" }),
    onSuccess: (r) => {
      if (r.failed.length) {
        toast.warning(
          `Cleared cooldowns on ${r.reset} of ${r.reset + r.failed.length} accounts`,
          r.failed.map((f) => `${f.name}: ${f.error}`).join("\n"),
        );
      } else {
        toast.success(r.reset === 1 ? "Cleared the cooldown on 1 account" : `Cleared cooldowns on ${r.reset} accounts`);
      }
    },
    onError: (e) => toast.error("Could not reset cooldowns", errorMessage(e)),
    onSettled: invalidate,
  });
  const useReset = useMutation({
    mutationFn: (a: Account) => api<AccountLimits>(`/accounts/${encodeURIComponent(a.name)}/reset-credit`, { method: "POST" }),
    onSuccess: (fresh, a) => {
      if (fresh?.auth_id) mergeLimits([fresh]);
      const left = fresh?.reset_credits?.available;
      toast.success(`Usage limits reset for ${label(a)}`, left !== undefined ? `${left} banked reset${left === 1 ? "" : "s"} left.` : undefined);
      qc.invalidateQueries({ queryKey: ["limits"] });
    },
    onError: (e, a) => toast.error(`Could not use a banked reset for ${label(a)}`, errorMessage(e)),
    onSettled: invalidate,
  });
  const setStrategy = useMutation({
    mutationFn: (strategy: string) => api("/routing", { method: "PUT", body: { strategy } }),
    onSuccess: (_, s) => toast.success("Routing updated", ROUTING_OPTIONS.find((o) => o.value === s)?.label),
    onError: (e) => toast.error("Could not change routing", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["routing"] }),
  });

  const askToggle = async (a: Account) => {
    if (!a.disabled) {
      const ok = await confirm({
        title: `Disable ${label(a)}?`,
        body: "The proxy stops sending requests to this account until you enable it again. Its sign-in is kept.",
        confirmLabel: "Disable account",
        danger: true,
      });
      if (!ok) return;
    }
    toggle.mutate(a);
  };

  const askResetAll = async () => {
    const cooling = list.filter((a) => isCoolingDown(a, Date.now()));
    const ok = await confirm({
      title: "Reset cooldowns on every account?",
      body: (
        <>
          <p>
            The proxy forgets recent errors and limit blocks and tries every enabled account again right away.
            {cooling.length > 0 ? ` ${cooling.length} account${cooling.length === 1 ? " is" : "s are"} cooling down now.` : " No account is cooling down now."}
          </p>
          <p className="text-ink-3">If an account really is out of usage, its next request fails and it cools down again.</p>
        </>
      ),
      confirmLabel: "Reset cooldowns",
    });
    if (ok) resetCooldowns.mutate();
  };

  const askUseReset = async (a: Account, l: AccountLimits | undefined) => {
    const rc = resetCredits(l);
    const { main } = splitWindows(l, Date.now());
    const ok = await confirm({
      title: `Use a banked reset on ${label(a)}?`,
      confirmLabel: "Use 1 reset",
      danger: true,
      body: (
        <>
          <p>
            This resets the account's ChatGPT usage limits now and spends one of its {rc?.available ?? "?"} banked reset{rc?.available === 1 ? "" : "s"}.{" "}
            <b className="text-ink">It can't be undone.</b>
          </p>
          {main.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {main.map((v) => (
                <span key={v.id} className="rounded-md bg-surface-2 px-2 py-1 text-xs">
                  {v.label}: <b className="text-ink tabular">{fmtPct(v.remaining)} left</b>
                  {v.resetsIn && <span className="text-ink-3"> · resets on its own in {v.resetsIn}</span>}
                </span>
              ))}
            </div>
          )}
          <p className="text-ink-3">
            A reset starts the windows over from now, which also moves their reset dates. It's wasted if the account still has most of its usage left or
            resets on its own soon.
          </p>
        </>
      ),
    });
    if (ok) useReset.mutate(a);
  };

  const list = accounts.data ?? [];
  const busyFor = (a: Account) =>
    (refresh.isPending && refresh.variables?.id === a.id) ||
    (verify.isPending && verify.variables?.id === a.id) ||
    (clearCooldown.isPending && clearCooldown.variables?.id === a.id) ||
    (useReset.isPending && useReset.variables?.id === a.id);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Model accounts"
        description="Subscriptions the proxy pools for every environment. Add an account once; no one signs in inside their environment."
        meta={accounts.dataUpdatedAt > 0 && <UpdatedAt at={accounts.dataUpdatedAt} fetching={accounts.isFetching} />}
        actions={
          <>
            <Select
              label="Routing"
              value={routing.data?.strategy || "round-robin"}
              onChange={(v) => setStrategy.mutate(v)}
              disabled={setStrategy.isPending || routing.isLoading}
              className="h-8 text-[13px]"
              options={ROUTING_OPTIONS}
            />
            <Button size="sm" icon={<TimerReset className="size-4" />} loading={resetCooldowns.isPending} disabled={!list.length} onClick={askResetAll}>
              Reset cooldowns
            </Button>
          </>
        }
      />

      {accounts.error && (
        <Notice
          tone="critical"
          title="Could not reach the model proxy"
          action={
            <Button size="sm" icon={<RefreshCw className="size-4" />} loading={accounts.isFetching} onClick={() => accounts.refetch()}>
              Retry
            </Button>
          }
        >
          {errorMessage(accounts.error)}
        </Notice>
      )}

      {PROVIDERS.map((prov) => {
        const items = list.filter((a) => prov.match(a.provider));
        return (
          <section key={prov.id} aria-labelledby={`prov-${prov.id}`}>
            <SectionTitle
              title={<span id={`prov-${prov.id}`}>{prov.name}</span>}
              subtitle={
                <>
                  {prov.blurb}
                  {items.length > 0 && <ProviderSummary items={items} limitsById={limitsById} now={now} />}
                </>
              }
              action={
                <Button size="sm" variant={items.length ? "secondary" : "primary"} icon={<Plus className="size-4" />} onClick={() => setAdding(prov.id)}>
                  Add {prov.name} account
                </Button>
              }
            />
            {accounts.isLoading ? (
              <div className="card divide-y divide-line">
                {[0, 1].map((i) => (
                  <AccountSkeleton key={i} />
                ))}
              </div>
            ) : items.length === 0 ? (
              <EmptyState icon={<KeyRound className="size-6" />} title={`No ${prov.name} accounts`}>
                {prov.needs}
              </EmptyState>
            ) : (
              <div className="card divide-y divide-line">
                {items.map((a) => {
                  const lim = limitsById.get(a.id);
                  const st = accountState(a, lim, now);
                  const w = byAccount.get(a.id);
                  const { main, other } = splitWindows(lim, now);
                  const refreshing = refreshLimits.isPending && refreshLimits.variables?.id === a.id;
                  const cooling = isCoolingDown(a, now);
                  const rc = hasBankedResets(a) ? resetCredits(lim, now) : undefined;
                  const busy = busyFor(a);
                  return (
                    <div key={a.id} className="p-4 space-y-4">
                      <div className="flex flex-wrap items-start gap-x-5 gap-y-2">
                        <div className="min-w-0 flex-1 basis-56">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium truncate">{label(a)}</span>
                            <StatusBadge tone={st.tone} label={st.label} />
                            {busy && <Spinner label="Working" />}
                          </div>
                          <div className="text-xs text-ink-3 mt-1 flex flex-wrap gap-x-1.5">
                            {(planName(lim?.plan) ?? a.accountType) && <span>{planName(lim?.plan) ?? a.accountType}</span>}
                            {a.lastRefresh && (
                              <span>
                                · <RelativeTime value={a.lastRefresh} prefix="signed in" />
                              </span>
                            )}
                            {cooling && a.nextRetryAfter && Date.parse(a.nextRetryAfter) > now && (
                              <span>
                                · retries <RelativeTime value={a.nextRetryAfter} />
                              </span>
                            )}
                          </div>
                          {a.statusMessage && st.tone !== "good" && <div className="text-xs text-ink-2 mt-1 break-words">{a.statusMessage}</div>}
                        </div>
                        <div className="flex items-center gap-2">
                          {cooling && !a.disabled && (
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={<Snowflake className="size-4" />}
                              loading={clearCooldown.isPending && clearCooldown.variables?.id === a.id}
                              onClick={() => clearCooldown.mutate(a)}
                            >
                              Clear cooldown
                            </Button>
                          )}
                          <Toggle checked={!a.disabled} onChange={() => askToggle(a)} pending={toggle.isPending && toggle.variables?.id === a.id} label={`Enable ${label(a)}`} />
                          <Menu
                            label={`Actions for ${label(a)}`}
                            icon={<MoreHorizontal className="size-4" />}
                            items={[
                              { label: "Check limits now", icon: <Gauge className="size-4" />, onClick: () => refreshLimits.mutate(a) },
                              { label: "Send a test request", icon: <FlaskConical className="size-4" />, onClick: () => verify.mutate(a) },
                              { label: "Refresh sign-in", icon: <RefreshCw className="size-4" />, onClick: () => refresh.mutate(a) },
                              {
                                label: "Clear cooldown",
                                icon: <Snowflake className="size-4" />,
                                onClick: () => clearCooldown.mutate(a),
                                hint: cooling ? "Try this account again right away" : "Forget recent errors for this account",
                              },
                              isCodex(a) && {
                                label: "Use a banked reset…",
                                icon: <RotateCcw className="size-4" />,
                                onClick: () => askUseReset(a, lim),
                                disabled: !rc || rc.available === 0,
                                hint: !rc ? "Check limits first to see banked resets" : rc.available === 0 ? "No banked resets left" : `${rc.available} available`,
                              },
                              { label: "Remove…", icon: <Trash2 className="size-4" />, onClick: () => setRemoving(a), danger: true },
                            ]}
                          />
                        </div>
                      </div>

                      <div className="grid gap-x-6 gap-y-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                        {main.length ? (
                          main.map((v) => <LimitMeter key={v.id} view={v} />)
                        ) : (
                          <div className="md:col-span-2 rounded-lg border border-dashed border-line px-3 py-3 text-[13px] text-ink-3">
                            {limits.isLoading || refreshing ? (
                              <span className="inline-flex items-center gap-2">
                                <Spinner /> Checking limits…
                              </span>
                            ) : (
                              "No limit data yet. It appears after the provider answers a usage check or a request."
                            )}
                          </div>
                        )}
                        {main.length === 1 && <div className="hidden md:block" />}
                        <div className="flex items-end justify-between gap-4 md:justify-end">
                          <div className="grid grid-cols-3 gap-3 text-right" title="Tokens this account served through the proxy">
                            {(["5h", "24h", "7d"] as const).map((k) => (
                              <div key={k}>
                                <div className="text-[11px] text-ink-3">{k} tokens</div>
                                <div className="text-sm font-semibold tabular">{num(w?.[k]?.total ?? 0)}</div>
                              </div>
                            ))}
                          </div>
                          <div className="w-20" title={`Requests over the recent window: ${num(a.success)} ok, ${num(a.failed)} failed`}>
                            <Sparkline values={a.recent.map((r) => r.success + r.failed)} height={28} />
                          </div>
                        </div>
                      </div>

                      {(other.length > 0 || lim?.extra_usage?.enabled || lim?.credits?.has_credits || rc) && (
                        <div className="flex flex-wrap gap-2">
                          {rc && (
                            <ResetCreditsChip
                              available={rc.available}
                              nextExpiry={rc.nextExpiry}
                              onUse={isCodex(a) && rc.available > 0 ? () => askUseReset(a, lim) : undefined}
                              redeemHint={isCodex(a) ? "Redeem from the account's menu" : "Redeem with Reset for free in claude.ai Settings → Usage"}
                            />
                          )}
                          {other.map((v) => (
                            <span key={v.id} className="inline-flex items-center gap-1.5 rounded-md bg-surface-2 px-2 py-1 text-xs text-ink-2">
                              <span className="size-1.5 rounded-full" style={{ background: toneColor(v.tone) }} />
                              {v.label}: <span className="font-medium text-ink tabular">{fmtPct(v.remaining)} left</span>
                              {v.resetsIn && <span className="text-ink-3">· resets in {v.resetsIn}</span>}
                            </span>
                          ))}
                          {lim?.extra_usage?.enabled && (
                            <span className="inline-flex items-center rounded-md bg-surface-2 px-2 py-1 text-xs text-ink-2">
                              Extra usage on
                              {lim.extra_usage.used_percent != null && ` · ${fmtPct(lim.extra_usage.used_percent)} of monthly cap used`}
                            </span>
                          )}
                          {lim?.credits?.has_credits && (
                            <span className="inline-flex items-center rounded-md bg-surface-2 px-2 py-1 text-xs text-ink-2">
                              Credits: {lim.credits.unlimited ? "unlimited" : (lim.credits.balance ?? "available")}
                            </span>
                          )}
                        </div>
                      )}

                      <LimitSource limits={lim} refreshing={refreshing} onRefresh={() => refreshLimits.mutate(a)} />
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}

      <p className="text-xs text-ink-3">
        Limits come from each provider's own usage check, made at most every {Math.round((limits.data?.ttl_seconds ?? 300) / 60)} minutes per account, and are
        updated from every request the proxy sends in between. Token counts are what each account served through the proxy. Banked resets are the
        one-time usage-limit resets ChatGPT and Claude give out; ChatGPT's can be used here, Claude's from claude.ai. Google Antigravity has no equivalent.
      </p>

      {adding && <SignInModal provider={adding} onClose={() => setAdding(null)} onDone={invalidate} />}
      {removing && (
        <RemoveModal
          account={removing}
          onClose={() => setRemoving(null)}
          onDone={() => {
            toast.success(`${label(removing)} removed`);
            setRemoving(null);
            invalidate();
          }}
        />
      )}
    </div>
  );
}

function ProviderSummary({ items, limitsById, now }: { items: Account[]; limitsById: Map<string, AccountLimits>; now: number }) {
  let active = 0,
    cooling = 0,
    disabled = 0,
    attention = 0,
    resets = 0;
  for (const a of items) {
    const st = accountState(a, limitsById.get(a.id), now);
    if (st.label === "Active") active++;
    else if (st.label === "Disabled") disabled++;
    else if (st.label === "Cooling down" || st.label === "Usage limit reached") cooling++;
    else attention++;
    if (hasBankedResets(a)) resets += resetCredits(limitsById.get(a.id), now)?.available ?? 0;
  }
  const parts = [
    `${active} active`,
    cooling && `${cooling} limited or cooling down`,
    attention && `${attention} need attention`,
    disabled && `${disabled} disabled`,
    resets && `${resets} banked reset${resets === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return <span className="text-ink-2"> · {parts.join(" · ")}</span>;
}

function AccountSkeleton() {
  return (
    <div className="p-4 space-y-4" aria-hidden>
      <div className="flex items-center gap-3">
        <Skeleton className="h-5 w-56" />
        <Skeleton className="h-5 w-16 rounded-full" />
        <div className="flex-1" />
        <Skeleton className="h-5 w-9 rounded-full" />
      </div>
      <div className="grid gap-6 md:grid-cols-3">
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
      </div>
    </div>
  );
}

function ResetCreditsChip({
  available,
  nextExpiry,
  onUse,
  redeemHint,
}: {
  available: number;
  nextExpiry?: number;
  onUse?: () => void;
  redeemHint: string;
}) {
  const text = `${available} banked reset${available === 1 ? "" : "s"}`;
  const tip = nextExpiry
    ? `Next one expires ${new Date(nextExpiry).toLocaleString()} (${ago(nextExpiry)}). ${redeemHint}.`
    : available
      ? redeemHint
      : undefined;
  return (
    <Tooltip content={tip} side="top">
      <span
        className={cx(
          "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs",
          available > 0 ? "bg-accent-wash text-ink" : "bg-surface-2 text-ink-3",
        )}
      >
        <History className="size-3.5" />
        <span className="font-medium tabular">{text}</span>
        {nextExpiry && <span className="text-ink-3">· expires {ago(nextExpiry)}</span>}
        {onUse && (
          <button onClick={onUse} className="ml-1 font-medium text-accent hover:underline">
            Use…
          </button>
        )}
      </span>
    </Tooltip>
  );
}

function toneColor(tone: LimitView["tone"]): string {
  if (tone === "critical") return "var(--critical)";
  if (tone === "warning") return "var(--warning)";
  return "var(--accent)";
}

function fmtPct(n: number): string {
  return `${n >= 10 || Number.isInteger(n) ? Math.round(n) : n.toFixed(1)}%`;
}

function planName(plan: string | undefined): string | undefined {
  if (!plan) return undefined;
  return `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan`;
}

/** One rolling window: how much is left and when it resets. */
function LimitMeter({ view }: { view: LimitView }) {
  const color = toneColor(view.tone);
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium text-ink-2">{view.label}</span>
        <span className="text-[11px] text-ink-3 tabular truncate" title={view.resetsAt ? new Date(view.resetsAt).toLocaleString() : undefined}>
          {view.hasReset ? "reset since last check" : view.resetsIn ? `resets in ${view.resetsIn}` : ""}
        </span>
      </div>
      <div className="mt-0.5 flex items-baseline gap-1.5">
        <span className="text-xl font-semibold tabular" style={view.tone === "critical" ? { color: "var(--critical-ink)" } : undefined}>
          {fmtPct(view.remaining)}
        </span>
        <span className="text-xs text-ink-3">left</span>
      </div>
      <div
        className="mt-1.5 h-1.5 rounded-full bg-surface-3 overflow-hidden"
        role="meter"
        aria-label={`${view.label} remaining`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={view.remaining}
        title={`${fmtPct(view.used)} used${view.resetsAt ? ` · resets ${new Date(view.resetsAt).toLocaleString()}` : ""}`}
      >
        <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${view.remaining}%`, background: color }} />
      </div>
    </div>
  );
}

function LimitSource({ limits, refreshing, onRefresh }: { limits?: AccountLimits; refreshing: boolean; onRefresh: () => void }) {
  const when = limits?.observed_at;
  const prefix = !limits || limits.source === "none" ? null : limits.source === "live" ? "Checked with the provider" : "From the last proxied request";
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-3">
      <span>{prefix ? <RelativeTime value={when} prefix={prefix} /> : "Not checked yet"}</span>
      {limits?.error && (
        <span className="text-ink-2 break-words" title={limits.error}>
          · Live check failed: {limits.error}
        </span>
      )}
      <button className="inline-flex items-center gap-1 rounded hover:text-ink disabled:opacity-50" onClick={onRefresh} disabled={refreshing}>
        <RefreshCw className={cx("size-3", refreshing && "animate-spin")} /> {refreshing ? "Checking…" : "Check now"}
      </button>
    </div>
  );
}

function RemoveModal({ account, onClose, onDone }: { account: Account; onClose: () => void; onDone: () => void }) {
  const del = useMutation({ mutationFn: () => api(`/accounts/${encodeURIComponent(account.name)}`, { method: "DELETE" }), onSuccess: onDone });
  return (
    <Modal
      open
      onClose={onClose}
      title="Remove this account?"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={del.isPending} onClick={() => del.mutate()}>
            Remove account
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-ink-2">{account.email || account.name} stops serving requests and its saved sign-in is deleted. Usage history stays.</p>
        {del.error && <Notice tone="critical">{errorMessage(del.error)}</Notice>}
      </div>
    </Modal>
  );
}

function SignInModal({ provider, onClose, onDone }: { provider: Provider; onClose: () => void; onDone: () => void }) {
  const [mode, setMode] = useState<"redirect" | "device">(provider === "codex" ? "device" : "redirect");
  const [start, setStart] = useState<OAuthStart | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [status, setStatus] = useState<OAuthStatus>({ status: "wait" });
  const [opened, setOpened] = useState(false);
  const [pasted, setPasted] = useState("");
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const startedRef = useRef<OAuthStart | null>(null);
  const statusRef = useRef(status);
  statusRef.current = status;

  // Start (or restart) the sign-in when the mode changes or the user retries.
  useEffect(() => {
    let cancelled = false;
    // Abandon the previous pending session, if any, so it doesn't linger in the proxy.
    const prev = startedRef.current;
    if (prev && statusRef.current.status === "wait") api(`/signin/${prev.mode}/${prev.state}`, { method: "DELETE" }).catch(() => undefined);
    startedRef.current = null;
    setStart(null);
    setStartError(null);
    setStatus({ status: "wait" });
    setOpened(false);
    setPasted("");
    setPasteError(null);
    setSubmitted(false);
    api<OAuthStart>("/signin", { body: { provider, mode } })
      .then((s) => {
        if (cancelled) return;
        setStart(s);
        startedRef.current = s;
      })
      .catch((e: Error) => !cancelled && setStartError(e.message));
    return () => {
      cancelled = true;
    };
  }, [provider, mode, attempt]);

  // Poll for completion.
  useEffect(() => {
    if (!start || status.status !== "wait") return;
    if (start.mode === "redirect" && !submitted) return;
    const id = window.setInterval(async () => {
      try {
        const s = await api<OAuthStatus>(`/signin/${start.mode}/${start.state}`);
        if (s.status !== "wait") {
          setStatus(s);
          // Let the user paste again after a failed attempt.
          if (s.status === "error") setSubmitted(false);
          if (s.status === "ok") onDone();
        }
      } catch (e) {
        setStatus({ status: "error", error: (e as Error).message });
        setSubmitted(false);
      }
    }, 1500);
    return () => window.clearInterval(id);
  }, [start, submitted, status.status, onDone]);

  const close = () => {
    const s = startedRef.current;
    if (s && status.status === "wait") api(`/signin/${s.mode}/${s.state}`, { method: "DELETE" }).catch(() => undefined);
    onClose();
  };

  const submit = async (text: string) => {
    if (!start || !text.trim() || submitting) return;
    setSubmitting(true);
    setPasteError(null);
    try {
      await api(`/signin/redirect/${start.state}/callback`, { body: { pasted: text } });
      setSubmitted(true);
    } catch (e) {
      setPasteError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const name = providerInfo(provider).name;
  const done = status.status === "ok";
  const failed = status.status === "error";
  return (
    <Modal
      open
      onClose={close}
      title={`Add a ${name} account`}
      subtitle={done ? undefined : "Sign in with the account whose subscription the proxy should use."}
      footer={
        done ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
        )
      }
    >
      {startError && (
        <Notice
          tone="critical"
          title="Could not start the sign-in"
          action={
            provider === "codex" && mode === "device" ? (
              <Button size="sm" onClick={() => setMode("redirect")}>
                Use browser redirect
              </Button>
            ) : (
              <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </Button>
            )
          }
        >
          {startError}
        </Notice>
      )}
      {!start && !startError && (
        <div className="py-10 grid place-items-center">
          <Spinner label="Starting sign-in" />
        </div>
      )}

      {done && (
        <div className="py-6 text-center">
          <CheckCircle2 className="size-10 mx-auto" style={{ color: "var(--good)" }} />
          <p className="mt-3 font-medium">{status.email ? `${status.email} added` : "Account added"}</p>
          <p className="text-sm text-ink-3 mt-1">Environments can use it right away.</p>
        </div>
      )}
      {failed && (
        <div className="mb-4">
          <Notice
            tone="critical"
            title="Sign-in failed"
            action={
              <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
                Start over
              </Button>
            }
          >
            {status.error ?? "Try again."}
          </Notice>
        </div>
      )}

      {start && !done && !failed && start.mode === "device" && (
        <div className="space-y-4">
          <Step n={1} title="Open the ChatGPT device page">
            <Button variant="primary" size="sm" icon={<ExternalLink className="size-4" />} onClick={() => window.open(start.url, "_blank", "noopener")}>
              Open {new URL(start.url).host}
            </Button>
          </Step>
          <Step n={2} title="Enter this code and approve">
            <div className="flex flex-wrap items-center gap-3">
              <span className="rounded-lg border border-line bg-surface-2 px-4 py-2 font-mono text-2xl tracking-[0.2em] font-semibold select-all">{start.userCode}</span>
              <CopyButton text={start.userCode ?? ""} />
            </div>
          </Step>
          <div className="flex items-center gap-2 text-sm text-ink-2" role="status">
            <Spinner /> Waiting for approval… this window updates on its own.
          </div>
          <button className="text-xs text-ink-3 hover:text-ink" onClick={() => setMode("redirect")}>
            Device sign-in not working? Use a browser redirect instead
          </button>
        </div>
      )}

      {start && !done && !failed && start.mode === "redirect" && (
        <div className="space-y-4">
          <Step n={1} title={`Sign in to ${name}`}>
            <Button
              variant={opened ? "secondary" : "primary"}
              size="sm"
              icon={<ExternalLink className="size-4" />}
              onClick={() => {
                window.open(start.url, "_blank", "noopener");
                setOpened(true);
              }}
            >
              {opened ? "Open sign-in again" : "Open sign-in page"}
            </Button>
          </Step>
          <Step n={2} title="Copy the address you land on">
            <p className="text-[13px] text-ink-2 leading-relaxed">
              After you approve, the browser goes to a <span className="font-mono text-xs">localhost</span>
              {provider === "antigravity" && <span className="font-mono text-xs">:51121</span>} page that won't load. That's expected. Copy the whole
              address from the address bar
              {provider === "claude" && " (or the code shown on the page)"} and paste it below.
            </p>
          </Step>
          <Step n={3} title="Paste it here">
            <div className="relative">
              <ClipboardPaste className="absolute left-3 top-2.5 size-4 text-ink-3" />
              <input
                className={cx(inputClass, "pl-9 font-mono text-xs")}
                aria-label="Callback address or code"
                placeholder="http://localhost:…/callback?code=…"
                value={pasted}
                disabled={submitting || submitted}
                onChange={(e) => {
                  setPasted(e.target.value);
                  setPasteError(null);
                }}
                onPaste={(e) => {
                  const text = e.clipboardData.getData("text");
                  if (text) {
                    e.preventDefault();
                    setPasted(text);
                    void submit(text);
                  }
                }}
                onKeyDown={(e) => e.key === "Enter" && submit(pasted)}
              />
            </div>
            {pasteError && <p className="text-xs text-critical-ink mt-1.5">{pasteError}</p>}
            {submitting || submitted ? (
              <div className="flex items-center gap-2 text-sm text-ink-2 mt-2" role="status">
                <Spinner /> Finishing sign-in…
              </div>
            ) : (
              <Button size="sm" className="mt-2" disabled={!pasted.trim()} onClick={() => submit(pasted)}>
                Continue
              </Button>
            )}
          </Step>
          {provider === "codex" && (
            <button className="text-xs text-ink-3 hover:text-ink" onClick={() => setMode("device")}>
              Use a device code instead
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-accent-wash text-xs font-semibold text-accent" aria-hidden>
        {n}
      </span>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium mb-2">{title}</div>
        {children}
      </div>
    </div>
  );
}
