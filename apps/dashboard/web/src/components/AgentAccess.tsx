/**
 * What agents may reach through the MCP hub, per environment, and what they
 * did with it: which environments get cloud sandboxes, every live sandbox
 * (with a kill switch), one environment's own Pterodactyl access, and the
 * hub's audit log ("Agent activity").
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { History, RefreshCw, ShieldCheck, Square } from "lucide-react";
import { useEffect, useState } from "react";
import type { PteroServerSetting } from "../../../server/ptero";
import type { LiveSandbox } from "../../../server/sandbox";
import type { EnvSummary } from "../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "./feedback";
import { Button, Card, Modal, Notice, RelativeTime, SectionTitle, Select, Skeleton, Toggle, cx } from "./ui";
import { api } from "../lib/api";

// --- Cloud sandboxes: which environments --------------------------------------

export type SandboxAccess = "all" | "selected";

/** Every environment, or only the picked ones (their switches apply right away). */
export function SandboxEnvAccess({
  access,
  onAccess,
  saved,
}: {
  access: SandboxAccess;
  onAccess: (a: SandboxAccess) => void;
  saved: { enabled: boolean; access: SandboxAccess };
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const envsQ = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const setFeature = useMutation({
    mutationFn: (v: { env: string; on: boolean }) => api<{ env: EnvSummary }>(`/envs/${v.env}/features`, { method: "PUT", body: { sandbox: v.on } }),
    onSuccess: (_, v) => {
      qc.invalidateQueries({ queryKey: ["envs"] });
      toast.success(`Cloud sandboxes ${v.on ? "turned on" : "turned off"} for ${v.env}`);
    },
    onError: (e) => toast.error("Could not change the environment", errorMessage(e)),
  });
  const pickable = saved.enabled && saved.access === "selected";
  return (
    <div className="md:col-span-2">
      <h3 className="text-sm font-semibold">Environments</h3>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Select<SandboxAccess>
          label="Which environments get cloud sandboxes"
          value={access}
          onChange={onAccess}
          options={[
            { value: "all", label: "Every environment" },
            { value: "selected", label: "Only the environments picked below" },
          ]}
        />
        {access !== saved.access && <span className="text-xs text-ink-3">Save to apply.</span>}
      </div>
      {access === "selected" && (
        <div className="mt-2">
          {envsQ.data?.length ? (
            <ul className="divide-y divide-line rounded-lg border border-line">
              {envsQ.data.map((e) => (
                <li key={e.name} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="text-sm">
                    {e.name}
                    {e.owner && <span className="text-xs text-ink-3"> · {e.owner}</span>}
                  </span>
                  <Toggle
                    checked={e.features.sandbox}
                    pending={setFeature.isPending && setFeature.variables?.env === e.name}
                    disabled={!pickable}
                    onChange={(on) => setFeature.mutate({ env: e.name, on })}
                    label={`Cloud sandboxes for ${e.name}`}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-ink-3">{envsQ.isLoading ? "Loading…" : "No environments yet."}</p>
          )}
          {!pickable && <p className="text-xs text-ink-3 mt-1.5">Enable sandboxes and save with "Only the environments picked below" first. After that, the switches apply right away.</p>}
        </div>
      )}
    </div>
  );
}

// --- Cloud sandboxes: live list and kill switch -------------------------------

function startedAt(createdAt?: string): number | undefined {
  const t = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isNaN(t) ? undefined : t;
}

/** Every sandbox T3 Manager created, across environments, from the hub. */
export function LiveSandboxes({ enabled }: { enabled: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useQuery({
    queryKey: ["sandbox-live"],
    queryFn: () => api<{ sandboxes: LiveSandbox[] }>("/sandbox/live"),
    enabled,
    refetchInterval: 30_000,
  });
  const terminate = useMutation({
    mutationFn: (s: LiveSandbox) => api<{ terminated: string }>(`/sandbox/live/${encodeURIComponent(s.id)}/terminate`, { method: "POST" }),
    onSuccess: (_, s) => toast.success(`Sandbox ${s.id} stopped and deleted`),
    onError: (e) => toast.error("Could not stop the sandbox", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["sandbox-live"] }),
  });
  if (!enabled) return null;
  const list = q.data?.sandboxes ?? [];
  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="text-sm font-semibold">Live sandboxes</h3>
          <p className="text-xs text-ink-3 mt-0.5">
            Every sandbox agents have right now, in every environment. Every few minutes the MCP hub deletes stopped ones and those of environments that lost access.
          </p>
        </div>
        <Button size="sm" variant="ghost" icon={<RefreshCw className="size-4" />} loading={q.isFetching} onClick={() => q.refetch()}>
          Refresh
        </Button>
      </div>
      <div className="mt-2">
        {q.isLoading ? (
          <Skeleton className="h-16" />
        ) : q.error ? (
          <Notice tone="warning">{errorMessage(q.error)}</Notice>
        ) : list.length === 0 ? (
          <p className="text-xs text-ink-3">None right now.</p>
        ) : (
          <div className="relative overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm">
              <thead className="bg-surface-2 text-left text-xs text-ink-3">
                <tr>
                  <th className="px-3 py-2 font-medium">Sandbox</th>
                  <th className="px-3 py-2 font-medium">Environment</th>
                  <th className="px-3 py-2 font-medium">State</th>
                  <th className="px-3 py-2 font-medium">Size</th>
                  <th className="px-3 py-2 font-medium">Started</th>
                  <th className="px-3 py-2">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {list.map((s) => (
                  <tr key={s.id}>
                    <td className="px-3 py-2">
                      <div className="font-mono text-xs">{s.id}</div>
                      {s.name && s.name !== s.id && <div className="text-xs text-ink-3">{s.name}</div>}
                    </td>
                    <td className="px-3 py-2">{s.env ?? <span className="text-ink-3">unknown</span>}</td>
                    <td className="px-3 py-2">
                      {s.state}
                      {s.error && <div className="text-xs text-ink-3">{s.error}</div>}
                    </td>
                    <td className="px-3 py-2 text-xs text-ink-2 whitespace-nowrap">
                      {s.size ?? "?"} · {s.cpu} vCPU, {s.memory} GB
                    </td>
                    <td className="px-3 py-2 text-xs text-ink-3 whitespace-nowrap">
                      <RelativeTime value={startedAt(s.createdAt)} />
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Square className="size-3.5" />}
                        loading={terminate.isPending && terminate.variables?.id === s.id}
                        onClick={async () => {
                          const ok = await confirm({
                            title: `Stop and delete ${s.id}?`,
                            body: `It belongs to ${s.env ?? "an unknown environment"}. Everything on it is erased, and a command an agent is running there fails.`,
                            confirmLabel: "Stop and delete",
                            danger: true,
                          });
                          if (ok) terminate.mutate(s);
                        }}
                      >
                        Stop
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// --- Pterodactyl: one environment's access ------------------------------------

type PteroAccess = NonNullable<EnvSummary["pteroAccess"]>;
type Base = PteroAccess["base"];
type ServerMode = "default" | PteroAccess["servers"][string];

const baseOptions: { value: Base; label: string }[] = [
  { value: "inherit", label: "As listed above" },
  { value: "read-only", label: "Read-only everywhere" },
  { value: "hidden", label: "Nothing, except servers set below" },
];

function describeAccess(a: PteroAccess | undefined, servers: PteroServerSetting[]): string {
  if (!a) return "As listed";
  const n = Object.keys(a.servers).filter((id) => servers.some((s) => s.id === id)).length;
  const base = a.base === "inherit" ? "As listed" : a.base === "read-only" ? "Read-only" : "Only picked servers";
  return n ? `${base}, ${n} override${n === 1 ? "" : "s"}` : base;
}

/** A button showing an environment's own access; it opens the editor. */
export function PteroAccessButton({ env, servers, disabled }: { env: EnvSummary; servers: PteroServerSetting[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="ghost" icon={<ShieldCheck className="size-3.5" />} disabled={disabled} onClick={() => setOpen(true)} title={`${env.name}'s access to each server`}>
        {describeAccess(env.pteroAccess, servers)}
      </Button>
      {open && <PteroAccessDialog env={env} servers={servers} onClose={() => setOpen(false)} />}
    </>
  );
}

function PteroAccessDialog({ env, servers, onClose }: { env: EnvSummary; servers: PteroServerSetting[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [base, setBase] = useState<Base>(env.pteroAccess?.base ?? "inherit");
  const [overrides, setOverrides] = useState<Record<string, PteroAccess["servers"][string]>>(env.pteroAccess?.servers ?? {});
  const save = useMutation({
    mutationFn: (access: PteroAccess | null) => api<{ env: EnvSummary; hubError?: string }>(`/envs/${env.name}/ptero-access`, { method: "PUT", body: { access } }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["envs"] });
      if (r.hubError) toast.error("Saved, but the MCP hub wasn't updated", r.hubError);
      else toast.success(`Pterodactyl access for ${env.name} saved`);
      onClose();
    },
  });
  const effective = (s: PteroServerSetting): "Hidden" | "Read-only" | "Full" => {
    const mode = overrides[s.id] ?? (base === "inherit" ? s.mode : base);
    return mode === "hidden" ? "Hidden" : mode === "full" ? "Full" : "Read-only";
  };
  // Overrides for servers no longer listed are dropped on save.
  const known = Object.fromEntries(Object.entries(overrides).filter(([id]) => servers.some((s) => s.id === id)));
  const plain = base === "inherit" && Object.keys(known).length === 0;
  return (
    <Modal
      open
      onClose={onClose}
      title={`Pterodactyl access for ${env.name}`}
      subtitle="What this environment's agents may do on each server. An override can give more than the server's listed mode, for example full access to a dev server for one person."
      width="max-w-2xl"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate(plain ? null : { base, servers: known })}>
            Save
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm">Every server</span>
          <Select<Base> label="Access to every server" value={base} onChange={setBase} options={baseOptions} />
        </div>
        {servers.length === 0 ? (
          <p className="text-xs text-ink-3">No servers are listed yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm">
              <thead className="bg-surface-2 text-left text-xs text-ink-3">
                <tr>
                  <th className="px-3 py-2 font-medium">Server</th>
                  <th className="px-3 py-2 font-medium">Listed as</th>
                  <th className="px-3 py-2 font-medium">For {env.name}</th>
                  <th className="px-3 py-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {servers.map((s) => (
                  <tr key={s.id}>
                    <td className="px-3 py-2">
                      {s.name}
                      <div className="font-mono text-xs text-ink-3">{s.id}</div>
                    </td>
                    <td className="px-3 py-2 text-xs text-ink-2">{s.mode === "full" ? "Full" : "Read-only"}</td>
                    <td className="px-3 py-2">
                      <Select<ServerMode>
                        label={`${env.name}'s access to ${s.name}`}
                        value={overrides[s.id] ?? "default"}
                        onChange={(v) =>
                          setOverrides((o) => {
                            const next = { ...o };
                            if (v === "default") delete next[s.id];
                            else next[s.id] = v;
                            return next;
                          })
                        }
                        options={[
                          { value: "default", label: "Same as every server" },
                          { value: "hidden", label: "Hidden" },
                          { value: "read-only", label: "Read-only" },
                          { value: "full", label: "Full" },
                        ]}
                      />
                    </td>
                    <td className={cx("px-3 py-2 text-xs", effective(s) === "Hidden" ? "text-ink-3" : "text-ink")}>{effective(s)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {save.error && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
      </div>
    </Modal>
  );
}

// --- Agent activity -----------------------------------------------------------

interface ActivityRow {
  id: number;
  at: number;
  action: string;
  target: string | null;
  env?: string;
  module?: string;
  by?: string;
  outcome?: string;
  error?: string;
  args?: Record<string, unknown>;
  actorName?: string;
}

const MODULE_LABEL: Record<string, string> = { ptero: "Pterodactyl", sandbox: "Sandboxes" };
const PAGE = 100;

function argsSummary(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  return Object.entries(args)
    .filter(([k]) => k !== "server" && k !== "sandboxId")
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ")
    .slice(0, 300);
}

function who(r: ActivityRow): string {
  if (r.by === "admin") return "An admin";
  if (r.by === "hub") return "MCP hub cleanup";
  return `${r.env ?? "?"}'s agent`;
}

/** The MCP hub's audit log: what agents changed on game servers and in sandboxes. */
export function AgentActivityCard() {
  const [env, setEnv] = useState("");
  const [module, setModule] = useState("");
  const [outcome, setOutcome] = useState("");
  const [older, setOlder] = useState<ActivityRow[][]>([]);
  const envsQ = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const params = (before?: number) => {
    const p = new URLSearchParams();
    if (env) p.set("env", env);
    if (module) p.set("module", module);
    if (outcome) p.set("outcome", outcome);
    if (before) p.set("before", String(before));
    p.set("limit", String(PAGE));
    return p.toString();
  };
  const q = useQuery({
    queryKey: ["agent-activity", env, module, outcome],
    queryFn: () => api<{ rows: ActivityRow[] }>(`/agent-activity?${params()}`),
    refetchInterval: 30_000,
  });
  useEffect(() => setOlder([]), [env, module, outcome]);
  const more = useMutation({
    mutationFn: (before: number) => api<{ rows: ActivityRow[] }>(`/agent-activity?${params(before)}`),
    onSuccess: (r) => setOlder((p) => [...p, r.rows]),
  });
  const rows = [...(q.data?.rows ?? []), ...older.flat()];
  const last = rows.at(-1);
  const exhausted = (older.at(-1) ?? q.data?.rows ?? []).length < PAGE;
  return (
    <Card className="p-5" id="section-activity">
      <SectionTitle
        title="Agent activity"
        subtitle="What agents changed through the MCP hub: Pterodactyl actions that aren't read-only (console commands, power, file and database changes), and cloud sandboxes created, used and deleted. Admins stopping sandboxes and the hub's cleanup are listed too. Reads aren't listed, and file contents and secrets are never recorded."
      />
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <Select
          label="Environment"
          value={env}
          onChange={setEnv}
          options={[{ value: "", label: "All environments" }, ...(envsQ.data ?? []).map((e) => ({ value: e.name, label: e.name }))]}
        />
        <Select
          label="Tools"
          value={module}
          onChange={setModule}
          options={[
            { value: "", label: "All tools" },
            { value: "ptero", label: "Pterodactyl" },
            { value: "sandbox", label: "Cloud sandboxes" },
          ]}
        />
        <Select
          label="Outcome"
          value={outcome}
          onChange={setOutcome}
          options={[
            { value: "", label: "Any outcome" },
            { value: "ok", label: "Succeeded" },
            { value: "error", label: "Failed" },
          ]}
        />
      </div>
      {q.isLoading ? (
        <Skeleton className="h-24" />
      ) : q.error ? (
        <Notice tone="warning">{errorMessage(q.error)}</Notice>
      ) : rows.length === 0 ? (
        <p className="text-xs text-ink-3">Nothing recorded yet.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-sm">
            <thead className="bg-surface-2 text-left text-xs text-ink-3">
              <tr>
                <th className="px-3 py-2 font-medium">When</th>
                <th className="px-3 py-2 font-medium">Who</th>
                <th className="px-3 py-2 font-medium">Action</th>
                <th className="px-3 py-2 font-medium">On</th>
                <th className="px-3 py-2 font-medium">Result</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} className="align-top">
                  <td className="px-3 py-2 text-xs text-ink-3 whitespace-nowrap">
                    <RelativeTime value={r.at} />
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {who(r)}
                    {r.by !== "hub" && r.actorName && <div className="text-ink-3">{r.actorName}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <span className="font-mono text-xs">{r.action}</span>
                    {r.module && <span className="text-xs text-ink-3"> · {MODULE_LABEL[r.module] ?? r.module}</span>}
                    {argsSummary(r.args) && <div className="font-mono text-[11px] text-ink-3 break-all">{argsSummary(r.args)}</div>}
                  </td>
                  <td className="px-3 py-2 text-xs">{r.target ?? <span className="text-ink-3">–</span>}</td>
                  <td className="px-3 py-2 text-xs">
                    {r.outcome === "error" ? (
                      <>
                        <span className="font-medium" style={{ color: "var(--critical)" }}>
                          Failed
                        </span>
                        {r.error && <div className="text-ink-3 break-words max-w-xs">{r.error}</div>}
                      </>
                    ) : (
                      "Done"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > 0 && !exhausted && last && (
        <div className="mt-3">
          <Button size="sm" variant="ghost" icon={<History className="size-4" />} loading={more.isPending} onClick={() => more.mutate(last.id)}>
            Older
          </Button>
        </div>
      )}
    </Card>
  );
}
