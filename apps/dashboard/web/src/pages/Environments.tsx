import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpCircle,
  BarChart3,
  Bot,
  Boxes,
  ExternalLink,
  FileText,
  Gauge,
  Laptop,
  LogIn,
  Moon,
  MoreHorizontal,
  Play,
  Plus,
  QrCode,
  RotateCw,
  Search,
  Server,
  Smartphone,
  Square,
  Sun,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EnvPhase, EnvSummary, McpHubSyncResult, PairLink, PairedSession, PublicUser, ResourceUsage, Settings, UserUsage } from "../../../server/shared/types";
import { AsleepNote, EnvUsageMeters, HostSummary, ResourcesModal, type EnvUsage } from "../components/EnvResources";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import {
  Button,
  CopyButton,
  EmptyState,
  Field,
  Menu,
  Modal,
  Notice,
  PageHeader,
  RelativeTime,
  Select,
  Skeleton,
  Spinner,
  StatusBadge,
  UpdatedAt,
  cx,
  inputClass,
  type Tone,
} from "../components/ui";
import { api } from "../lib/api";
import { num, usd } from "../lib/format";
import { useDocumentTitle, useHashParams } from "../lib/hooks";
import { useIsAdmin } from "../lib/session";

const PHASE: Record<EnvPhase, { tone: Tone; label: string }> = {
  creating: { tone: "info", label: "Creating" },
  starting: { tone: "info", label: "Starting" },
  joining: { tone: "info", label: "Joining tailnet" },
  "needs-login": { tone: "warning", label: "Needs tailnet login" },
  "serve-failed": { tone: "serious", label: "HTTPS not available" },
  ready: { tone: "good", label: "Ready" },
  stopped: { tone: "neutral", label: "Stopped" },
  error: { tone: "critical", label: "Problem" },
};

type StatusFilter = "all" | "ready" | "starting" | "attention" | "stopped";
const STATUS_FILTER: Record<StatusFilter, { label: string; phases?: EnvPhase[] }> = {
  all: { label: "All statuses" },
  ready: { label: "Ready", phases: ["ready"] },
  starting: { label: "Starting", phases: ["creating", "starting", "joining"] },
  attention: { label: "Needs attention", phases: ["needs-login", "serve-failed", "error"] },
  stopped: { label: "Stopped", phases: ["stopped"] },
};
/** Problems first, then things in progress, then healthy, then stopped. */
const PHASE_ORDER: EnvPhase[] = ["error", "needs-login", "serve-failed", "creating", "starting", "joining", "ready", "stopped"];
type SortKey = "name" | "created" | "status" | "usage";

interface SystemStatus {
  docker: boolean;
  proxy: boolean;
  proxyConfigured: boolean;
  image: { name: string; built: boolean };
  tsAuthKeySet: boolean;
}

interface WindowRow {
  value: string;
  label: string;
  windows: Record<string, { total: number; requests: number }>;
}

type EnvAction = "start" | "stop" | "restart";
const ACTION_DONE: Record<EnvAction, string> = { start: "started", stop: "stopped", restart: "restarted" };

export function EnvironmentsPage({ onOpenUsage }: { onOpenUsage: (env: string) => void }) {
  useDocumentTitle("Environments");
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const isAdmin = useIsAdmin();
  const envs = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs"), refetchInterval: 3000 });
  // System status, settings and usage by environment are for admins.
  const status = useQuery({ queryKey: ["status"], queryFn: () => api<SystemStatus>("/status"), refetchInterval: 15_000, enabled: isAdmin });
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: () => api<Settings>("/settings"), enabled: isAdmin });
  // Users: say so when their limit has paused their environments.
  const myUsage = useQuery({ queryKey: ["me-usage"], queryFn: () => api<UserUsage>("/me/usage"), enabled: !isAdmin, refetchInterval: 30_000 });
  const ptero = settingsQ.data?.ptero;
  const pteroEnabled = !!ptero?.enabled;
  const usage = useQuery({
    queryKey: ["windows", "key"],
    queryFn: () => api<{ rows: WindowRow[] }>("/usage/windows?dim=key"),
    refetchInterval: 30_000,
    enabled: isAdmin && !!status.data?.proxy,
  });
  const usageByEnv = useMemo(() => new Map((usage.data?.rows ?? []).map((r) => [r.label, r.windows])), [usage.data]);
  // CPU, memory and disk (everyone sees their own environments; host figures are for admins).
  const resourcesQ = useQuery({ queryKey: ["resources-usage"], queryFn: () => api<ResourceUsage>("/resources/usage"), refetchInterval: 15_000 });
  const liveByEnv = useMemo(() => new Map((resourcesQ.data?.envs ?? []).map((e) => [e.name, e])), [resourcesQ.data]);

  const [params, setParams] = useHashParams();
  const search = params.get("q") ?? "";
  const statusFilter = (params.get("status") as StatusFilter | null) ?? "all";
  const sort = (params.get("sort") as SortKey | null) ?? "name";

  const [creating, setCreating] = useState(false);
  const [pairing, setPairing] = useState<EnvSummary | null>(null);
  const [devices, setDevices] = useState<EnvSummary | null>(null);
  const [logsFor, setLogsFor] = useState<EnvSummary | null>(null);
  const [deleting, setDeleting] = useState<EnvSummary | null>(null);
  const [reassigning, setReassigning] = useState<EnvSummary | null>(null);
  const [sizing, setSizing] = useState<EnvSummary | null>(null);

  const action = useMutation({
    mutationFn: ({ name, act }: { name: string; act: EnvAction }) => api(`/envs/${name}/${act}`, { method: "POST" }),
    onSuccess: (_, { name, act }) => toast.success(`${name} ${ACTION_DONE[act]}`),
    onError: (e, { name, act }) => toast.error(`Could not ${act} ${name}`, errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["envs"] }),
  });

  const pteroFeature = useMutation({
    mutationFn: ({ name, on }: { name: string; on: boolean }) =>
      api<{ env: EnvSummary; sync: McpHubSyncResult }>(`/envs/${name}/features`, { method: "PUT", body: { ptero: on } }),
    onSuccess: (r, { name, on }) => {
      const problem = r.sync.hubError ?? r.sync.failed[0]?.error ?? (r.sync.outdated.length ? "its image is too old: rebuild the image and update the environment" : undefined);
      if (problem) toast.error(`Pterodactyl tools ${on ? "enabled" : "disabled"} for ${name}, with a problem`, problem);
      else toast.success(`Pterodactyl tools ${on ? "turned on" : "turned off"} for ${name}`, on ? "New agent sessions there get the ptero tools." : undefined);
    },
    onError: (e, { name }) => toast.error(`Could not change ${name}`, errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["envs"] }),
  });
  const togglePtero = async (env: EnvSummary) => {
    const on = !env.features.ptero;
    const servers = ptero?.servers.map((x) => `${x.name} (${x.mode})`).join(", ") || "none yet";
    const ok = await confirm({
      title: on ? `Give ${env.name} the Pterodactyl tools?` : `Remove the Pterodactyl tools from ${env.name}?`,
      body: on
        ? `Agents in ${env.name} will be able to inspect, and where allowed change, these game servers: ${servers}.`
        : `Agents in ${env.name} lose access to the game servers. Its hub token is revoked.`,
      confirmLabel: on ? "Turn on" : "Turn off",
      danger: !on,
    });
    if (ok) pteroFeature.mutate({ name: env.name, on });
  };

  const update = useMutation({
    mutationFn: async (names: string[]) => {
      // One at a time: each update stops, recreates and starts a container.
      const done: string[] = [];
      for (const name of names) {
        try {
          await api(`/envs/${name}/update`, { method: "POST" });
          done.push(name);
        } catch (e) {
          throw new Error(`${name}: ${errorMessage(e)}${done.length ? ` (already updated: ${done.join(", ")})` : ""}`);
        }
      }
      return done;
    },
    onSuccess: (done) => toast.success(done.length === 1 ? `${done[0]} updated to the new image` : `${done.length} environments updated to the new image`),
    onError: (e) => toast.error("Update failed", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["envs"] }),
  });
  const updating = (name: string) => update.isPending && (update.variables ?? []).includes(name);

  const runAction = async (env: EnvSummary, act: EnvAction) => {
    if (act !== "start") {
      const ok = await confirm({
        title: act === "stop" ? `Stop ${env.name}?` : `Restart ${env.name}?`,
        body:
          act === "stop"
            ? "Anyone using it is disconnected and running agents and terminals stop. Files in the home folder stay, and you can start it again any time."
            : "Anyone using it is disconnected for a few seconds, and running agents and terminals stop. Files in the home folder stay.",
        confirmLabel: act === "stop" ? "Stop environment" : "Restart environment",
        danger: act === "stop",
      });
      if (!ok) return;
    }
    action.mutate({ name: env.name, act });
  };

  const runUpdate = async (targets: EnvSummary[]) => {
    const names = targets.map((e) => e.name);
    const ok = await confirm({
      title: names.length === 1 ? `Update ${names[0]}?` : `Update ${names.length} environments?`,
      body: (
        <>
          <p>
            {names.length === 1 ? "It restarts" : "Each one restarts, one at a time,"} on the new environment image with the latest tools and versions. Anyone using{" "}
            {names.length === 1 ? "it" : "them"} is disconnected for a minute or so.
          </p>
          <p className="text-ink-3">Files in the home folder, paired devices and the tailnet address stay.</p>
          {names.length > 1 && <p className="text-xs font-mono text-ink-3">{names.join(", ")}</p>}
        </>
      ),
      confirmLabel: names.length === 1 ? "Update" : "Update all",
    });
    if (ok) update.mutate(names);
  };

  const list = envs.data ?? [];
  const st = status.data;
  const outdated = list.filter((e) => e.imageOutdated);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const phases = STATUS_FILTER[statusFilter]?.phases;
    const filtered = list.filter(
      (e) =>
        (!phases || phases.includes(e.phase)) &&
        (!q || [e.name, e.owner, e.hostname, e.tailnet?.dnsName].some((v) => v?.toLowerCase().includes(q))),
    );
    const tokens = (e: EnvSummary) => usageByEnv.get(e.name)?.["7d"]?.total ?? 0;
    return filtered.sort((a, b) => {
      if (sort === "created") return b.createdAt - a.createdAt;
      if (sort === "status") return PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase) || a.name.localeCompare(b.name);
      if (sort === "usage") return tokens(b) - tokens(a) || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });
  }, [list, search, statusFilter, sort, usageByEnv]);
  const filtering = !!search.trim() || statusFilter !== "all";

  return (
    <div className="space-y-5">
      <PageHeader
        title="Environments"
        description={
          isAdmin
            ? "Each environment is a T3 Code server in its own container, on your tailnet, using the shared model proxy."
            : "Your T3 Code servers. Pair a device to start working in one."
        }
        meta={envs.dataUpdatedAt > 0 && <UpdatedAt at={envs.dataUpdatedAt} fetching={envs.isFetching} />}
        actions={
          isAdmin && (
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)} disabled={st ? !st.docker : false}>
              New environment
            </Button>
          )
        }
      />

      {myUsage.data?.limited && (
        <Notice tone="critical" title="You've reached your usage limit">
          Agents in your environments can't reach their models until it resets. See{" "}
          <a href="#/my-usage" className="text-accent hover:underline">
            My usage
          </a>
          .
        </Notice>
      )}
      {isAdmin && <HostSummary usage={resourcesQ.data} />}
      {st && !st.docker && <Notice tone="critical" title="Docker is not reachable">The dashboard needs /var/run/docker.sock mounted.</Notice>}
      {st && st.docker && !st.image.built && (
        <Notice tone="warning" title={`Image ${st.image.name} is not built`}>
          Run <code className="font-mono text-xs">docker compose build</code> on the host to build it.
        </Notice>
      )}
      {st && !st.tsAuthKeySet && (
        <Notice tone="info" title="No Tailscale auth key saved">
          New environments will each show a login link to join your tailnet. Save a reusable auth key in{" "}
          <a href="#/settings?section=tailnet" className="text-accent hover:underline">
            Settings
          </a>{" "}
          to skip that step.
        </Notice>
      )}
      {outdated.length > 0 && (
        <Notice
          tone="info"
          title={outdated.length === 1 ? `${outdated[0].name} can be updated to the new environment image` : `${outdated.length} environments can be updated to the new environment image`}
          action={
            <Button size="sm" icon={<ArrowUpCircle className="size-4" />} loading={update.isPending} onClick={() => runUpdate(outdated)}>
              {outdated.length === 1 ? "Update" : "Update all"}
            </Button>
          }
        >
          Updating restarts the environment on the new image (new tools and versions). Files in the home folder, paired devices and the tailnet address stay.
        </Notice>
      )}
      {st && st.proxyConfigured && !st.proxy && <Notice tone="critical" title="The model proxy is not answering">Claude Code, Codex and Gemini CLI in your environments can't reach their models.</Notice>}

      {list.length > 3 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-ink-3" />
            <input
              type="search"
              aria-label="Search environments"
              placeholder="Search by name, owner or address"
              className={cx(inputClass, "pl-9 pr-8")}
              value={search}
              onChange={(e) => setParams({ q: e.target.value })}
              onKeyDown={(e) => e.key === "Escape" && setParams({ q: undefined })}
            />
            {search && (
              <button aria-label="Clear search" onClick={() => setParams({ q: undefined })} className="absolute right-2 top-2 rounded p-0.5 text-ink-3 hover:text-ink">
                <X className="size-4" />
              </button>
            )}
          </div>
          <Select
            label="Filter by status"
            value={statusFilter}
            onChange={(v) => setParams({ status: v === "all" ? undefined : v })}
            options={(Object.keys(STATUS_FILTER) as StatusFilter[]).map((k) => ({ value: k, label: STATUS_FILTER[k].label }))}
          />
          <Select
            label="Sort"
            value={sort}
            onChange={(v) => setParams({ sort: v === "name" ? undefined : v })}
            options={[
              { value: "name", label: "Sort by name" },
              { value: "status", label: "Sort by status" },
              { value: "created", label: "Newest first" },
              { value: "usage", label: "Most used (7 days)" },
            ]}
          />
          {filtering && (
            <span className="text-xs text-ink-3">
              {shown.length} of {list.length}
            </span>
          )}
        </div>
      )}

      {envs.isLoading ? (
        <div className="grid md:grid-cols-2 2xl:grid-cols-3 gap-4" aria-busy>
          {[0, 1, 2].map((i) => (
            <div key={i} className="card p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Skeleton className="h-5 w-32" />
                <Skeleton className="h-5 w-16 rounded-full" />
              </div>
              <Skeleton className="h-3 w-40" />
              <Skeleton className="h-[52px]" />
              <div className="grid grid-cols-3 gap-2">
                <Skeleton className="h-11" />
                <Skeleton className="h-11" />
                <Skeleton className="h-11" />
              </div>
              <Skeleton className="h-9" />
            </div>
          ))}
        </div>
      ) : envs.error && st?.docker !== false ? (
        <Notice
          tone="critical"
          title="Could not list environments"
          action={
            <Button size="sm" icon={<RotateCw className="size-4" />} loading={envs.isFetching} onClick={() => envs.refetch()}>
              Retry
            </Button>
          }
        >
          {errorMessage(envs.error)}
        </Notice>
      ) : envs.error ? null : list.length === 0 && !isAdmin ? (
        <EmptyState icon={<Boxes className="size-6" />} title="No environments yet">
          An admin creates environments and assigns them to you. Once they have, they appear here.
        </EmptyState>
      ) : list.length === 0 ? (
        <EmptyState
          icon={<Boxes className="size-6" />}
          title="No environments yet"
          action={
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)} disabled={st ? !st.docker : false}>
              Create the first one
            </Button>
          }
        >
          Name it after the person who will use it. It joins your tailnet, and you hand them a pairing link or QR code.
        </EmptyState>
      ) : shown.length === 0 ? (
        <div className="card px-6 py-10 text-center text-sm text-ink-3">
          No environments match.{" "}
          <button className="text-accent hover:underline" onClick={() => setParams({ q: undefined, status: undefined })}>
            Clear filters
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-4">
          {shown.map((env) => (
            <EnvCard
              key={env.name}
              env={env}
              usage={isAdmin ? usageByEnv.get(env.name) : undefined}
              live={liveByEnv.get(env.name)}
              onResources={isAdmin ? () => setSizing(env) : undefined}
              showUsage={isAdmin}
              busy={action.isPending && action.variables?.name === env.name}
              onPair={() => setPairing(env)}
              onDevices={() => setDevices(env)}
              onLogs={() => setLogsFor(env)}
              onUsage={isAdmin ? () => onOpenUsage(env.name) : undefined}
              onAction={(act) => runAction(env, act)}
              onUpdate={() => runUpdate([env])}
              updating={updating(env.name)}
              onDelete={isAdmin ? () => setDeleting(env) : undefined}
              onChangeOwner={isAdmin ? () => setReassigning(env) : undefined}
              onTogglePtero={isAdmin && pteroEnabled ? () => void togglePtero(env) : undefined}
            />
          ))}
        </div>
      )}

      {creating && <CreateModal onClose={() => setCreating(false)} status={st} pteroEnabled={pteroEnabled} />}
      {pairing && <PairModal env={pairing} onClose={() => setPairing(null)} />}
      {devices && <DevicesModal env={devices} onClose={() => setDevices(null)} />}
      {logsFor && <LogsModal env={logsFor} onClose={() => setLogsFor(null)} />}
      {deleting && <DeleteModal env={deleting} onClose={() => setDeleting(null)} />}
      {reassigning && <OwnerModal env={reassigning} onClose={() => setReassigning(null)} />}
      {sizing && settingsQ.data && <ResourcesModal env={sizing} defaults={settingsQ.data.resources.defaults} onClose={() => setSizing(null)} />}
    </div>
  );
}

function EnvCard({
  env,
  usage,
  busy,
  onPair,
  onDevices,
  onLogs,
  onUsage,
  onAction,
  onUpdate,
  updating,
  onDelete,
  onChangeOwner,
  onTogglePtero,
  showUsage,
  live,
  onResources,
}: {
  env: EnvSummary;
  live?: EnvUsage;
  /** Admins: this environment's own limits and keep-awake. */
  onResources?: () => void;
  usage?: Record<string, { total: number; requests: number }>;
  showUsage: boolean;
  busy: boolean;
  onPair: () => void;
  onDevices: () => void;
  onLogs: () => void;
  /** Admins only (the rest are unset for users). */
  onUsage?: () => void;
  onAction: (a: EnvAction) => void;
  onUpdate: () => void;
  updating: boolean;
  onDelete?: () => void;
  onChangeOwner?: () => void;
  /** Set when the Pterodactyl tools are enabled globally. */
  onTogglePtero?: () => void;
}) {
  const phase = PHASE[env.phase];
  const running = env.dockerState === "running";
  return (
    <div className="card p-4 flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold truncate">{env.name}</h3>
            <StatusBadge tone={phase.tone} label={phase.label} />
            {env.imageOutdated && <StatusBadge tone="info" label="Update available" icon={<ArrowUpCircle className="size-3.5" style={{ color: "var(--accent)" }} />} />}
            {env.features.ptero && <StatusBadge tone="info" label="Pterodactyl" icon={<Server className="size-3.5" style={{ color: "var(--accent)" }} />} />}
            {!running && env.resources.idleStoppedAt && <StatusBadge tone="info" label="Asleep" icon={<Moon className="size-3.5" style={{ color: "var(--accent)" }} />} />}
            {env.resources.keepAwake && <StatusBadge tone="info" label="Kept awake" icon={<Sun className="size-3.5" style={{ color: "var(--accent)" }} />} />}
            {env.role === "worker" && <StatusBadge tone="info" label="Worker" icon={<Bot className="size-3.5" style={{ color: "var(--accent)" }} />} />}
          </div>
          <div className="text-xs text-ink-3 mt-1 truncate">
            {env.role === "worker" ? "Review bot and code maps · " : env.owner ? `${env.owner} · ` : showUsage ? "Unassigned · " : ""}
            <RelativeTime value={env.createdAt} prefix="created" />
          </div>
          {env.gitAuthor && (
            <div className="text-xs text-ink-3 mt-0.5 truncate" title={`git commits in this environment are authored as ${env.gitAuthor}`}>
              commits as <span className="font-mono text-[11px] text-ink-2">{env.gitAuthor}</span>
            </div>
          )}
        </div>
        <Menu
          label={`Actions for ${env.name}`}
          icon={<MoreHorizontal className="size-4" />}
          items={[
            { label: "Paired devices", icon: <Smartphone className="size-4" />, onClick: onDevices },
            onUsage ? { label: "Usage", icon: <BarChart3 className="size-4" />, onClick: onUsage } : null,
            { label: "Logs", icon: <FileText className="size-4" />, onClick: onLogs },
            running
              ? { label: "Restart…", icon: <RotateCw className="size-4" />, onClick: () => onAction("restart") }
              : { label: "Start", icon: <Play className="size-4" />, onClick: () => onAction("start") },
            running ? { label: "Stop…", icon: <Square className="size-4" />, onClick: () => onAction("stop") } : null,
            env.imageOutdated ? { label: "Update to the new image…", icon: <ArrowUpCircle className="size-4" />, onClick: onUpdate } : null,
            onTogglePtero
              ? { label: env.features.ptero ? "Turn off Pterodactyl tools…" : "Turn on Pterodactyl tools…", icon: <Server className="size-4" />, onClick: onTogglePtero }
              : null,
            onResources ? { label: "Resources…", icon: <Gauge className="size-4" />, onClick: onResources } : null,
            onChangeOwner && env.role !== "worker" ? { label: env.ownerId ? "Change owner…" : "Assign to a user…", icon: <UserRound className="size-4" />, onClick: onChangeOwner } : null,
            onDelete ? { label: "Delete…", icon: <Trash2 className="size-4" />, onClick: onDelete, danger: true } : null,
          ]}
        />
      </div>

      <div className="rounded-lg bg-surface-2 px-3 py-2 text-[13px] min-h-[52px]">
        {env.tailnet?.url ? (
          <a href={env.tailnet.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs text-ink hover:underline break-all">
            {env.tailnet.url.replace(/^https:\/\//, "").replace(/\/$/, "")}
            <ExternalLink className="size-3 shrink-0" />
          </a>
        ) : (
          <span className="text-ink-3 font-mono text-xs">{env.hostname}</span>
        )}
        {env.phaseDetail && <div className="text-xs text-ink-3 mt-1">{env.phaseDetail}</div>}
      </div>

      {!running && env.resources.idleStoppedAt ? <AsleepNote at={env.resources.idleStoppedAt} /> : <EnvUsageMeters usage={live} limits={env.resources.limits} />}

      {showUsage && (
        <>
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              ["5h", "Last 5h"],
              ["24h", "Last 24h"],
              ["7d", "Last 7d"],
            ].map(([k, label]) => (
              <div key={k} className="rounded-lg border border-line py-1.5">
                <div className="text-[11px] text-ink-3">{label}</div>
                <div className="text-sm font-semibold tabular">{num(usage?.[k]?.total ?? 0)}</div>
              </div>
            ))}
          </div>
          <div className="text-[11px] text-ink-3 -mt-1.5">tokens through the model proxy{!env.agentsConfigured && " · agents not connected to the proxy"}</div>
        </>
      )}

      <div className="flex gap-2 mt-auto">
        {env.phase === "needs-login" && env.tailnet?.authUrl ? (
          <Button variant="primary" className="flex-1" icon={<LogIn className="size-4" />} onClick={() => window.open(env.tailnet!.authUrl, "_blank", "noopener")}>
            Log in to Tailscale
          </Button>
        ) : (
          <Button variant="primary" className="flex-1" icon={<QrCode className="size-4" />} disabled={env.phase !== "ready"} title={env.phase !== "ready" ? "Available once the environment is ready" : undefined} onClick={onPair}>
            Get pair link
          </Button>
        )}
        {!running && (
          <Button icon={<Play className="size-4" />} loading={busy} onClick={() => onAction("start")}>
            Start
          </Button>
        )}
        {env.imageOutdated && (
          <Button icon={<ArrowUpCircle className="size-4" />} loading={updating} onClick={onUpdate} title="Restart on the new environment image. Home files and paired devices stay.">
            Update
          </Button>
        )}
      </div>
    </div>
  );
}

function CreateModal({ onClose, status, pteroEnabled }: { onClose: () => void; status?: SystemStatus; pteroEnabled: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [ownerId, setOwnerId] = useState("");
  const usersQ = useQuery({ queryKey: ["users"], queryFn: () => api<PublicUser[]>("/users") });
  const [authKey, setAuthKey] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [ptero, setPtero] = useState(false);
  const [worker, setWorker] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      api<EnvSummary>("/envs", {
        body: {
          name,
          ownerId: worker ? undefined : ownerId || undefined,
          tsAuthKey: authKey || undefined,
          ...(worker ? { worker: true } : {}),
          ...(pteroEnabled && ptero ? { features: { ptero: true } } : {}),
        },
      }),
    onSuccess: (env) => {
      qc.invalidateQueries({ queryKey: ["envs"] });
      // Your own environments (session.user.envs) may have changed.
      qc.invalidateQueries({ queryKey: ["session"] });
      toast.success(`${env?.name ?? slug} is being created`, "It appears on its card as it starts and joins your tailnet.");
      onClose();
    },
  });
  const slug = name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return (
    <Modal
      open
      onClose={onClose}
      title="New environment"
      subtitle="Starts a T3 Code server with Claude Code, Codex and Gemini CLI, connected to your tailnet and the model proxy."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} disabled={!slug} onClick={() => create.mutate()}>
            Create environment
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (slug) create.mutate();
        }}
      >
        <Field label="Name" hint={slug ? <>Tailnet address: <span className="font-mono">t3-{slug}.your-tailnet.ts.net</span></> : "Lowercase letters, digits and dashes."}>
          <input autoFocus className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="alice" maxLength={32} />
        </Field>
        <label className="flex items-start gap-2 text-[13px]">
          <input type="checkbox" className="mt-0.5" checked={worker} onChange={(e) => setWorker(e.target.checked)} />
          <span>
            Worker for the review bot and code maps
            <span className="block text-xs text-ink-3 mt-0.5">
              Belongs to no one. Pick it (or the worker pool) as the review bot's or code maps' environment, so their threads, clones and model use stay out of
              people's environments and limits. Its usage shows under its own name in Usage.
            </span>
          </span>
        </label>
        {!worker && (
          <Field label="Who is it for?" hint="They see it on their Environments page, and its usage counts toward their limits.">
            <OwnerSelect users={usersQ.data} value={ownerId} onChange={setOwnerId} />
          </Field>
        )}
        {pteroEnabled && (
          <label className="flex items-start gap-2 text-[13px]">
            <input type="checkbox" className="mt-0.5" checked={ptero} onChange={(e) => setPtero(e.target.checked)} />
            <span>
              Give agents access to the Pterodactyl game servers
              <span className="block text-xs text-ink-3 mt-0.5">The servers listed in Settings → Pterodactyl, with the access set there. You can change this later.</span>
            </span>
          </label>
        )}
        {!status?.tsAuthKeySet && (
          <Notice tone="info">No Tailscale auth key is saved, so the card will show a login link once the container starts.</Notice>
        )}
        <button type="button" className="text-[13px] text-ink-3 hover:text-ink" onClick={() => setAdvanced((a) => !a)}>
          {advanced ? "Hide" : "Show"} advanced options
        </button>
        {advanced && (
          <Field label="Tailscale auth key for this environment" hint="Overrides the saved key for this one environment.">
            <input className={inputClass} type="password" value={authKey} onChange={(e) => setAuthKey(e.target.value)} placeholder="tskey-auth-…" />
          </Field>
        )}
        {create.error && <Notice tone="critical">{(create.error as Error).message}</Notice>}
      </form>
    </Modal>
  );
}

function PairModal({ env, onClose }: { env: EnvSummary; onClose: () => void }) {
  const [label, setLabel] = useState(env.owner ? `${env.owner}'s device` : "");
  const [ttl, setTtl] = useState("15m");
  const pair = useMutation({ mutationFn: () => api<PairLink>(`/envs/${env.name}/pair`, { body: { label: label || undefined, ttl } }) });
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    pair.mutate();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const link = pair.data;
  const left = link ? Math.max(0, Math.round((Date.parse(link.expiresAt) - now) / 1000)) : 0;
  const expired = link && left === 0;
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-xl"
      title={`Pair a device with ${env.name}`}
      subtitle="Scan with the T3 Code mobile app, or open the link on the device. Each link works once."
    >
      <div className="grid sm:grid-cols-[220px_1fr] gap-5">
        <div className="rounded-xl border border-line bg-white p-3 aspect-square grid place-items-center">
          {pair.isPending ? (
            <Spinner />
          ) : link && !expired ? (
            <div className="w-full [&_svg]:w-full [&_svg]:h-auto" dangerouslySetInnerHTML={{ __html: link.qrSvg }} />
          ) : (
            <span className="text-sm text-ink-3">{expired ? "Expired" : "–"}</span>
          )}
        </div>
        <div className="space-y-3 min-w-0">
          {pair.error && <Notice tone="critical">{(pair.error as Error).message}</Notice>}
          {link && (
            <>
              <div className="text-[13px]">
                {expired ? (
                  <span className="text-critical-ink">This link has expired.</span>
                ) : (
                  <span className="text-ink-2">
                    Expires in <span className="font-medium tabular text-ink">{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</span>
                  </span>
                )}
              </div>
              <div className="rounded-lg bg-surface-2 p-2.5 font-mono text-[11px] break-all text-ink-2 select-all">{link.pairUrl}</div>
              <div className="flex flex-wrap gap-2">
                <CopyButton text={link.pairUrl} label="Copy link" />
                <Button size="sm" icon={<ExternalLink className="size-4" />} onClick={() => window.open(link.hostedUrl, "_blank", "noopener")}>
                  Open in app.t3.codes
                </Button>
                <Button size="sm" icon={<Laptop className="size-4" />} onClick={() => (window.location.href = link.appLink)}>
                  Desktop app
                </Button>
              </div>
              <div className="text-xs text-ink-3">
                Pairing code: <span className="font-mono text-ink-2">{link.token}</span>
              </div>
            </>
          )}
          <div className="border-t border-line pt-3 grid grid-cols-[1fr_auto] gap-2 items-end">
            <Field label="Device label">
              <input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Alice's phone" />
            </Field>
            <Select
              label="Link lifetime"
              value={ttl}
              onChange={setTtl}
              options={[
                { value: "5m", label: "5 min" },
                { value: "15m", label: "15 min" },
                { value: "1h", label: "1 hour" },
                { value: "24h", label: "24 hours" },
              ]}
            />
          </div>
          <Button variant="primary" size="sm" loading={pair.isPending} icon={<RotateCw className="size-4" />} onClick={() => pair.mutate()}>
            New link
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function describe(s: PairedSession): string {
  const c = s.client as { label?: string; deviceType?: string; os?: string; browser?: string } | undefined;
  return [c?.label, c?.deviceType, c?.os, c?.browser].filter(Boolean).join(" · ") || s.subject || s.method || "Device";
}

function DevicesModal({ env, onClose }: { env: EnvSummary; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const sessions = useQuery({ queryKey: ["sessions", env.name], queryFn: () => api<PairedSession[]>(`/envs/${env.name}/sessions`) });
  const revoke = useMutation({
    mutationFn: (s: PairedSession) => api(`/envs/${env.name}/sessions/${s.sessionId}`, { method: "DELETE" }),
    onSuccess: (_, s) => toast.success(`${describe(s)} signed out`),
    onError: (e) => toast.error("Could not revoke the device", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["sessions", env.name] }),
  });
  const askRevoke = async (s: PairedSession) => {
    const ok = await confirm({
      title: `Revoke ${describe(s)}?`,
      body: `It's signed out of ${env.name} right away and needs a new pairing link to connect again.`,
      confirmLabel: "Revoke device",
      danger: true,
    });
    if (ok) revoke.mutate(s);
  };
  return (
    <Modal open onClose={onClose} title={`Paired devices · ${env.name}`} subtitle="Revoking a device signs it out of this environment.">
      {sessions.isLoading ? (
        <div className="space-y-3 py-1">
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </div>
      ) : sessions.error ? (
        <Notice tone="critical" title="Could not list devices" action={<Button size="sm" onClick={() => sessions.refetch()}>Retry</Button>}>
          {errorMessage(sessions.error)}
        </Notice>
      ) : !sessions.data?.length ? (
        <p className="text-sm text-ink-3 py-6 text-center">No devices are paired yet.</p>
      ) : (
        <ul className="divide-y divide-line -my-2">
          {sessions.data.map((s) => (
            <li key={s.sessionId} className="flex items-center gap-3 py-2.5">
              <Smartphone className="size-4 text-ink-3" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium truncate">{describe(s)}</div>
                <div className="text-xs text-ink-3">
                  {s.connected ? "Connected now" : <RelativeTime value={s.lastConnectedAt ?? s.issuedAt} prefix="Last seen" />}
                </div>
              </div>
              <Button size="sm" variant="ghost" loading={revoke.isPending && revoke.variables?.sessionId === s.sessionId} onClick={() => askRevoke(s)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

function LogsModal({ env, onClose }: { env: EnvSummary; onClose: () => void }) {
  const logs = useQuery({ queryKey: ["logs", env.name], queryFn: () => api<string>(`/envs/${env.name}/logs?tail=400`), refetchInterval: 3000 });
  const ref = useRef<HTMLPreElement>(null);
  const [follow, setFollow] = useState(true);
  // Keep the newest lines in view unless the user scrolled up to read.
  useEffect(() => {
    if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [logs.data, follow]);
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-4xl"
      title={`Logs · ${env.name}`}
      subtitle="Container output, refreshed every few seconds."
      footer={
        <>
          <span className="mr-auto self-center text-xs text-ink-3">{follow ? "Following new output" : "Scrolled up: not following"}</span>
          {logs.data && <CopyButton text={logs.data} label="Copy logs" />}
        </>
      }
    >
      {logs.error && (
        <div className="mb-3">
          <Notice tone="critical" title="Could not load logs">
            {errorMessage(logs.error)}
          </Notice>
        </div>
      )}
      <pre
        ref={ref}
        tabIndex={0}
        aria-label={`Logs for ${env.name}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
        className="h-[60vh] overflow-auto rounded-lg bg-[#111110] text-[#e6e5df] p-3 text-[11.5px] leading-relaxed font-mono whitespace-pre-wrap break-all"
      >
        {logs.data || (logs.isLoading ? "Loading…" : logs.error ? "" : "No output yet.")}
      </pre>
    </Modal>
  );
}

function DeleteModal({ env, onClose }: { env: EnvSummary; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [purge, setPurge] = useState(false);
  const [confirm, setConfirm] = useState("");
  const del = useMutation({
    mutationFn: () => api(`/envs/${env.name}${purge ? "?purge=1" : ""}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["envs"] });
      qc.invalidateQueries({ queryKey: ["session"] });
      toast.success(`${env.name} deleted`, purge ? "Its files and tailnet identity were removed too." : undefined);
      onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`Delete ${env.name}?`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" loading={del.isPending} disabled={purge && confirm !== env.name} onClick={() => del.mutate()}>
            Delete environment
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-ink-2">
        <p>The container stops and its proxy key is revoked. Usage history stays.</p>
        <label className="flex items-start gap-2.5 rounded-lg border border-line p-3 cursor-pointer">
          <input type="checkbox" className="mt-0.5" checked={purge} onChange={(e) => setPurge(e.target.checked)} />
          <span>
            <span className="font-medium text-ink">Also delete its files</span>
            <span className="block text-xs text-ink-3 mt-0.5">Removes the home volume (projects, settings, history) and its tailnet identity. Without this, creating an environment with the same name picks them up again.</span>
          </span>
        </label>
        {purge && (
          <Field label={`Type ${env.name} to confirm`}>
            <input className={inputClass} value={confirm} autoComplete="off" spellCheck={false} onChange={(e) => setConfirm(e.target.value)} />
          </Field>
        )}
        {del.error && <Notice tone="critical">{(del.error as Error).message}</Notice>}
      </div>
    </Modal>
  );
}

export { usd };

/** Picks a user ("" = unassigned, visible to admins only). */
function OwnerSelect({ users, value, onChange }: { users?: PublicUser[]; value: string; onChange: (id: string) => void }) {
  const options = [
    { value: "", label: users ? "Unassigned (admins only)" : "Loading users…" },
    ...(users ?? [])
      .filter((u) => !u.disabled || u.id === value)
      .map((u) => ({ value: u.id, label: `${u.displayName} (${u.username}${u.role === "admin" ? ", admin" : ""})` })),
  ];
  return <Select label="Owner" className="w-full" value={value} onChange={onChange} options={options} disabled={!users} />;
}

function OwnerModal({ env, onClose }: { env: EnvSummary; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const usersQ = useQuery({ queryKey: ["users"], queryFn: () => api<PublicUser[]>("/users") });
  const [ownerId, setOwnerId] = useState(env.ownerId ?? "");
  const save = useMutation({
    mutationFn: () => api<EnvSummary>(`/envs/${env.name}/owner`, { method: "PUT", body: { userId: ownerId || null } }),
    onSuccess: (next) => {
      qc.invalidateQueries({ queryKey: ["envs"] });
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["session"] });
      toast.success(next.ownerId ? `${env.name} now belongs to ${next.owner}` : `${env.name} is unassigned`);
      onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`Owner of ${env.name}`}
      subtitle="The owner sees this environment, can start, stop and pair it, and its usage counts toward their limits."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={ownerId === (env.ownerId ?? "")} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Owner">
          <OwnerSelect users={usersQ.data} value={ownerId} onChange={setOwnerId} />
        </Field>
        {save.error && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
      </div>
    </Modal>
  );
}
