import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Laptop, LogOut, MonitorSmartphone } from "lucide-react";
import type { DesktopGrant, MyShares, PublicApiKey } from "../../../server/shared/types";
import { ApiKeysSection } from "../components/ApiKeys";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import { Button, Card, CopyButton, Notice, PageHeader, RelativeTime, SectionTitle, Skeleton, StatusBadge } from "../components/ui";
import { api } from "../lib/api";
import { dur, platformName } from "../lib/format";
import { useDocumentTitle } from "../lib/hooks";
import { useMe } from "../lib/session";

/** Your profile and the desktop apps signed in as you. */
export function AccountPage() {
  useDocumentTitle("Account");
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const grants = useQuery({ queryKey: ["desktop-grants"], queryFn: () => api<DesktopGrant[]>("/desktop/grants") });
  const keys = useQuery({ queryKey: ["/me/api-keys"], queryFn: () => api<PublicApiKey[]>("/me/api-keys") });
  const shares = useQuery({ queryKey: ["my-shares"], queryFn: () => api<MyShares>("/me/shares"), refetchInterval: 30_000 });
  const stopShare = useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`/me/shares/${encodeURIComponent(id)}/stop`, { method: "POST" }),
    onSuccess: () => toast.success("Thread sharing stopped"),
    onError: (e) => toast.error("Could not stop sharing", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["my-shares"] }),
  });
  const revoke = useMutation({
    mutationFn: (g: DesktopGrant) => api<{ ok: true }>(`/desktop/grants/${encodeURIComponent(g.id)}`, { method: "DELETE" }),
    onSuccess: (_, g) => toast.success(`${g.deviceName || "Desktop app"} signed out`),
    onError: (e) => toast.error("Could not sign out the app", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["desktop-grants"] }),
  });
  const askRevoke = async (g: DesktopGrant) => {
    const ok = await confirm({
      title: `Sign out ${g.deviceName || "this desktop app"}?`,
      body: "The app loses access right away. Signing it in again needs your password.",
      confirmLabel: "Sign out",
      danger: true,
    });
    if (ok) revoke.mutate(g);
  };
  const origin = window.location.origin;

  return (
    <div className="space-y-5 max-w-3xl">
      <PageHeader title="Account" description="Your profile, your API keys, and the desktop apps signed in as you." />

      <Card className="p-5">
        <div className="flex flex-wrap items-center gap-4">
          <div className="grid size-12 shrink-0 place-items-center rounded-full bg-accent-wash text-lg font-semibold text-accent" aria-hidden>
            {(me.displayName || me.username).slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate font-semibold text-ink">{me.displayName}</div>
            <div className="truncate text-[13px] text-ink-3">@{me.username}</div>
          </div>
          <StatusBadge tone="neutral" label={me.role === "admin" ? "Admin" : "User"} />
        </div>
      </Card>

      <Card className="p-5">
        <SectionTitle
          title="API keys"
          subtitle={
            <>
              For your scripts and tools: run agents in your environments, and call models at <span className="font-mono">{origin}/api/v1/cpa/openai</span> or{" "}
              <span className="font-mono">/cpa/anthropic</span>. Model use with your keys counts towards your usage limits.
            </>
          }
        />
        <ApiKeysSection
          kind="user"
          endpoint="/me/api-keys"
          keys={keys.data}
          loading={keys.isLoading}
          error={keys.error}
          envChoices={me.envs.map((name) => ({ name }))}
        />
      </Card>

      <Card className="p-5">
        <SectionTitle title="Desktop apps" subtitle="T3 Manager desktop apps you've signed in. Sign one out to remove its access." />
        {grants.error && <Notice tone="critical">{errorMessage(grants.error)}</Notice>}
        {grants.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-16" />
            <Skeleton className="h-16" />
          </div>
        ) : grants.data && grants.data.length > 0 ? (
          <ul className="divide-y divide-line rounded-xl border border-line">
            {grants.data.map((g) => (
              <li key={g.id} className="flex flex-wrap items-center gap-3 p-3">
                <div className="rounded-lg bg-surface-2 p-2 text-ink-3">
                  <Laptop className="size-4" />
                </div>
                <div className="min-w-0 flex-1 basis-56">
                  <div className="truncate text-sm font-medium text-ink">{g.deviceName || "Unnamed device"}</div>
                  <div className="text-xs text-ink-3">
                    {platformName(g.platform)}
                    {g.appVersion && ` · version ${g.appVersion}`}
                  </div>
                  <div className="mt-0.5 text-xs text-ink-3">
                    <RelativeTime value={g.createdAt} prefix="Signed in" /> · {g.lastUsedAt ? <RelativeTime value={g.lastUsedAt} prefix="Last used" /> : "Last used never"}
                  </div>
                </div>
                <Button
                  size="sm"
                  icon={<LogOut className="size-4" />}
                  loading={revoke.isPending && revoke.variables?.id === g.id}
                  onClick={() => void askRevoke(g)}
                >
                  Sign out
                </Button>
              </li>
            ))}
          </ul>
        ) : grants.data ? (
          <div className="flex flex-col items-center rounded-xl border border-dashed border-line px-6 py-10 text-center">
            <div className="mb-3 rounded-2xl bg-accent-wash p-3 text-accent">
              <MonitorSmartphone className="size-6" />
            </div>
            <p className="max-w-md text-sm text-ink-3 leading-relaxed">
              No desktop apps are signed in. In the T3 Manager desktop app, enter this dashboard's address to sign in.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <code className="rounded-lg bg-surface-2 px-2.5 py-1.5 font-mono text-xs text-ink-2 break-all">{origin}</code>
              <CopyButton text={origin} />
            </div>
          </div>
        ) : null}
      </Card>
      <Card className="p-5 space-y-5">
        <SectionTitle title="Thread sharing" subtitle="Threads shared with other people. Stop a share to remove access." />
        {shares.error && <Notice tone="critical">{errorMessage(shares.error)}</Notice>}
        {shares.isLoading ? <Skeleton className="h-24" /> : shares.data ? (
          (["outgoing", "incoming"] as const).map((direction) => (
            <div key={direction}>
              <h3 className="mb-2 text-sm font-medium text-ink">{direction === "outgoing" ? "Shared by you" : "Shared with you"}</h3>
              {shares.data[direction].length > 0 ? (
                <ul className="divide-y divide-line rounded-xl border border-line">
                  {shares.data[direction].map((share) => {
                    const person = direction === "outgoing" ? share.recipient : share.owner;
                    const seconds = Math.max(0, Math.ceil((Date.parse(share.expiresAt) - Date.now()) / 1000));
                    return (
                      <li key={share.id} className="flex flex-wrap items-center gap-3 p-3">
                        <div className="min-w-0 flex-1 basis-48">
                          <div className="truncate text-sm font-medium text-ink">{share.threadTitle || "Untitled thread"}</div>
                          <div className="text-xs text-ink-3">{person.displayName} (@{person.username}) · {seconds ? `${dur(seconds)} left` : "Expired"}</div>
                        </div>
                        <StatusBadge tone="neutral" label={share.permission === "read" ? "Read" : "Read & send"} />
                        <Button size="sm" loading={stopShare.isPending && stopShare.variables === share.id} onClick={() => stopShare.mutate(share.id)}>
                          Stop
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="rounded-xl border border-dashed border-line p-4 text-sm text-ink-3">{direction === "outgoing" ? "You aren't sharing any threads." : "No threads are shared with you."}</p>}
            </div>
          ))
        ) : null}
      </Card>
    </div>
  );
}
