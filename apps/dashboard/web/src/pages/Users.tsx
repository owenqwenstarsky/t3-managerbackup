import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, CheckCircle2, Gauge, KeyRound, MoreHorizontal, Pencil, Plus, RotateCcw, ShieldCheck, Trash2, UserPlus, Users as UsersIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { CreatedUser, LimitPolicy, PublicUser, UsageWindowKind, UserRole, UserUsage, UsersUsage } from "../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import { Button, Card, CopyButton, EmptyState, Field, Menu, Modal, Notice, PageHeader, RelativeTime, SectionTitle, Segmented, Skeleton, StatusBadge, Toggle, inputClass } from "../components/ui";
import { UsageBar } from "../components/UsageBars";
import { usd } from "../lib/format";
import { api } from "../lib/api";
import { useDocumentTitle } from "../lib/hooks";
import { useMe } from "../lib/session";
import { usernameFrom } from "./Setup";

export function UsersPage() {
  useDocumentTitle("Users");
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const usersQ = useQuery({ queryKey: ["users"], queryFn: () => api<PublicUser[]>("/users"), refetchInterval: 30_000 });
  const usageQ = useQuery({ queryKey: ["users-usage"], queryFn: () => api<UsersUsage>("/users/usage"), refetchInterval: 15_000 });
  const usageOf = new Map((usageQ.data?.users ?? []).map((u) => [u.userId, u]));
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<PublicUser | null>(null);
  const [shown, setShown] = useState<{ title: string; created: CreatedUser } | null>(null);
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["users"] });
    void qc.invalidateQueries({ queryKey: ["users-usage"] });
    void qc.invalidateQueries({ queryKey: ["envs"] });
    // Editing yourself (your name, your limits) changes the signed-in user shown in the header.
    void qc.invalidateQueries({ queryKey: ["session"] });
  };

  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api<PublicUser>(`/users/${id}`, { method: "PATCH", body }),
    onSuccess: (u, { body }) => toast.success(body.disabled === true ? `${u.displayName} is disabled and signed out` : body.disabled === false ? `${u.displayName} can sign in again` : `${u.displayName} saved`),
    onError: (e) => toast.error("Could not change the user", errorMessage(e)),
    onSettled: invalidate,
  });
  const resetPassword = useMutation({
    mutationFn: (u: PublicUser) => api<CreatedUser>(`/users/${u.id}/password`, { method: "POST" }),
    onSuccess: (created) => setShown({ title: `New temporary password for ${created.user.displayName}`, created }),
    onError: (e) => toast.error("Could not set a password", errorMessage(e)),
    onSettled: invalidate,
  });
  const reset = useMutation({
    mutationFn: ({ u, windows }: { u: PublicUser; windows: UsageWindowKind[] }) => api<UserUsage>(`/users/${u.id}/reset`, { body: { windows } }),
    onSuccess: (_, { u, windows }) =>
      toast.success(`${windows.length === 2 ? "Both limits" : windows[0] === "5h" ? "The 5-hour limit" : "The weekly limit"} reset for ${u.displayName}`, "Their next request starts a fresh window."),
    onError: (e) => toast.error("Could not reset", errorMessage(e)),
    onSettled: invalidate,
  });
  const askReset = async (u: PublicUser, windows: UsageWindowKind[]) => {
    const what = windows.length === 2 ? "both windows" : windows[0] === "5h" ? "the 5-hour window" : "the weekly window";
    const ok = await confirm({
      title: `Reset ${what} for ${u.displayName}?`,
      body: "Their usage in that window goes back to zero, and their next request starts a new one. If they were over the limit, they can work again right away.",
      confirmLabel: "Reset",
    });
    if (ok) reset.mutate({ u, windows });
  };
  const remove = useMutation({
    mutationFn: (u: PublicUser) => api(`/users/${u.id}`, { method: "DELETE" }),
    onSuccess: (_, u) => toast.success(`${u.displayName} deleted`),
    onError: (e) => toast.error("Could not delete the user", errorMessage(e)),
    onSettled: invalidate,
  });

  const users = usersQ.data ?? [];
  return (
    <div className="space-y-5">
      <PageHeader
        title="Users"
        description="Admins manage everything. Users see only their own environments and their usage."
        actions={
          <Button variant="primary" icon={<UserPlus className="size-4" />} onClick={() => setCreating(true)}>
            New user
          </Button>
        }
      />
      {usersQ.error && <Notice tone="critical">{errorMessage(usersQ.error)}</Notice>}
      {usageQ.data?.meter.error && (
        <Notice tone="warning" title="Usage isn't being counted right now">
          The dashboard can't read the model proxy's usage ({usageQ.data.meter.error}). Limits catch up once it can.
        </Notice>
      )}
      {usageQ.data?.meter.blockError && (
        <Notice tone="warning" title="Limits aren't reaching the proxy">
          {usageQ.data.meter.blockError}. Users over a limit may still be able to make requests.
        </Notice>
      )}
      {usageQ.data && <LimitsCard policy={usageQ.data.policy} usage={usageQ.data.users} unpriced={usageQ.data.unpricedModels} onSaved={invalidate} />}
      {usersQ.isLoading ? (
        <Skeleton className="h-48" />
      ) : users.length === 0 ? (
        <EmptyState icon={<UsersIcon className="size-6" />} title="No users" />
      ) : (
        <div className="card relative overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-xs text-ink-3">
                <th scope="col" className="px-4 py-2.5 font-medium">User</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Environments</th>
                <th scope="col" className="px-4 py-2.5 font-medium min-w-36">5-hour</th>
                <th scope="col" className="px-4 py-2.5 font-medium min-w-36">Weekly</th>
                <th scope="col" className="px-4 py-2.5 font-medium hidden md:table-cell">Last sign-in</th>
                <th scope="col" className="px-2 py-2.5 w-10"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {users.map((u) => (
                <tr key={u.id} className={u.disabled ? "opacity-60" : undefined}>
                  <td className="px-4 py-2.5 align-top">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-ink">{u.displayName}</span>
                      {u.id === me.id && <span className="text-xs text-ink-3">(you)</span>}
                      {u.role === "admin" && <StatusBadge tone="info" label="Admin" icon={<ShieldCheck className="size-3.5" style={{ color: "var(--accent)" }} />} />}
                      {u.disabled && <StatusBadge tone="neutral" label="Disabled" />}
                      {u.mustChangePassword && !u.disabled && <StatusBadge tone="warning" label="Temporary password" />}
                      {usageOf.get(u.id)?.limited && !u.disabled && <StatusBadge tone="critical" label="Limited" />}
                      {(u.limits.unlimited || u.limits.fiveHourMicros !== null || u.limits.weeklyMicros !== null) && (
                        <StatusBadge tone="neutral" label={u.limits.unlimited ? "Unlimited" : "Custom limits"} />
                      )}
                    </div>
                    <div className="text-xs text-ink-3 font-mono">{u.username}</div>
                  </td>
                  <td className="px-4 py-2.5 align-top">
                    {u.envs.length ? <span className="font-mono text-xs text-ink-2 break-words">{u.envs.join(", ")}</span> : <span className="text-xs text-ink-3">None</span>}
                  </td>
                  {(["fiveHour", "weekly"] as const).map((k) => {
                    const usage = usageOf.get(u.id);
                    return (
                      <td key={k} className="px-4 py-2.5 align-top">
                        {usage ? <UsageBar w={usage[k]} money compact /> : <Skeleton className="h-6" />}
                      </td>
                    );
                  })}
                  <td className="px-4 py-2.5 align-top hidden md:table-cell text-xs text-ink-3">{u.lastLoginAt ? <RelativeTime value={u.lastLoginAt} /> : "Never"}</td>
                  <td className="px-2 py-1.5 align-top">
                    <Menu
                      label={`Actions for ${u.username}`}
                      icon={<MoreHorizontal className="size-4" />}
                      items={[
                        { label: "Edit…", icon: <Pencil className="size-4" />, onClick: () => setEditing(u) },
                        { label: "Reset 5-hour limit…", icon: <RotateCcw className="size-4" />, onClick: () => void askReset(u, ["5h"]) },
                        { label: "Reset weekly limit…", icon: <RotateCcw className="size-4" />, onClick: () => void askReset(u, ["week"]) },
                        { label: "Reset both…", icon: <RotateCcw className="size-4" />, onClick: () => void askReset(u, ["5h", "week"]) },
                        {
                          label: "Set a temporary password…",
                          icon: <KeyRound className="size-4" />,
                          hint: "Signs them out everywhere",
                          onClick: async () => {
                            const ok = await confirm({
                              title: `Set a temporary password for ${u.displayName}?`,
                              body: "Their current password stops working and they're signed out everywhere. They choose a new password when they next sign in.",
                              confirmLabel: "Set temporary password",
                            });
                            if (ok) resetPassword.mutate(u);
                          },
                        },
                        u.id !== me.id &&
                          (u.disabled
                            ? { label: "Enable", icon: <CheckCircle2 className="size-4" />, onClick: () => patch.mutate({ id: u.id, body: { disabled: false } }) }
                            : {
                                label: "Disable…",
                                icon: <Ban className="size-4" />,
                                onClick: async () => {
                                  const ok = await confirm({
                                    title: `Disable ${u.displayName}?`,
                                    body: "They're signed out and can't sign in until you enable them again. Their environments keep running.",
                                    confirmLabel: "Disable",
                                    danger: true,
                                  });
                                  if (ok) patch.mutate({ id: u.id, body: { disabled: true } });
                                },
                              }),
                        u.id !== me.id && {
                          label: "Delete…",
                          icon: <Trash2 className="size-4" />,
                          danger: true,
                          disabled: u.envs.length > 0,
                          hint: u.envs.length > 0 ? "Give their environments to someone else first" : undefined,
                          onClick: async () => {
                            const ok = await confirm({ title: `Delete ${u.displayName}?`, body: "Their account is removed for good.", confirmLabel: "Delete user", danger: true });
                            if (ok) remove.mutate(u);
                          },
                        },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating && (
        <CreateUserModal
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            invalidate();
            setShown({ title: `${created.user.displayName} can sign in now`, created });
          }}
        />
      )}
      {editing && <EditUserModal user={editing} isMe={editing.id === me.id} onClose={() => setEditing(null)} onSaved={invalidate} />}
      {shown && <PasswordModal title={shown.title} created={shown.created} onClose={() => setShown(null)} />}
    </div>
  );
}

function CreateUserModal({ onClose, onCreated }: { onClose: () => void; onCreated: (c: CreatedUser) => void }) {
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [touched, setTouched] = useState(false);
  const [role, setRole] = useState<UserRole>("user");
  const effective = touched ? username : displayName ? usernameFrom(displayName) : "";
  const create = useMutation({
    mutationFn: () => api<CreatedUser>("/users", { body: { username: effective, displayName: displayName.trim(), role } }),
    onSuccess: onCreated,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title="New user"
      subtitle="They get a temporary password, shown next, and choose their own when they first sign in."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Plus className="size-4" />} loading={create.isPending} disabled={!displayName.trim() || !effective} onClick={() => create.mutate()}>
            Create user
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (displayName.trim() && effective) create.mutate();
        }}
      >
        <Field label="Name">
          <input autoFocus className={inputClass} value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Alice Example" maxLength={80} />
        </Field>
        <Field label="Username" hint="What they sign in with.">
          <input
            className={inputClass}
            autoCapitalize="none"
            spellCheck={false}
            value={effective}
            onChange={(e) => {
              setTouched(true);
              setUsername(e.target.value.toLowerCase());
            }}
            maxLength={32}
          />
        </Field>
        <Field label="Role">
          <Segmented
            label="Role"
            value={role}
            onChange={setRole}
            options={[
              { value: "user", label: "User" },
              { value: "admin", label: "Admin" },
            ]}
          />
        </Field>
        {role === "admin" && <Notice tone="warning">Admins can see and change everything, including accounts, settings and every environment.</Notice>}
        {create.error && <Notice tone="critical">{errorMessage(create.error)}</Notice>}
      </form>
    </Modal>
  );
}

function EditUserModal({ user, isMe, onClose, onSaved }: { user: PublicUser; isMe: boolean; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [role, setRole] = useState<UserRole>(user.role);
  const l = user.limits;
  const [mode, setMode] = useState<"default" | "custom" | "unlimited">(l.unlimited ? "unlimited" : l.fiveHourMicros !== null || l.weeklyMicros !== null ? "custom" : "default");
  const [fiveHour, setFiveHour] = useState(microsToInput(l.fiveHourMicros));
  const [weekly, setWeekly] = useState(microsToInput(l.weeklyMicros));
  const badLimit = mode === "custom" && (inputToMicros(fiveHour) === undefined || inputToMicros(weekly) === undefined);
  const save = useMutation({
    mutationFn: () =>
      api<PublicUser>(`/users/${user.id}`, {
        method: "PATCH",
        body: {
          displayName: displayName.trim(),
          ...(isMe ? {} : { role }),
          limits:
            mode === "unlimited"
              ? { unlimited: true, fiveHourMicros: null, weeklyMicros: null }
              : mode === "default"
                ? { unlimited: false, fiveHourMicros: null, weeklyMicros: null }
                : { unlimited: false, fiveHourMicros: inputToMicros(fiveHour) ?? null, weeklyMicros: inputToMicros(weekly) ?? null },
        },
      }),
    onSuccess: (u) => {
      toast.success(`${u.displayName} saved`);
      onSaved();
      onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`Edit ${user.displayName}`}
      subtitle={<span className="font-mono">{user.username}</span>}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!displayName.trim() || badLimit} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Name" hint="Shown on their environments and used for {owner} in git commits.">
          <input className={inputClass} value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={80} />
        </Field>
        <Field label="Role" hint={isMe ? "You can't change your own role." : undefined}>
          <Segmented
            label="Role"
            value={role}
            onChange={(v) => !isMe && setRole(v)}
            options={[
              { value: "user", label: "User" },
              { value: "admin", label: "Admin" },
            ]}
          />
        </Field>
        <Field
          label="Usage limits"
          hint={
            mode === "default"
              ? role === "admin"
                ? "Admins aren't limited by the default limits."
                : "The default limits on this page apply."
              : mode === "unlimited"
                ? "Never limited."
                : "Leave a window empty to use the default for it."
          }
        >
          <Segmented
            label="Usage limits"
            value={mode}
            onChange={setMode}
            options={[
              { value: "default", label: "Default" },
              { value: "custom", label: "Custom" },
              { value: "unlimited", label: "Unlimited" },
            ]}
          />
        </Field>
        {mode === "custom" && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="5-hour limit (USD)">
              <DollarInput value={fiveHour} onChange={setFiveHour} placeholder="Default" />
            </Field>
            <Field label="Weekly limit (USD)">
              <DollarInput value={weekly} onChange={setWeekly} placeholder="Default" />
            </Field>
          </div>
        )}
        {save.error && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
      </div>
    </Modal>
  );
}

/** "" → null (no value); a bad number → undefined. */
export function inputToMicros(v: string): number | null | undefined {
  const t = v.trim().replace(/^\$/, "");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 1e6 ? Math.round(n * 1e6) : undefined;
}
/** Keeps every digit the input accepts (micro-dollars), so saving an untouched value never changes it. */
export function microsToInput(m: number | null): string {
  return m === null ? "" : (m / 1e6).toFixed(6).replace(/\.?0+$/, "");
}

export function DollarInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const bad = inputToMicros(value) === undefined;
  return (
    <div className="relative">
      <span className="pointer-events-none absolute left-3 top-2 text-sm text-ink-3">$</span>
      <input
        inputMode="decimal"
        className={`${inputClass} pl-6 ${bad ? "border-critical" : ""}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-invalid={bad || undefined}
      />
    </div>
  );
}

/** The global limits, with a hint from what people actually spend. */
function LimitsCard({ policy, usage, unpriced, onSaved }: { policy: LimitPolicy; usage: UserUsage[]; unpriced: string[]; onSaved: () => void }) {
  const toast = useToast();
  const [enabled, setEnabled] = useState(policy.enabled);
  const [fiveHour, setFiveHour] = useState(microsToInput(policy.fiveHourMicros));
  const [weekly, setWeekly] = useState(microsToInput(policy.weeklyMicros));
  // Follow saves from elsewhere.
  useEffect(() => {
    setEnabled(policy.enabled);
    setFiveHour(microsToInput(policy.fiveHourMicros));
    setWeekly(microsToInput(policy.weeklyMicros));
  }, [policy.updatedAt, policy.enabled, policy.fiveHourMicros, policy.weeklyMicros]);
  const f = inputToMicros(fiveHour);
  const w = inputToMicros(weekly);
  const dirty = enabled !== policy.enabled || f !== policy.fiveHourMicros || w !== policy.weeklyMicros;
  const save = useMutation({
    mutationFn: () => api<LimitPolicy>("/limits", { method: "PUT", body: { enabled, fiveHourMicros: f ?? null, weeklyMicros: w ?? null } }),
    onSuccess: (p) => {
      toast.success(p.enabled ? "Default limits saved" : "Default limits turned off");
      onSaved();
    },
    onError: (e) => toast.error("Could not save the limits", errorMessage(e)),
  });
  const weekSpend = usage.map((u) => u.weekly.usedMicros).filter((m) => m > 0).sort((a, b) => a - b);
  const median = weekSpend.length ? weekSpend[Math.floor(weekSpend.length / 2)] : 0;
  const top = weekSpend.at(-1) ?? 0;
  return (
    <Card className="p-5">
      <SectionTitle
        title={
          <span className="inline-flex items-center gap-2">
            <Gauge className="size-4 text-ink-3" /> Default usage limits
          </span>
        }
        subtitle="Like a subscription: a 5-hour session and a weekly budget, each starting at a user's first request. Users see a percentage, not dollars. Priced with Settings → Pricing."
        action={<Toggle checked={enabled} onChange={setEnabled} label="Limit users" />}
      />
      <div className="grid sm:grid-cols-[1fr_1fr_auto] gap-3 items-end">
        <Field label="5-hour limit (USD)" hint="Empty: no 5-hour limit.">
          <DollarInput value={fiveHour} onChange={setFiveHour} placeholder="No limit" />
        </Field>
        <Field label="Weekly limit (USD)" hint="Empty: no weekly limit.">
          <DollarInput value={weekly} onChange={setWeekly} placeholder="No limit" />
        </Field>
        <Button variant="primary" className="mb-[22px]" disabled={!dirty || f === undefined || w === undefined} loading={save.isPending} onClick={() => save.mutate()}>
          Save
        </Button>
      </div>
      <p className="mt-3 text-xs text-ink-3">
        {weekSpend.length
          ? `In their current weekly windows, users have spent ${usd(median / 1e6)} (median) and up to ${usd(top / 1e6)} each.`
          : "No metered usage this week yet."}{" "}
        Admins aren't limited unless you give one an override. Per-user overrides: ⋯ → Edit.
      </p>
      {unpriced.length > 0 && (
        <Notice tone="warning" title="Some models have no price">
          {unpriced.join(", ")} {unpriced.length === 1 ? "isn't" : "aren't"} counted toward limits. Add {unpriced.length === 1 ? "a price" : "prices"} in Settings → Pricing.
        </Notice>
      )}
    </Card>
  );
}

function PasswordModal({ title, created, onClose }: { title: string; created: CreatedUser; onClose: () => void }) {
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="space-y-3 text-[13px]">
        <Notice tone="warning">This password is shown only once. Send it to them; they choose their own when they sign in.</Notice>
        <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2">
          <dt className="text-ink-3">Username</dt>
          <dd className="flex items-center gap-1">
            <code className="font-mono text-xs">{created.user.username}</code>
            <CopyButton text={created.user.username} label="Copy username" />
          </dd>
          <dt className="text-ink-3">Temporary password</dt>
          <dd className="flex items-center gap-1">
            <code className="font-mono text-xs rounded bg-surface-2 px-1.5 py-0.5">{created.temporaryPassword}</code>
            <CopyButton text={created.temporaryPassword} label="Copy password" />
          </dd>
        </dl>
      </div>
    </Modal>
  );
}
