import { WORKER_POOL, WORKER_POOL_LABEL } from "../../../server/shared/workers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, FileText, Map as MapIcon, MoreHorizontal, Play, Plus, RefreshCw, RotateCcw, Square, Trash2, Wand2, Webhook } from "lucide-react";
import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { CodemapRepoStatus, CodemapsReply, CodemapView, EnvSummary, McpHubSyncResult, PublicCodemapRepo, PublicCodemaps } from "../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import {
  Button,
  Card,
  CopyButton,
  EmptyState,
  Field,
  Menu,
  Modal,
  Notice,
  PageHeader,
  RelativeTime,
  SectionTitle,
  Segmented,
  Select,
  Skeleton,
  StatusBadge,
  Toggle,
  UpdatedAt,
  inputClass,
  type Tone,
} from "../components/ui";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { useDocumentTitle } from "../lib/hooks";

const short = (sha?: string) => (sha ? sha.slice(0, 7) : "–");

const STATUS: Record<CodemapRepoStatus, { tone: Tone; label: string }> = {
  mapping: { tone: "info", label: "Mapping" },
  current: { tone: "good", label: "Current" },
  pending: { tone: "warning", label: "Behind" },
  failed: { tone: "critical", label: "Failed" },
  "no-map": { tone: "neutral", label: "No map yet" },
  unknown: { tone: "neutral", label: "Not checked" },
};

function webhookUrl(id: string): string {
  return `${window.location.origin}/api/hooks/codemap/${id}`;
}

function HubSyncNotice({ sync }: { sync: McpHubSyncResult }) {
  return (
    <div className="space-y-2">
      {sync.hubError && (
        <Notice tone="warning" title="The MCP hub wasn't updated">
          {sync.hubError}
        </Notice>
      )}
      {sync.error && <Notice tone="warning">{sync.error}</Notice>}
      {sync.failed.length > 0 && (
        <Notice tone="warning" title="Some environments weren't updated">
          {sync.failed.map((f) => `${f.env}: ${f.error}`).join("; ")}
        </Notice>
      )}
      {sync.outdated.length > 0 && (
        <Notice tone="warning" title="Some environments run an image without the code map tools">
          {sync.outdated.join(", ")}. Rebuild the image with <code className="font-mono text-xs">docker compose build t3-env-image</code>, then update these
          environments from the Environments page.
        </Notice>
      )}
    </div>
  );
}

// --- settings ----------------------------------------------------------------------

function SettingsCard({ d, hubConfigured, onReply }: { d: PublicCodemaps; hubConfigured: boolean; onReply: (r: CodemapsReply) => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const envsQ = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const [enabled, setEnabled] = useState(d.enabled);
  const [mapperEnv, setMapperEnv] = useState(d.mapperEnv);
  const [provider, setProvider] = useState(d.model.provider);
  const [model, setModel] = useState(d.model.model);
  const [fastMode, setFastMode] = useState(d.model.fastMode);
  const [pollMinutes, setPollMinutes] = useState(String(d.pollMinutes));
  const [debounceSeconds, setDebounceSeconds] = useState(String(d.debounceSeconds));
  const [runTimeoutMinutes, setRunTimeoutMinutes] = useState(String(d.runTimeoutMinutes));
  useEffect(() => {
    setEnabled(d.enabled);
    setMapperEnv(d.mapperEnv);
    setProvider(d.model.provider);
    setModel(d.model.model);
    setFastMode(d.model.fastMode);
    setPollMinutes(String(d.pollMinutes));
    setDebounceSeconds(String(d.debounceSeconds));
    setRunTimeoutMinutes(String(d.runTimeoutMinutes));
    // Only the saved settings: repo status and poll times change on every refetch and mustn't wipe unsaved edits.
  }, [d.enabled, d.mapperEnv, d.model.provider, d.model.model, d.model.fastMode, d.pollMinutes, d.debounceSeconds, d.runTimeoutMinutes]);

  const dirty =
    enabled !== d.enabled ||
    mapperEnv !== d.mapperEnv ||
    provider !== d.model.provider ||
    model !== d.model.model ||
    fastMode !== d.model.fastMode ||
    pollMinutes !== String(d.pollMinutes) ||
    debounceSeconds !== String(d.debounceSeconds) ||
    runTimeoutMinutes !== String(d.runTimeoutMinutes);

  const save = useMutation({
    mutationFn: () =>
      api<CodemapsReply>("/codemaps", {
        method: "PUT",
        body: {
          enabled,
          mapperEnv,
          model: { provider: provider.trim(), model: model.trim(), fastMode },
          pollMinutes: Number(pollMinutes),
          debounceSeconds: Number(debounceSeconds),
          runTimeoutMinutes: Number(runTimeoutMinutes),
        },
      }),
    onSuccess: (r) => {
      onReply(r);
      toast.success("Code map settings saved");
    },
    onError: (e) => toast.error("Couldn't save", errorMessage(e)),
  });
  const regenerate = useMutation({
    mutationFn: () => api<CodemapsReply>("/codemaps/webhook-secret", { method: "POST" }),
    onSuccess: (r) => {
      onReply(r);
      toast.success("New webhook secret", "Update it in every Gitea webhook that calls the dashboard.");
    },
    onError: (e) => toast.error("Couldn't change the secret", errorMessage(e)),
  });

  const workers = (envsQ.data ?? []).filter((e) => e.role === "worker");
  const envOptions = [
    { value: "", label: "Pick an environment…" },
    { value: WORKER_POOL, label: `${WORKER_POOL_LABEL}${workers.length ? `: ${workers.length}` : ": none yet"}` },
    ...(envsQ.data ?? []).map((e) => ({ value: e.name, label: `${e.name}${e.role === "worker" ? " (worker)" : ""}${e.dockerState === "running" ? "" : ` (${e.dockerState})`}` })),
  ];
  if (mapperEnv && !envOptions.some((o) => o.value === mapperEnv)) envOptions.push({ value: mapperEnv, label: `${mapperEnv} (missing)` });

  return (
    <Card className="p-5 space-y-5">
      <SectionTitle
        title="Settings"
        subtitle="Mapping runs are T3 threads in one environment you pick. They read the commits and edit the map in place."
        action={
          <div className="flex items-center gap-2 text-sm">
            <span className="text-ink-2">{enabled ? "On" : "Off"}</span>
            <Toggle checked={enabled} onChange={setEnabled} label="Code maps on" disabled={!hubConfigured} />
          </div>
        }
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Mapper environment" hint="Clones go to /home/dev/codemaps there. It must be running for polls and runs.">
          <Select value={mapperEnv} onChange={setMapperEnv} options={envOptions} className="w-full" label="Mapper environment" />
        </Field>
        <div className="grid grid-cols-[1fr_1.4fr] gap-2">
          <Field label="Provider" hint="T3 provider instance">
            <input className={inputClass} value={provider} onChange={(e) => setProvider(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Model">
            <input className={inputClass} value={model} onChange={(e) => setModel(e.target.value)} spellCheck={false} />
          </Field>
        </div>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2 sm:col-span-2">
          <div>
            <div className="text-[13px] font-medium">Fast mode</div>
            <div className="text-xs text-ink-3">Runs are small diffs, so speed matters more than depth.</div>
          </div>
          <Toggle checked={fastMode} onChange={setFastMode} label="Fast mode" />
        </div>
        <Field label="Check branches every (minutes)">
          <input className={inputClass} type="number" min={1} max={120} value={pollMinutes} onChange={(e) => setPollMinutes(e.target.value)} />
        </Field>
        <Field label="Wait after a push (seconds)" hint="Pushes within this window are mapped by one run.">
          <input className={inputClass} type="number" min={0} max={3600} value={debounceSeconds} onChange={(e) => setDebounceSeconds(e.target.value)} />
        </Field>
        <Field label="Give up on a run after (minutes)">
          <input className={inputClass} type="number" min={5} max={180} value={runTimeoutMinutes} onChange={(e) => setRunTimeoutMinutes(e.target.value)} />
        </Field>
      </div>

      <div className="rounded-lg border border-line p-3.5 space-y-2">
        <div className="flex items-center gap-2 text-[13px] font-medium">
          <Webhook className="size-4 text-ink-3" /> Gitea webhook (optional)
        </div>
        <p className="text-xs text-ink-3 leading-relaxed">
          Polling already finds new commits. For instant runs, add a webhook in each repository (Settings → Webhooks → Gitea) with the repository's URL from its
          menu below, content type <code className="font-mono">application/json</code>, this secret and the Push event. Gitea must be able to reach this
          dashboard. The payload is ignored: a call only triggers a check of the branch.
        </p>
        {d.webhookSecret ? (
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md bg-surface-2 px-2 py-1.5 font-mono text-xs">{d.webhookSecret}</code>
            <CopyButton text={d.webhookSecret} label="Copy secret" />
            <Button
              size="sm"
              variant="ghost"
              loading={regenerate.isPending}
              onClick={async () => {
                if (await confirm({ title: "Make a new webhook secret?", body: "Webhooks that use the old secret stop working until you update them.", confirmLabel: "Make a new secret" })) regenerate.mutate();
              }}
            >
              New secret
            </Button>
          </div>
        ) : (
          <p className="text-xs text-ink-3">A secret is made when you first save or add a repository.</p>
        )}
      </div>

      <div className="flex justify-end">
        <Button variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
          Save
        </Button>
      </div>
    </Card>
  );
}

// --- repos -------------------------------------------------------------------------

function AddRepoModal({ open, onClose, onReply }: { open: boolean; onClose: () => void; onReply: (r: CodemapsReply) => void }) {
  const toast = useToast();
  const [cloneUrl, setCloneUrl] = useState("");
  const [title, setTitle] = useState("");
  const [branch, setBranch] = useState("");
  const add = useMutation({
    mutationFn: () => api<CodemapsReply>("/codemaps/repos", { body: { cloneUrl, title: title || undefined, defaultBranch: branch || undefined } }),
    onSuccess: (r) => {
      onReply(r);
      toast.success("Repository added", r.codemaps.enabled ? "Its first map starts after the branch is checked." : "Turn code maps on to start mapping it.");
      setCloneUrl("");
      setTitle("");
      setBranch("");
      onClose();
    },
    onError: (e) => toast.error("Couldn't add it", errorMessage(e)),
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Track a repository"
      subtitle="Its default branch gets a shared map, updated after every change."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={add.isPending} disabled={!cloneUrl.trim()} onClick={() => add.mutate()}>
            Track
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (cloneUrl.trim()) add.mutate();
        }}
      >
        <Field label="HTTPS clone URL" hint="Fetched in the mapper environment with the tokens from Settings → Git.">
          <input className={inputClass} value={cloneUrl} onChange={(e) => setCloneUrl(e.target.value)} placeholder="https://git.example.com/owner/repo.git" autoFocus spellCheck={false} />
        </Field>
        <Field label="Name (optional)">
          <input className={inputClass} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="The repository's name" />
        </Field>
        <Field label="Branch (optional)" hint="Empty: the repository's default branch.">
          <input className={inputClass} value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="master" spellCheck={false} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function MapModal({ repo, onClose, onReply }: { repo: PublicCodemapRepo | null; onClose: () => void; onReply: (r: CodemapsReply) => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [revision, setRevision] = useState<string>("");
  const [view, setView] = useState<"rendered" | "markdown">("rendered");
  const [part, setPart] = useState("");
  useEffect(() => {
    setRevision("");
    setPart("");
  }, [repo?.id]);
  const q = useQuery({
    queryKey: ["codemap", repo?.id, revision],
    queryFn: () => api<CodemapView>(`/codemaps/repos/${repo?.id}/map${revision ? `?revision=${revision}` : ""}`),
    enabled: !!repo,
  });
  const rollback = useMutation({
    mutationFn: (rev: number) => api<CodemapsReply>(`/codemaps/repos/${repo?.id}/rollback`, { body: { revision: rev } }),
    onSuccess: (r) => {
      onReply(r);
      setRevision("");
      toast.success("Rolled back", "Agents get that version from now on.");
    },
    onError: (e) => toast.error("Couldn't roll back", errorMessage(e)),
  });
  const d = q.data;
  const latest = d?.history[0]?.revision;
  const viewingOld = !!revision && Number(revision) !== latest;
  return (
    <Modal
      open={!!repo}
      onClose={onClose}
      width="max-w-4xl"
      title={repo ? `Code map: ${repo.title}` : ""}
      subtitle={d?.meta ? `Revision ${d.meta.revision} · commit ${short(d.meta.commit)} · ${(d.meta.bytes / 1024).toFixed(1)} KB` : undefined}
      footer={
        viewingOld ? (
          <Button
            icon={<RotateCcw className="size-4" />}
            loading={rollback.isPending}
            disabled={!!repo?.run}
            onClick={async () => {
              if (await confirm({ title: `Roll back to revision ${revision}?`, body: "It's published again as a new revision, describing its own commit. The next run updates it from there." }))
                rollback.mutate(Number(revision));
            }}
          >
            Roll back to this revision
          </Button>
        ) : undefined
      }
    >
      {q.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : q.error ? (
        <Notice tone="warning">{errorMessage(q.error)}</Notice>
      ) : !d?.map ? (
        <p className="text-sm text-ink-3">There's no map yet.</p>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Select
              value={revision}
              onChange={setRevision}
              label="Revision"
              options={[
                { value: "", label: "Latest" },
                ...d.history.map((h) => ({ value: String(h.revision), label: `Revision ${h.revision} · ${short(h.commit)} · ${new Date(h.mappedAt).toLocaleString()}` })),
              ]}
            />
            {Object.keys(d.parts ?? {}).length > 0 && (
              <Select
                value={d.parts?.[part] !== undefined ? part : ""}
                onChange={setPart}
                label="Document"
                options={[{ value: "", label: "Main map" }, ...Object.keys(d.parts ?? {}).sort().map((p) => ({ value: p, label: `Part: ${p}` }))]}
              />
            )}
            <Segmented value={view} onChange={setView} label="View" options={[{ value: "rendered", label: "Rendered" }, { value: "markdown", label: "Markdown" }]} />
          </div>
          {d.meta?.summary && <p className="rounded-lg bg-surface-2 px-3 py-2 text-[13px] text-ink-2">{d.meta.summary}</p>}
          <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-line p-4">
            {view === "rendered" ? (
              <div className="md-preview">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{(part && d.parts?.[part]) || d.map}</ReactMarkdown>
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{(part && d.parts?.[part]) || d.map}</pre>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function RepoCard({ r, enabled, onView, onReply }: { r: PublicCodemapRepo; enabled: boolean; onView: () => void; onReply: (r: CodemapsReply) => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [showRuns, setShowRuns] = useState(false);
  const act = useMutation({
    mutationFn: (a: { path: string; method?: string; body?: unknown }) => api<CodemapsReply>(a.path, { method: a.method ?? "POST", body: a.body ?? {} }),
    onSuccess: onReply,
    onError: (e) => toast.error("That didn't work", errorMessage(e)),
  });
  const st = STATUS[r.status];
  const base = `/codemaps/repos/${r.id}`;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{r.title}</h3>
            <StatusBadge tone={st.tone} label={st.label} />
            {r.rebuildRequested && !r.run && <StatusBadge tone="neutral" label="Rebuild queued" />}
          </div>
          <div className="mt-0.5 truncate font-mono text-xs text-ink-3" title={r.cloneUrl}>
            {r.cloneUrl}
            {r.branch || r.defaultBranch ? ` · ${r.branch || r.defaultBranch}` : ""}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button size="sm" icon={<FileText className="size-4" />} onClick={onView} disabled={!r.meta && !r.mappedSha}>
            View map
          </Button>
          {r.run ? (
            <Button size="sm" variant="ghost" icon={<Square className="size-4" />} loading={act.isPending} onClick={() => act.mutate({ path: `${base}/cancel` })}>
              Cancel
            </Button>
          ) : (
            <Button size="sm" variant="ghost" icon={<Play className="size-4" />} disabled={!enabled} loading={act.isPending} onClick={() => act.mutate({ path: `${base}/map` })}>
              Map now
            </Button>
          )}
          <Menu
            label="More"
            icon={<MoreHorizontal className="size-4" />}
            items={[
              {
                label: "Rebuild from scratch",
                hint: "Rewrites the whole map on the next run",
                icon: <Wand2 className="size-4" />,
                disabled: !enabled || !!r.run,
                onClick: async () => {
                  if (await confirm({ title: `Rebuild the ${r.title} map?`, body: "The next run explores the whole repository and writes a new map. That costs more than an update.", confirmLabel: "Rebuild" }))
                    act.mutate({ path: `${base}/map`, body: { rebuild: true } });
                },
              },
              {
                label: "Copy webhook URL",
                icon: <Webhook className="size-4" />,
                onClick: async () => {
                  if (await copyText(webhookUrl(r.id))) toast.success("Webhook URL copied");
                  else toast.error("Couldn't copy", webhookUrl(r.id));
                },
              },
              {
                label: "Stop tracking",
                hint: "Deletes its map and history",
                icon: <Trash2 className="size-4" />,
                danger: true,
                onClick: async () => {
                  if (await confirm({ title: `Stop tracking ${r.title}?`, body: "Its map and history are deleted, and agents stop getting it. The clone in the mapper environment stays.", confirmLabel: "Stop tracking", danger: true }))
                    act.mutate({ path: base, method: "DELETE", body: undefined });
                },
              },
            ]}
          />
        </div>
      </div>

      <dl className="mt-3 grid gap-x-6 gap-y-1.5 text-[13px] sm:grid-cols-3">
        <div>
          <dt className="text-xs text-ink-3">Map</dt>
          <dd>
            {r.meta ? (
              <>
                <span className="font-mono">{short(r.meta.commit)}</span> · rev {r.meta.revision} · <RelativeTime value={r.meta.mappedAt} />
                {r.meta.parts?.length ? <> · {r.meta.parts.length} part{r.meta.parts.length === 1 ? "" : "s"}</> : null}
              </>
            ) : r.mappedSha ? (
              <span className="font-mono">{short(r.mappedSha)}</span>
            ) : (
              "none yet"
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-ink-3">Branch head</dt>
          <dd>
            {r.headSha ? (
              <>
                <span className="font-mono">{short(r.headSha)}</span> · checked <RelativeTime value={r.headSeenAt} />
              </>
            ) : (
              "not checked yet"
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-ink-3">{r.run ? "Running" : "Last run"}</dt>
          <dd>
            {r.run ? (
              <span className="inline-flex flex-wrap items-center gap-1">
                {r.run.rebuild ? "full map" : `${short(r.run.baseSha)} → ${short(r.run.targetSha)}`} · <RelativeTime value={r.run.startedAt} prefix="started" />
                {r.run.threadUrl && (
                  <a className="inline-flex items-center gap-0.5 text-accent hover:underline" href={r.run.threadUrl} target="_blank" rel="noreferrer">
                    thread <ExternalLink className="size-3" />
                  </a>
                )}
              </span>
            ) : r.runs[0] ? (
              <span>
                {r.runs[0].result} · <RelativeTime value={r.runs[0].at} />
              </span>
            ) : (
              "–"
            )}
          </dd>
        </div>
      </dl>

      {r.lastError && (
        <p className="mt-3 rounded-lg px-3 py-2 text-[13px] text-ink-2" style={{ borderLeft: "3px solid var(--warning)", background: "var(--surface-2)" }}>
          {r.lastError}
        </p>
      )}
      {r.pathCheck && r.pathCheck.total > 0 && (
        <p className="mt-2 text-xs text-ink-3" title={r.pathCheck.missing.join("\n") || undefined}>
          {r.pathCheck.missing.length
            ? `${r.pathCheck.missing.length} of ${r.pathCheck.total} cited paths don't exist at ${short(r.pathCheck.commit)}${r.fixPathsQueued ? "; a run to fix them is queued" : ""}: ${r.pathCheck.missing.slice(0, 3).join(", ")}${r.pathCheck.missing.length > 3 ? ", …" : ""}`
            : `All ${r.pathCheck.total} cited paths exist at ${short(r.pathCheck.commit)}.`}
        </p>
      )}
      {r.meta?.summary && !r.run && <p className="mt-2 text-xs text-ink-3 line-clamp-2">Last change: {r.meta.summary}</p>}

      {r.runs.length > 0 && (
        <div className="mt-3">
          <button type="button" className="text-xs text-ink-3 hover:text-ink" onClick={() => setShowRuns((v) => !v)} aria-expanded={showRuns}>
            {showRuns ? "Hide" : "Show"} recent runs ({r.runs.length})
          </button>
          {showRuns && (
            <ul className="mt-2 space-y-1 text-xs">
              {r.runs.map((x) => (
                <li key={`${x.at}-${x.targetSha}`} className="flex flex-wrap items-baseline gap-x-2">
                  <span className={x.result === "published" ? "text-good-ink" : x.result === "failed" ? "text-critical-ink" : "text-ink-3"}>{x.result}</span>
                  <span className="font-mono">{short(x.targetSha)}</span>
                  {x.rebuild && <span className="text-ink-3">full map</span>}
                  <RelativeTime value={x.at} />
                  {x.threadUrl && (
                    <a className="text-accent hover:underline" href={x.threadUrl} target="_blank" rel="noreferrer">
                      thread
                    </a>
                  )}
                  {x.detail && <span className="basis-full text-ink-3">{x.detail}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

// --- page --------------------------------------------------------------------------

export function CodeMapsPage() {
  useDocumentTitle("Code maps");
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["codemaps"], queryFn: () => api<CodemapsReply>("/codemaps"), refetchInterval: 15_000 });
  const [adding, setAdding] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [sync, setSync] = useState<McpHubSyncResult | null>(null);
  const onReply = (r: CodemapsReply) => {
    qc.setQueryData(["codemaps"], r);
    void qc.invalidateQueries({ queryKey: ["codemap"] });
    const s = r.sync;
    setSync(s && (s.hubError || s.error || s.failed.length || s.outdated.length) ? s : null);
  };
  const data = q.data;
  const d = data?.codemaps;
  const viewingRepo = d?.repos.find((r) => r.id === viewing) ?? null;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Code maps"
        description="One shared map per repository, kept current as its default branch changes. Agents read it with codemap_get instead of exploring the repo."
        meta={q.dataUpdatedAt ? <UpdatedAt at={q.dataUpdatedAt} fetching={q.isFetching} /> : undefined}
        actions={
          <>
            <Button variant="ghost" icon={<RefreshCw className="size-4" />} onClick={() => void q.refetch()}>
              Refresh
            </Button>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding(true)} disabled={!d}>
              Track repository
            </Button>
          </>
        }
      />

      {q.error && <Notice tone="critical">{errorMessage(q.error)}</Notice>}
      {data && !data.mcpHubConfigured && (
        <Notice tone="warning" title="The MCP hub isn't set up">
          Code maps are served by the MCP hub. Set <code className="font-mono text-xs">MCP_HUB_MANAGEMENT_PASSWORD</code> in deploy/.env and run{" "}
          <code className="font-mono text-xs">docker compose up -d</code>.
        </Notice>
      )}
      {data?.hubError && (
        <Notice tone="warning" title="Couldn't read the maps from the MCP hub">
          {data.hubError}
        </Notice>
      )}
      {d?.enabled && d.pollError && (
        <Notice tone="warning" title="Branches aren't being checked">
          {d.pollError}.
        </Notice>
      )}
      {sync && <HubSyncNotice sync={sync} />}

      {!d ? (
        <div className="space-y-3">
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <>
          <div className="space-y-3">
            <SectionTitle
              title="Repositories"
              subtitle={d.enabled ? `Checked every ${d.pollMinutes} min${d.lastPollAt ? `, last ${new Date(d.lastPollAt).toLocaleTimeString()}` : ""}.` : "Code maps are off: nothing is mapped and agents don't get the tools."}
            />
            {d.repos.length === 0 ? (
              <EmptyState
                icon={<MapIcon className="size-6" />}
                title="No repositories tracked"
                action={
                  <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
                    Track repository
                  </Button>
                }
              >
                Track a repository and its default branch gets a map that every agent can read in one call. Each push updates it in place.
              </EmptyState>
            ) : (
              d.repos.map((r) => <RepoCard key={r.id} r={r} enabled={d.enabled} onView={() => setViewing(r.id)} onReply={onReply} />)
            )}
          </div>
          <SettingsCard d={d} hubConfigured={data.mcpHubConfigured} onReply={onReply} />
        </>
      )}

      <AddRepoModal open={adding} onClose={() => setAdding(false)} onReply={onReply} />
      <MapModal repo={viewingRepo} onClose={() => setViewing(null)} onReply={onReply} />
    </div>
  );
}
