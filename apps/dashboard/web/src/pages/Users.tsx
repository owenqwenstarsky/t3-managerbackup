import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, CheckCircle2, KeyRound, MoreHorizontal, Pencil, Plus, ShieldCheck, Trash2, UserPlus, Users as UsersIcon } from "lucide-react";
import { useState } from "react";
import type { CreatedUser, PublicUser, UserRole } from "../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import { Button, CopyButton, EmptyState, Field, Menu, Modal, Notice, PageHeader, RelativeTime, Segmented, Skeleton, StatusBadge, inputClass } from "../components/ui";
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
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<PublicUser | null>(null);
  const [shown, setShown] = useState<{ title: string; created: CreatedUser } | null>(null);
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["users"] });
    void qc.invalidateQueries({ queryKey: ["envs"] });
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
      {usersQ.isLoading ? (
        <Skeleton className="h-48" />
      ) : users.length === 0 ? (
        <EmptyState icon={<UsersIcon className="size-6" />} title="No users" />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-xs text-ink-3">
                <th scope="col" className="px-4 py-2.5 font-medium">User</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Environments</th>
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
                    </div>
                    <div className="text-xs text-ink-3 font-mono">{u.username}</div>
                  </td>
                  <td className="px-4 py-2.5 align-top">
                    {u.envs.length ? <span className="font-mono text-xs text-ink-2 break-words">{u.envs.join(", ")}</span> : <span className="text-xs text-ink-3">None</span>}
                  </td>
                  <td className="px-4 py-2.5 align-top hidden md:table-cell text-xs text-ink-3">{u.lastLoginAt ? <RelativeTime value={u.lastLoginAt} /> : "Never"}</td>
                  <td className="px-2 py-1.5 align-top">
                    <Menu
                      label={`Actions for ${u.username}`}
                      icon={<MoreHorizontal className="size-4" />}
                      items={[
                        { label: "Edit…", icon: <Pencil className="size-4" />, onClick: () => setEditing(u) },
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
  const save = useMutation({
    mutationFn: () => api<PublicUser>(`/users/${user.id}`, { method: "PATCH", body: { displayName: displayName.trim(), ...(isMe ? {} : { role }) } }),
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
          <Button variant="primary" loading={save.isPending} disabled={!displayName.trim()} onClick={() => save.mutate()}>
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
        {save.error && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
      </div>
    </Modal>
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
