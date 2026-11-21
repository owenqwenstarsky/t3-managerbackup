/**
 * Environment resources: live CPU, memory and disk per environment and for
 * the host, each environment's own limits, and the defaults with the idle stop.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Cpu, Gauge } from "lucide-react";
import { useEffect, useState } from "react";
import type { EnvSummary, ResourceLimitsView, ResourceUsage, Settings } from "../../../server/shared/types";
import { errorMessage, useToast } from "./feedback";
import { Button, Card, Field, Modal, Notice, RelativeTime, SectionTitle, Toggle, cx, inputClass } from "./ui";
import { api } from "../lib/api";
import { useUnsavedChangesGuard } from "../lib/hooks";

export type EnvUsage = ResourceUsage["envs"][number];

export function formatBytes(n: number | undefined): string {
  if (n === undefined) return "–";
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${Math.round(n / 1024 ** 2)} MB`;
  const g = n / 1024 ** 3;
  return `${g < 10 ? g.toFixed(1) : Math.round(g)} GB`;
}

function describeLimits(l: ResourceLimitsView): string {
  const parts = [l.memoryGb ? `${l.memoryGb} GB` : null, l.cpus ? `${l.cpus} CPU${l.cpus === 1 ? "" : "s"}` : null, l.pids ? `${l.pids} processes` : null].filter(Boolean);
  return parts.length ? parts.join(", ") : "no limits";
}

/** A thin bar with its value as text next to it (never color alone). */
function Meter({ value, max, label, text }: { value: number; max: number; label: string; text: string }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  const tone = pct >= 90 ? "var(--critical)" : pct >= 75 ? "var(--warning)" : "var(--accent)";
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-[11px] text-ink-3">
        <span>{label}</span>
        <span className="tabular text-ink-2">{text}</span>
      </div>
      <div className="mt-1 h-1.5 rounded-full bg-surface-2 overflow-hidden" role="meter" aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: tone }} />
      </div>
    </div>
  );
}

/** CPU, memory and disk for one environment card. */
export function EnvUsageMeters({ usage, limits }: { usage?: EnvUsage; limits: ResourceLimitsView }) {
  if (!usage?.running) {
    return usage?.homeVolumeBytes !== undefined ? <div className="text-[11px] text-ink-3">Home folder: {formatBytes(usage.homeVolumeBytes)}</div> : null;
  }
  if (usage.cpuPercent === undefined) return <div className="text-[11px] text-ink-3">Measuring usage…</div>;
  const cpuMax = (limits.cpus || 1) * 100;
  return (
    <div className="grid grid-cols-3 gap-3">
      <Meter
        label="CPU"
        value={usage.cpuPercent}
        max={limits.cpus ? cpuMax : Math.max(100, usage.cpuPercent)}
        text={`${usage.cpuPercent < 10 ? usage.cpuPercent.toFixed(1) : Math.round(usage.cpuPercent)}%${limits.cpus ? ` of ${limits.cpus * 100}%` : ""}`}
      />
      <Meter label="Memory" value={usage.memoryBytes ?? 0} max={usage.memoryLimitBytes ?? 0} text={`${formatBytes(usage.memoryBytes)} / ${formatBytes(usage.memoryLimitBytes)}`} />
      <div className="min-w-0 text-[11px] text-ink-3">
        <div className="flex items-baseline justify-between gap-2">
          <span>Disk</span>
          <span className="tabular text-ink-2">{formatBytes(usage.homeVolumeBytes)}</span>
        </div>
        <div className="mt-1 truncate">{usage.pids ?? 0} processes</div>
      </div>
    </div>
  );
}

/** The host every environment shares (admins). */
export function HostSummary({ usage }: { usage?: ResourceUsage }) {
  if (!usage || !usage.host.cpus) return null;
  const h = usage.host;
  const used = h.memTotalBytes - h.memAvailableBytes;
  const running = usage.envs.filter((e) => e.running);
  const envCpu = running.reduce((s, e) => s + (e.cpuPercent ?? 0), 0);
  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Gauge className="size-4 text-ink-3" />
          Host
        </div>
        <div className="flex-1 min-w-[180px]">
          <Meter label={`Load (${h.cpus} cores)`} value={h.load[0]} max={h.cpus} text={h.load.map((l) => l.toFixed(2)).join(" · ")} />
        </div>
        <div className="flex-1 min-w-[180px]">
          <Meter label="Memory" value={used} max={h.memTotalBytes} text={`${formatBytes(used)} / ${formatBytes(h.memTotalBytes)}`} />
        </div>
        <div className="text-xs text-ink-3">
          <Cpu className="inline size-3.5 mr-1 -mt-0.5" />
          {running.length} running, using {Math.round(envCpu)}% CPU
          {usage.idleStopHours ? ` · idle ones stop after ${usage.idleStopHours} h` : ""}
        </div>
      </div>
    </div>
  );
}

type LimitText = { memoryGb: string; cpus: string; pids: string };
const toText = (o: Partial<ResourceLimitsView> | undefined): LimitText => ({
  memoryGb: o?.memoryGb === undefined ? "" : String(o.memoryGb),
  cpus: o?.cpus === undefined ? "" : String(o.cpus),
  pids: o?.pids === undefined ? "" : String(o.pids),
});
function parseLimits(t: LimitText, blankIsDefault: boolean): Partial<ResourceLimitsView> | "invalid" {
  const out: Partial<ResourceLimitsView> = {};
  for (const k of ["memoryGb", "cpus", "pids"] as const) {
    const v = t[k].trim();
    if (!v) {
      if (!blankIsDefault) out[k] = 0;
      continue;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return "invalid";
    out[k] = n;
  }
  return out;
}

function LimitFields({ value, onChange, placeholders }: { value: LimitText; onChange: (v: LimitText) => void; placeholders: LimitText }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
      <Field label="Memory (GB)" hint="RAM, without swap beyond it.">
        <input className={inputClass} inputMode="decimal" placeholder={placeholders.memoryGb} value={value.memoryGb} onChange={(e) => onChange({ ...value, memoryGb: e.target.value })} />
      </Field>
      <Field label="CPUs" hint="Cores; fractions like 1.5 work.">
        <input className={inputClass} inputMode="decimal" placeholder={placeholders.cpus} value={value.cpus} onChange={(e) => onChange({ ...value, cpus: e.target.value })} />
      </Field>
      <Field label="Processes" hint="Processes and threads, against fork bombs.">
        <input className={inputClass} inputMode="numeric" placeholder={placeholders.pids} value={value.pids} onChange={(e) => onChange({ ...value, pids: e.target.value })} />
      </Field>
    </div>
  );
}

/** One environment's own limits and keep-awake (admins, from the card's menu). */
export function ResourcesModal({ env, defaults, onClose }: { env: EnvSummary; defaults: ResourceLimitsView; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState<LimitText>(toText(env.resources.override));
  const [keepAwake, setKeepAwake] = useState(env.resources.keepAwake);
  const parsed = parseLimits(text, true);
  const save = useMutation({
    mutationFn: () => {
      if (parsed === "invalid") throw new Error("Use numbers (0 for no limit)");
      return api<{ env: EnvSummary; needsUpdate: string[] }>(`/envs/${env.name}/resources`, {
        method: "PUT",
        body: { override: Object.keys(parsed).length ? parsed : null, keepAwake },
      });
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["envs"] });
      if (r.needsUpdate.length) toast.success(`Saved. Lifting the ${r.needsUpdate.join(" and ")} limit applies at ${env.name}'s next Update.`);
      else toast.success(`Resources for ${env.name} saved and applied`);
      onClose();
    },
  });
  const ph = toText(defaults);
  const placeholders = { memoryGb: ph.memoryGb === "0" ? "default: none" : `default: ${ph.memoryGb}`, cpus: ph.cpus === "0" ? "default: none" : `default: ${ph.cpus}`, pids: ph.pids === "0" ? "default: none" : `default: ${ph.pids}` };
  return (
    <Modal
      open
      onClose={onClose}
      title={`Resources for ${env.name}`}
      subtitle="Leave a field empty for the default from Settings → Environment resources; 0 means no limit. Changes apply to the running container right away."
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={parsed === "invalid"} onClick={() => save.mutate()}>
            Save
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <LimitFields value={text} onChange={setText} placeholders={placeholders} />
        <p className="text-xs text-ink-3">Now: {describeLimits(env.resources.limits)}.{env.resources.pending && ` The container still has ${describeLimits(env.resources.pending)} until its next Update.`}</p>
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-sm font-medium">Keep awake</div>
            <p className="text-xs text-ink-3 mt-0.5">Never stop this environment for being idle.</p>
          </div>
          <Toggle checked={keepAwake} onChange={setKeepAwake} label={`Keep ${env.name} awake`} />
        </div>
        {parsed === "invalid" && <Notice tone="warning">Use numbers (0 for no limit).</Notice>}
        {save.error && <Notice tone="critical">{errorMessage(save.error)}</Notice>}
      </div>
    </Modal>
  );
}

type ApplyResult = { applied: string[]; needsUpdate: string[]; failed: { env: string; error: string }[] } | { error: string };

/** Settings → Environment resources: default limits and the idle stop. */
export function EnvironmentResourcesCard({ s }: { s: Settings }) {
  const qc = useQueryClient();
  const toast = useToast();
  const d = s.resources;
  const [text, setText] = useState<LimitText>(toText(d.defaults));
  const [idle, setIdle] = useState(String(d.idleStopHours));
  const [result, setResult] = useState<ApplyResult | null>(null);
  useEffect(() => {
    setText(toText(d.defaults));
    setIdle(String(d.idleStopHours));
  }, [d.defaults, d.idleStopHours]);
  const parsed = parseLimits(text, false);
  const idleN = Number(idle.trim() || "0");
  const dirty = JSON.stringify(text) !== JSON.stringify(toText(d.defaults)) || idleN !== d.idleStopHours;
  useUnsavedChangesGuard(dirty, "Your environment resource settings aren't saved yet. Leave without saving?");
  const save = useMutation({
    mutationFn: () => {
      if (parsed === "invalid" || !Number.isFinite(idleN)) throw new Error("Use numbers (0 for no limit)");
      return api<{ settings: Settings; apply: ApplyResult }>("/resources", { method: "PUT", body: { defaults: parsed, idleStopHours: idleN } });
    },
    onSuccess: (r) => {
      qc.setQueryData<Settings>(["settings"], (old) => (old ? { ...old, ...r.settings } : old));
      qc.invalidateQueries({ queryKey: ["envs"] });
      setResult(r.apply);
      toast.success("Environment resources saved");
    },
  });
  return (
    <Card className="p-5" id="section-resources">
      <SectionTitle
        title="Environment resources"
        subtitle="How much of the shared host each environment may use, so one runaway build can't starve everyone else. Environments can have their own limits (Resources… in an environment's menu). 0 means no limit."
      />
      <h3 className="text-sm font-semibold mb-2">Default limits</h3>
      <LimitFields value={text} onChange={setText} placeholders={{ memoryGb: "0 (no limit)", cpus: "0 (no limit)", pids: "0 (no limit)" }} />
      <div className="mt-5 grid md:grid-cols-2 gap-5">
        <Field
          label="Stop idle environments after (hours)"
          hint="0: never. Idle means no model requests, no CPU use and nothing from boards, code maps or the API in that time. Work arriving through the dashboard starts it again; people can start it from Environments. The code map and review bot environments, and ones set to keep awake, are never stopped."
        >
          <input className={inputClass} inputMode="decimal" value={idle} onChange={(e) => setIdle(e.target.value)} />
        </Field>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button size="sm" variant="primary" disabled={!dirty || parsed === "invalid"} loading={save.isPending} onClick={() => save.mutate()}>
          Save and apply
        </Button>
        <span className="text-xs text-ink-3">{parsed === "invalid" ? "Use numbers (0 for no limit)." : dirty ? "Unsaved changes." : `Now: ${describeLimits(d.defaults)}; ${d.idleStopHours ? `idle stop after ${d.idleStopHours} h` : "no idle stop"}.`}</span>
      </div>
      {save.error && (
        <div className="mt-3">
          <Notice tone="critical">{errorMessage(save.error)}</Notice>
        </div>
      )}
      {result && (
        <div className="mt-3 space-y-2">
          {"error" in result ? (
            <Notice tone="warning">{result.error}</Notice>
          ) : (
            <>
              {result.failed.length > 0 && <Notice tone="warning" title="Not applied to some environments">{result.failed.map((f) => `${f.env}: ${f.error}`).join("; ")}</Notice>}
              <p className={cx("text-xs text-ink-3")}>
                {result.applied.length > 0 && <>Applied to {result.applied.join(", ")}. </>}
                {result.needsUpdate.length > 0 && <>Lifting a limit applies at the next Update in: {result.needsUpdate.join(", ")}. </>}
                {!result.applied.length && !result.needsUpdate.length && !result.failed.length && "No environments yet."}
              </p>
            </>
          )}
        </div>
      )}
    </Card>
  );
}

/** "Asleep since …" for a card whose environment the idle stop stopped. */
export function AsleepNote({ at }: { at: number }) {
  return (
    <div className="text-xs text-ink-3">
      Stopped for being idle <RelativeTime value={at} />. Work from boards, code maps or the API starts it again.
    </div>
  );
}
