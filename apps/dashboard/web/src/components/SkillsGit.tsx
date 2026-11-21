/**
 * Skills → Sync from Git: the repository, branch and folder the global skills
 * come from, the environment that fetches them, and the last sync.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GitBranch, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { WORKER_POOL, WORKER_POOL_LABEL } from "../../../server/shared/workers";
import type { EnvSummary } from "../../../server/shared/types";
import { errorMessage, useToast } from "./feedback";
import { Button, Card, Field, Notice, RelativeTime, SectionTitle, Select, Toggle, cx, inputClass } from "./ui";
import { api } from "../lib/api";

export interface SkillsGitView {
  enabled: boolean;
  url: string;
  branch: string;
  path: string;
  env: string;
  managed: string[];
  lastSha?: string;
  lastSyncAt?: number;
  lastError?: string;
  webhookSecret: string;
}

export function SkillsGitCard({ git, onState }: { git: SkillsGitView; onState: (state: unknown) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const envsQ = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const [open, setOpen] = useState(git.enabled || !!git.url);
  const [d, setD] = useState({ enabled: git.enabled, url: git.url, branch: git.branch, path: git.path, env: git.env });
  useEffect(() => setD({ enabled: git.enabled, url: git.url, branch: git.branch, path: git.path, env: git.env }), [git.enabled, git.url, git.branch, git.path, git.env]);
  const dirty = d.enabled !== git.enabled || d.url !== git.url || d.branch !== git.branch || d.path !== git.path || d.env !== git.env;
  const done = (r: unknown) => {
    onState(r);
    void qc.invalidateQueries({ queryKey: ["skills"] });
  };
  const save = useMutation({
    mutationFn: () => api("/skills/git", { method: "PUT", body: d }),
    onSuccess: (r) => {
      done(r);
      toast.success(d.enabled ? "Saved; syncing now" : "Saved");
    },
  });
  const sync = useMutation({
    mutationFn: () => api<{ result?: { added: string[]; updated: string[]; removed: string[]; changed: boolean } }>("/skills/git/sync", { method: "POST" }),
    onSuccess: (r) => {
      done(r);
      const x = r.result;
      toast.success(x?.changed ? `Synced: ${x.added.length} added, ${x.updated.length} updated, ${x.removed.length} removed` : "Already up to date");
    },
    onError: (e) => toast.error("Sync failed", errorMessage(e)),
  });
  const workers = (envsQ.data ?? []).filter((e) => e.role === "worker");
  const envOptions = [
    { value: "", label: "Pick an environment…" },
    { value: WORKER_POOL, label: `${WORKER_POOL_LABEL}${workers.length ? `: ${workers.length}` : ": none yet"}` },
    ...(envsQ.data ?? []).map((e) => ({ value: e.name, label: `${e.name}${e.role === "worker" ? " (worker)" : ""}` })),
  ];
  const hook = `${window.location.origin}/api/hooks/skills`;

  return (
    <Card className="p-5">
      <SectionTitle
        title={
          <span className="inline-flex items-center gap-2">
            <GitBranch className="size-4 text-ink-3" />
            Sync from Git
          </span>
        }
        subtitle="Keep the skills in a repository, so changes go through pull requests and history. Each folder with a SKILL.md in the chosen folder becomes a skill; skills made here are kept, and skills that leave the repository are removed."
        action={
          !open && (
            <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
              Set up
            </Button>
          )
        }
      />
      {open && (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-sm font-medium">{d.enabled ? "On" : "Off"}</div>
              <div className="text-xs text-ink-3">Checks the branch every 10 minutes, and right away on a push webhook.</div>
            </div>
            <Toggle checked={d.enabled} onChange={(v) => setD((x) => ({ ...x, enabled: v }))} label="Sync skills from Git" />
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Repository" hint="HTTPS clone URL. The fetching environment's git tokens (Settings → Git) are used.">
              <input className={cx(inputClass, "font-mono text-xs")} placeholder="https://git.example.com/team/agent-skills.git" value={d.url} onChange={(e) => setD((x) => ({ ...x, url: e.target.value }))} />
            </Field>
            <Field label="Fetched in" hint="Where git runs (no tokens live in the dashboard). A worker keeps it out of people's environments.">
              <Select value={d.env} onChange={(v) => setD((x) => ({ ...x, env: v }))} options={envOptions} className="w-full" label="Environment that fetches" />
            </Field>
            <Field label="Branch" hint="Empty: the repository's default branch.">
              <input className={cx(inputClass, "font-mono text-xs")} placeholder="main" value={d.branch} onChange={(e) => setD((x) => ({ ...x, branch: e.target.value }))} />
            </Field>
            <Field label="Folder" hint="Where the skill folders are; empty: the repository's root.">
              <input className={cx(inputClass, "font-mono text-xs")} placeholder="skills" value={d.path} onChange={(e) => setD((x) => ({ ...x, path: e.target.value }))} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
              Save
            </Button>
            <Button size="sm" variant="ghost" icon={<RefreshCw className="size-4" />} disabled={dirty || !git.url || !git.env} loading={sync.isPending} onClick={() => sync.mutate()}>
              Sync now
            </Button>
            <span className="text-xs text-ink-3">
              {git.lastSyncAt ? (
                <>
                  Last sync <RelativeTime value={git.lastSyncAt} />
                  {git.lastSha && (
                    <>
                      {" "}at <span className="font-mono">{git.lastSha.slice(0, 12)}</span>
                    </>
                  )}
                  , {git.managed.length} skill{git.managed.length === 1 ? "" : "s"} from Git.
                </>
              ) : (
                "Not synced yet."
              )}
            </span>
          </div>
          {git.lastError && <Notice tone="warning">{git.lastError}</Notice>}
          {save.error && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
          <details className="text-xs text-ink-3">
            <summary className="cursor-pointer">Push webhook</summary>
            <p className="mt-2">
              In the repository's settings, add a webhook for push events to <span className="font-mono text-ink-2">{hook}</span> with this secret:{" "}
              <span className="font-mono text-ink-2 break-all">{git.webhookSecret}</span>
            </p>
          </details>
          <p className="text-xs text-ink-3">
            A skill can be limited to some environments with <span className="font-mono">t3m-scope:</span> in its SKILL.md frontmatter, e.g.{" "}
            <span className="font-mono">t3m-scope: role:worker, feature:ptero</span>. Tags: <span className="font-mono">env:&lt;name&gt;</span>,{" "}
            <span className="font-mono">owner:&lt;username&gt;</span>, <span className="font-mono">role:person</span> or <span className="font-mono">role:worker</span>,{" "}
            <span className="font-mono">feature:ptero</span>, <span className="font-mono">feature:sandbox</span>, <span className="font-mono">feature:codemap</span>.
          </p>
        </div>
      )}
    </Card>
  );
}
