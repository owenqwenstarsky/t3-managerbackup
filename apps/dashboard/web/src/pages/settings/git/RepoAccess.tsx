/**
 * Settings → Git → Repository access: which repositories each person's environments
 * may reach through T3 Manager's git and Gitea gateway. Saved as one policy with
 * `PUT /api/git/access`, guarded by the settings version so two admins can't
 * silently overwrite each other.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { GitAccess, GitAccessResponse, PublicUser } from "../../../../../server/shared/types";
import { errorMessage, useToast } from "../../../components/feedback";
import { Button, Card, IconButton, Notice, SectionTitle, Select, Skeleton, cx, inputClass } from "../../../components/ui";
import { ApiError, api } from "../../../lib/api";
import { useUnsavedChangesGuard } from "../../../lib/hooks";
import { describeGlobs, formatRepoGlobs, parseRepoGlobs, sameGlobs, type GlobProblem } from "./globs";

type Draft = { defaultText: string; users: Record<string, string> };

function draftFrom(a: GitAccess): Draft {
  return { defaultText: formatRepoGlobs(a.defaultAllow), users: Object.fromEntries(Object.entries(a.users).map(([id, g]) => [id, formatRepoGlobs(g)])) };
}

function GlobEditor({ id, value, onChange, problems, globs, label }: { id: string; value: string; onChange: (v: string) => void; problems: GlobProblem[]; globs: string[]; label: string }) {
  return (
    <div>
      <textarea
        id={id}
        aria-label={label}
        className={cx(inputClass, "h-auto min-h-[76px] py-2 font-mono text-xs leading-relaxed resize-y")}
        rows={Math.min(8, Math.max(3, value.split("\n").length + 1))}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={"*\nbloxblast/*\nowner/repo"}
      />
      {problems.length > 0 ? (
        <ul className="mt-1.5 space-y-0.5 text-xs text-critical-ink">
          {problems.map((p) => (
            <li key={p.value} className="break-words">
              <span className="font-mono">{p.value}</span>: {p.reason}
            </li>
          ))}
        </ul>
      ) : (
        <p className={cx("mt-1.5 text-xs", globs.length ? "text-ink-3" : "text-ink-2")}>
          {globs.length === 0 ? "Empty: blocks every repository." : `Allows: ${describeGlobs(globs)}.`}
        </p>
      )}
    </div>
  );
}

export function RepoAccessCard({ version }: { version: number | undefined }) {
  const qc = useQueryClient();
  const toast = useToast();
  const access = useQuery({ queryKey: ["git-access"], queryFn: () => api<GitAccess>("/git/access"), refetchOnWindowFocus: false });
  const users = useQuery({ queryKey: ["users"], queryFn: () => api<PublicUser[]>("/users") });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [adding, setAdding] = useState("");
  const [conflict, setConflict] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);

  // Start (or restart after a reload) from what the server has.
  useEffect(() => {
    if (access.data) setDraft(draftFrom(access.data));
  }, [access.data]);

  const parsedDefault = useMemo(() => parseRepoGlobs(draft?.defaultText ?? ""), [draft?.defaultText]);
  const parsedUsers = useMemo(
    () => Object.fromEntries(Object.entries(draft?.users ?? {}).map(([id, text]) => [id, parseRepoGlobs(text)])),
    [draft?.users],
  );
  const saved = access.data;
  const dirty =
    !!saved &&
    !!draft &&
    (!sameGlobs(parsedDefault.globs, saved.defaultAllow) ||
      Object.keys(parsedUsers).length !== Object.keys(saved.users).length ||
      Object.entries(parsedUsers).some(([id, p]) => !saved.users[id] || !sameGlobs(p.globs, saved.users[id])));
  const invalid = parsedDefault.problems.length > 0 || Object.values(parsedUsers).some((p) => p.problems.length > 0);
  useUnsavedChangesGuard(dirty, "Your repository access changes aren't saved yet. Leave without saving?");

  const save = useMutation({
    mutationFn: (body: GitAccess) =>
      api<GitAccessResponse>("/git/access", {
        method: "PUT",
        body,
        headers: version === undefined ? undefined : { "If-Match": String(version) },
      }),
    onSuccess: (r) => {
      const { hubError: err, ...policy } = r;
      qc.setQueryData<GitAccess>(["git-access"], policy);
      // The settings version moved on; the next save needs the new one.
      qc.invalidateQueries({ queryKey: ["settings"] });
      setConflict(false);
      setHubError(err ?? null);
      toast.success("Repository access saved");
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) {
        setConflict(true);
        qc.invalidateQueries({ queryKey: ["settings"] });
        void access.refetch();
      }
    },
  });

  const userList = users.data ?? [];
  const nameOf = (id: string) => {
    const u = userList.find((x) => x.id === id);
    return u ? u.displayName || u.username : null;
  };
  const available = userList.filter((u) => !draft?.users[u.id]);
  const setUser = (id: string, text: string) => setDraft((d) => (d ? { ...d, users: { ...d.users, [id]: text } } : d));
  const removeUser = (id: string) =>
    setDraft((d) => {
      if (!d) return d;
      const next = { ...d.users };
      delete next[id];
      return { ...d, users: next };
    });

  const submit = () => {
    if (!draft || invalid) return;
    save.mutate({ defaultAllow: parsedDefault.globs, users: Object.fromEntries(Object.entries(parsedUsers).map(([id, p]) => [id, p.globs])) });
  };

  return (
    <Card className="p-5 space-y-5" id="section-git-access">
      <SectionTitle
        title="Repository access"
        subtitle="Agents in environments reach git servers and Gitea only through T3 Manager, which always refuses pushes to master, main and a repository's default branch. Here you choose which repositories each person's environments can use."
      />
      {conflict && (
        <Notice tone="warning" title="Someone else changed repository access" onDismiss={() => setConflict(false)}>
          Their version is loaded below. Make your changes again and save.
        </Notice>
      )}
      {hubError && (
        <Notice tone="warning" title="Saved, but environments haven't picked it up yet" onDismiss={() => setHubError(null)}>
          The MCP hub couldn't be updated: {hubError}. It gets the policy the next time it syncs.
        </Notice>
      )}
      {access.error ? (
        <Notice tone="critical" title="Could not load repository access" action={<Button size="sm" onClick={() => access.refetch()}>Retry</Button>}>
          {errorMessage(access.error)}
        </Notice>
      ) : !draft ? (
        <Skeleton className="h-40 rounded-lg" />
      ) : (
        <>
          <div>
            <label htmlFor="git-access-default" className="block text-sm font-semibold">
              Everyone
            </label>
            <p className="text-xs text-ink-3 mt-0.5 mb-2">
              One pattern per line, lowercase: <span className="font-mono">*</span> for every repository, <span className="font-mono">owner/*</span> for everything
              an owner has, or <span className="font-mono">owner/repo</span>. Applies to people without their own list below, and always to board workers.
            </p>
            <GlobEditor
              id="git-access-default"
              label="Repositories everyone can use"
              value={draft.defaultText}
              onChange={(v) => setDraft({ ...draft, defaultText: v })}
              problems={parsedDefault.problems}
              globs={parsedDefault.globs}
            />
          </div>

          <div>
            <h3 className="text-sm font-semibold">Per person</h3>
            <p className="text-xs text-ink-3 mt-0.5 mb-2">A person's own list replaces the one above for their environments. Remove it to go back to the list above.</p>
            {Object.keys(draft.users).length > 0 && (
              <div className="rounded-lg border border-line divide-y divide-line mb-3">
                {Object.keys(draft.users).map((id) => {
                  const name = nameOf(id);
                  const p = parsedUsers[id] ?? { globs: [], problems: [] };
                  return (
                    <div key={id} className="px-3.5 py-3 space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 text-[13px] font-medium truncate">
                          {name ?? <span className="font-mono text-xs text-ink-3">{id} (removed user)</span>}
                        </div>
                        <IconButton label={`Remove the list for ${name ?? id}`} icon={<Trash2 className="size-4" />} onClick={() => removeUser(id)} />
                      </div>
                      <GlobEditor
                        id={`git-access-${id}`}
                        label={`Repositories ${name ?? id} can use`}
                        value={draft.users[id]}
                        onChange={(v) => setUser(id, v)}
                        problems={p.problems}
                        globs={p.globs}
                      />
                    </div>
                  );
                })}
              </div>
            )}
            {users.error ? (
              <p className="text-xs text-critical-ink">Couldn't load people: {errorMessage(users.error)}</p>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  label="Person"
                  className="min-w-0 max-w-full flex-1 sm:flex-none sm:w-64"
                  value={adding}
                  onChange={setAdding}
                  disabled={!users.data || available.length === 0}
                  options={[
                    { value: "", label: users.data ? (available.length ? "Choose a person…" : "Everyone has their own list") : "Loading people…" },
                    ...available.map((u) => ({ value: u.id, label: u.displayName && u.displayName !== u.username ? `${u.displayName} (${u.username})` : u.username })),
                  ]}
                />
                <Button
                  size="sm"
                  icon={<Plus className="size-4" />}
                  disabled={!adding}
                  onClick={() => {
                    // Start from the shared list so narrowing it is the easy path.
                    setUser(adding, formatRepoGlobs(parsedDefault.globs));
                    setAdding("");
                  }}
                >
                  Give their own list
                </Button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" size="sm" icon={<ShieldCheck className="size-4" />} disabled={!dirty || invalid} loading={save.isPending} onClick={submit}>
              Save access
            </Button>
            {dirty && (
              <Button size="sm" variant="ghost" onClick={() => saved && setDraft(draftFrom(saved))}>
                Discard changes
              </Button>
            )}
            {invalid && <span className="text-xs text-critical-ink">Fix the patterns marked above to save.</span>}
          </div>
          {save.error && !(save.error instanceof ApiError && save.error.status === 409) && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
        </>
      )}
    </Card>
  );
}
