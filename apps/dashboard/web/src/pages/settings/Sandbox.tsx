/** Settings → Cloud sandboxes. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Boxes } from "lucide-react";
import { useEffect, useState } from "react";
import { SANDBOX_LIMITS, SANDBOX_SIZES, SIZE_LABELS, type SandboxSize, type SandboxTestResult } from "../../../../server/sandbox";
import type { SandboxSyncResult, Settings } from "../../../../server/shared/types";
import { LiveSandboxes, SandboxEnvAccess, type SandboxAccess } from "../../components/AgentAccess";
import { useConfirm, useToast } from "../../components/feedback";
import { Button, Card, Field, Notice, SectionTitle, Select, Toggle, inputClass, cx } from "../../components/ui";
import { api } from "../../lib/api";
import { useUnsavedChangesGuard } from "../../lib/hooks";
import { FailedEnvsNotice, SettingsGate, type SettingsResponse } from "./shared";

type SandboxReply = { settings: Settings; sync: SandboxSyncResult };

/** Where saved cloud sandbox settings went: applied now, on next start, or needing a newer image. */
function SandboxSyncNotice({ sync, enabled }: { sync: SandboxSyncResult; enabled: boolean }) {
  if (sync.error) return <Notice tone="warning">{sync.error}</Notice>;
  return (
    <div className="space-y-2">
      <FailedEnvsNotice failed={sync.failed} />
      {enabled && sync.outdated.length > 0 && (
        <Notice tone="warning" title="Some environments run an image whose sandbox tools predate the MCP hub">
          {sync.outdated.join(", ")}. Rebuild the image with <code className="font-mono text-xs">docker compose build t3-env-image</code>, then update
          these environments from the Environments page.
        </Notice>
      )}
      <p className="text-xs text-ink-3">
        {sync.applied.length > 0 && (
          <>
            {enabled ? "Registered" : "Removed"} in {sync.applied.join(", ")}. {enabled ? "Agent sessions started from now on get the tools; running ones after a restart. " : ""}
          </>
        )}
        {sync.unchecked.length > 0 && <>Stopped, so they pick it up on their next start: {sync.unchecked.join(", ")}. </>}
        {sync.synced === 0 && "No environments yet. New environments get it when they're created."}
      </p>
    </div>
  );
}

const sizeOptions = SANDBOX_SIZES.map((v) => ({ value: v, label: SIZE_LABELS[v] }));

function SandboxCard({ s }: { s: SettingsResponse }) {
  const d = s.sandbox;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [enabled, setEnabled] = useState(d.enabled);
  const [access, setAccess] = useState<SandboxAccess>(d.access);
  const [key, setKey] = useState("");
  const [apiUrl, setApiUrl] = useState(d.apiUrl);
  const [maxSandboxes, setMaxSandboxes] = useState(String(d.maxSandboxes));
  const [autoStop, setAutoStop] = useState(String(d.autoStopMinutes));
  const [cmdTimeout, setCmdTimeout] = useState(String(Math.round(d.maxCommandTimeoutSec / 60)));
  const [defaultSize, setDefaultSize] = useState<SandboxSize>(d.defaultSize);
  const [maxSize, setMaxSize] = useState<SandboxSize>(d.maxSize);
  const [snapshot, setSnapshot] = useState(d.defaultSnapshot);
  const [providerEnv, setProviderEnv] = useState(d.providerEnvironment);
  const [lastSync, setLastSync] = useState<SandboxSyncResult | null>(null);
  const [test, setTest] = useState<SandboxTestResult | null>(null);
  useEffect(() => {
    setEnabled(d.enabled);
    setAccess(d.access);
    setApiUrl(d.apiUrl);
    setMaxSandboxes(String(d.maxSandboxes));
    setAutoStop(String(d.autoStopMinutes));
    setCmdTimeout(String(Math.round(d.maxCommandTimeoutSec / 60)));
    setDefaultSize(d.defaultSize);
    setMaxSize(d.maxSize);
    setSnapshot(d.defaultSnapshot);
    setProviderEnv(d.providerEnvironment);
  }, [d.enabled, d.access, d.apiUrl, d.maxSandboxes, d.autoStopMinutes, d.maxCommandTimeoutSec, d.defaultSize, d.maxSize, d.defaultSnapshot, d.providerEnvironment]);

  const num = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
  const inRange = (v: number, k: keyof typeof SANDBOX_LIMITS, scale = 1) => Number.isInteger(v) && v * scale >= SANDBOX_LIMITS[k].min && v * scale <= SANDBOX_LIMITS[k].max;
  const values = {
    enabled,
    access,
    apiUrl: apiUrl.trim().replace(/\/+$/, ""),
    maxSandboxes: num(maxSandboxes),
    autoStopMinutes: num(autoStop),
    maxCommandTimeoutSec: num(cmdTimeout) * 60,
    defaultSize,
    maxSize,
    defaultSnapshot: snapshot.trim(),
    providerEnvironment: providerEnv.trim(),
  };
  const sizesOk = SANDBOX_SIZES.indexOf(defaultSize) <= SANDBOX_SIZES.indexOf(maxSize);
  const valid =
    inRange(values.maxSandboxes, "maxSandboxes") && inRange(values.autoStopMinutes, "autoStopMinutes") && inRange(num(cmdTimeout), "maxCommandTimeoutSec", 60) && sizesOk;
  const dirty =
    !!key.trim() ||
    values.enabled !== d.enabled ||
    values.access !== d.access ||
    values.apiUrl !== d.apiUrl ||
    values.maxSandboxes !== d.maxSandboxes ||
    values.autoStopMinutes !== d.autoStopMinutes ||
    values.maxCommandTimeoutSec !== d.maxCommandTimeoutSec ||
    values.defaultSize !== d.defaultSize ||
    values.maxSize !== d.maxSize ||
    values.defaultSnapshot !== d.defaultSnapshot ||
    values.providerEnvironment !== d.providerEnvironment;
  const needsKey = enabled && !d.keySet && !key.trim();
  useUnsavedChangesGuard(dirty, "Your cloud sandbox settings aren't saved yet. Leave without saving?");

  const done = (r: SandboxReply) => {
    qc.setQueryData<SettingsResponse>(["settings"], (old) => (old ? { ...old, ...r.settings } : old));
    setLastSync(r.sync);
  };
  const save = useMutation({
    mutationFn: () => api<SandboxReply>("/sandbox", { method: "PUT", body: { ...values, ...(key.trim() ? { apiKey: key.trim() } : {}) } }),
    onSuccess: (r) => {
      done(r);
      setKey("");
      toast.success("Cloud sandbox settings saved");
    },
  });
  const clearKey = useMutation({
    mutationFn: () => api<SandboxReply>("/sandbox/key", { method: "DELETE" }),
    onSuccess: (r) => {
      done(r);
      setTest(null);
      toast.success("Sandbox API key removed");
    },
  });
  const sync = useMutation({ mutationFn: () => api<SandboxReply>("/sandbox/sync", { method: "POST" }), onSuccess: done });
  const runTest = useMutation({
    mutationFn: () => api<SandboxTestResult>("/sandbox/test", { method: "POST", body: key.trim() ? { apiKey: key.trim(), apiUrl: values.apiUrl } : {} }),
    onSuccess: setTest,
  });
  const error = save.error || clearKey.error || sync.error || runTest.error;

  return (
    <Card className="p-5" id="section-sandbox">
      <SectionTitle
        title="Cloud sandboxes"
        subtitle={
          <>
            Gives Claude Code, Codex and Gemini CLI tools to create a cloud sandbox on{" "}
            <a className="underline" href="https://boat.dev" target="_blank" rel="noreferrer">
              boat.dev
            </a>
            , upload the committed git branch, run builds and tests there (Docker included), and delete it. The MCP hub holds the key and enforces
            the limits below; environments never see it. Sandboxes are labelled with their environment, stop after the idle timeout (which erases
            them), and are deleted when the agent session ends. The agents only see neutral "sandbox" tools.
          </>
        }
        action={
          <Button size="sm" variant="ghost" loading={sync.isPending} disabled={dirty} title={dirty ? "Save your changes first" : undefined} onClick={() => sync.mutate()}>
            Apply to environments
          </Button>
        }
      />
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <h3 className="text-sm font-semibold">Enable</h3>
          <p className="text-xs text-ink-3 mt-0.5">
            Registers the <span className="font-mono">sandbox</span> MCP server in the environments picked below and adds a short usage note to the agents'
            instructions. Needs the MCP hub (<span className="font-mono">MCP_HUB_MANAGEMENT_PASSWORD</span>).
          </p>
        </div>
        <Toggle checked={enabled} onChange={setEnabled} label="Enable cloud sandboxes" />
      </div>
      <div className="grid md:grid-cols-2 gap-5">
        <Field
          label="API key"
          hint={
            <>
              {d.keySet ? <>Saved: <span className="font-mono">{d.keyHint}</span>. </> : "Not set. "}
              Create one at boat.dev (API keys) with the <span className="font-mono">ci</span> preset: it can create, use and delete its own sandboxes, and
              nothing else. It stays in the dashboard and the MCP hub; a separate boat.dev account or organization with a spending limit is still a good idea.
            </>
          }
        >
          <div className="flex gap-2">
            <input
              className={inputClass}
              type="password"
              autoComplete="off"
              placeholder={d.keySet ? "Paste a new key to replace it" : "boat_…"}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            {d.keySet && (
              <Button
                variant="ghost"
                loading={clearKey.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    title: "Remove the sandbox API key?",
                    body: "This also turns cloud sandboxes off. The tools are removed from every environment; existing sandboxes stop and erase themselves after their idle timeout.",
                    confirmLabel: "Remove key",
                    danger: true,
                  });
                  if (ok) clearKey.mutate();
                }}
              >
                Remove
              </Button>
            )}
          </div>
        </Field>
        <Field label="API URL" hint="Leave empty for boat.dev.">
          <input className={cx(inputClass, "font-mono text-xs")} placeholder="https://boat.dev/api/v1" value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} />
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 md:col-span-2">
          <Field label="Sandboxes per environment" hint={`At most this many at once (${SANDBOX_LIMITS.maxSandboxes.min}–${SANDBOX_LIMITS.maxSandboxes.max}).`}>
            <input className={inputClass} inputMode="numeric" value={maxSandboxes} onChange={(e) => setMaxSandboxes(e.target.value)} />
          </Field>
          <Field label="Idle timeout (minutes)" hint="Then the sandbox stops and its disk is erased. Commands that are running keep it alive.">
            <input className={inputClass} inputMode="numeric" value={autoStop} onChange={(e) => setAutoStop(e.target.value)} />
          </Field>
          <Field label="Longest command (minutes)" hint="Upper limit for one sandbox_exec call.">
            <input className={inputClass} inputMode="numeric" value={cmdTimeout} onChange={(e) => setCmdTimeout(e.target.value)} />
          </Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 md:col-span-2">
          <Field label="Default size" hint="Used when the agent doesn't pick one.">
            <Select label="Default size" className="w-full" value={defaultSize} onChange={(v) => setDefaultSize(v as SandboxSize)} options={sizeOptions} />
          </Field>
          <Field label="Largest allowed size" hint={sizesOk ? "Agents can't create bigger sandboxes. Bigger costs more per hour." : "Must be at least the default size."}>
            <Select label="Largest allowed size" className="w-full" value={maxSize} onChange={(v) => setMaxSize(v as SandboxSize)} options={sizeOptions} />
          </Field>
        </div>
        <Field label="Default saved snapshot" hint="Optional. A boat.dev saved snapshot new sandboxes start from, e.g. one with your toolchains installed. Empty: a clean machine.">
          <input className={cx(inputClass, "font-mono text-xs")} placeholder="none" value={snapshot} onChange={(e) => setSnapshot(e.target.value)} />
        </Field>
        <Field
          label="boat.dev environment"
          hint="Optional. Empty (recommended): sandboxes get none of the account's secrets, repos or logins. A name attaches that boat.dev environment and everything in it."
        >
          <input className={cx(inputClass, "font-mono text-xs")} placeholder="none (no account secrets)" value={providerEnv} onChange={(e) => setProviderEnv(e.target.value)} />
        </Field>
        <SandboxEnvAccess access={access} onAccess={setAccess} saved={{ enabled: d.enabled, access: d.access }} />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button size="sm" variant="primary" icon={<Boxes className="size-4" />} disabled={!dirty || !valid || needsKey} loading={save.isPending} onClick={() => save.mutate()}>
          Save
        </Button>
        <Button size="sm" variant="ghost" disabled={!d.keySet && !key.trim()} loading={runTest.isPending} onClick={() => runTest.mutate()}>
          Test connection
        </Button>
        <span className="text-xs text-ink-3">
          {needsKey ? "Add an API key to enable it." : !valid ? "Check the values above." : dirty ? "Unsaved changes." : d.enabled ? "Enabled." : "Off."}
        </span>
      </div>
      {test && (
        <div className="mt-3">
          <Notice tone={test.ok ? "info" : "critical"}>{test.message}</Notice>
        </div>
      )}
      {error && (
        <div className="mt-3">
          <Notice tone="critical">{(error as Error).message}</Notice>
        </div>
      )}
      {lastSync && (
        <div className="mt-3">
          <SandboxSyncNotice sync={lastSync} enabled={d.enabled} />
        </div>
      )}
      <LiveSandboxes enabled={d.enabled && d.keySet} />
    </Card>
  );
}

export default function Section() {
  return <SettingsGate>{(s) => <SandboxCard s={s} />}</SettingsGate>;
}
