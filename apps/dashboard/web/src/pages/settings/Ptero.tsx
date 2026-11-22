/** Settings → Pterodactyl: the game servers agents can reach. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { normalizePanelUrl, type PteroMode, type PteroServerSetting } from "../../../../server/ptero";
import type { EnvSummary, McpHubSyncResult, PanelServer, PteroTestResult, Settings } from "../../../../server/shared/types";
import { PteroAccessButton } from "../../components/AgentAccess";
import { errorMessage, useConfirm, useToast } from "../../components/feedback";
import { Button, Card, Field, Notice, SectionTitle, Select, Toggle, inputClass, cx } from "../../components/ui";
import { api } from "../../lib/api";
import { useUnsavedChangesGuard } from "../../lib/hooks";
import { FailedEnvsNotice, SettingsGate, type SettingsResponse } from "./shared";

type PteroReply = { settings: Settings; sync: McpHubSyncResult };
type AccessMode = "hidden" | PteroMode;
const accessOptions: { value: AccessMode; label: string }[] = [
  { value: "hidden", label: "Hidden" },
  { value: "read-only", label: "Read-only" },
  { value: "full", label: "Full" },
];

/** Where saved Pterodactyl settings went: the hub, and each environment. */
function PteroSyncNotice({ sync, enabled }: { sync: McpHubSyncResult; enabled: boolean }) {
  return (
    <div className="space-y-2">
      {sync.hubError && (
        <Notice tone="warning" title="The MCP hub wasn't updated">
          {sync.hubError}
        </Notice>
      )}
      {sync.error ? (
        <Notice tone="warning">{sync.error}</Notice>
      ) : (
        <>
          <FailedEnvsNotice failed={sync.failed} />
          {enabled && sync.outdated.length > 0 && (
            <Notice tone="warning" title="Some environments run an image without the Pterodactyl tools">
              {sync.outdated.join(", ")}. Rebuild the image with <code className="font-mono text-xs">docker compose build t3-env-image</code>, then update
              these environments from the Environments page.
            </Notice>
          )}
          <p className="text-xs text-ink-3">
            {sync.applied.length > 0 && <>Applied in {sync.applied.join(", ")}. New agent sessions see the change; running ones after a restart. </>}
            {sync.unchecked.length > 0 && <>Stopped, so they pick it up on their next start: {sync.unchecked.join(", ")}. </>}
          </p>
        </>
      )}
    </div>
  );
}

function PteroCard({ s }: { s: SettingsResponse }) {
  const d = s.ptero;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [enabled, setEnabled] = useState(d.enabled);
  const [key, setKey] = useState("");
  const [panelUrl, setPanelUrl] = useState(d.panelUrl);
  const [servers, setServers] = useState<PteroServerSetting[]>(d.servers);
  const [panelServers, setPanelServers] = useState<PanelServer[] | null>(null);
  const [allServers, setAllServers] = useState(false);
  const [lastSync, setLastSync] = useState<McpHubSyncResult | null>(null);
  const [test, setTest] = useState<PteroTestResult | null>(null);
  const envsQ = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  useEffect(() => {
    setEnabled(d.enabled);
    setPanelUrl(d.panelUrl);
    setServers(d.servers);
  }, [d.enabled, d.panelUrl, d.servers]);

  const url = normalizePanelUrl(panelUrl);
  const dirty = !!key.trim() || enabled !== d.enabled || url !== d.panelUrl || JSON.stringify(servers) !== JSON.stringify(d.servers);
  const needsKey = enabled && !d.keySet && !key.trim();
  const appKey = key.trim().startsWith("ptla_");
  const urlChangedWithoutKey = d.keySet && url !== d.panelUrl && !key.trim();
  useUnsavedChangesGuard(dirty, "Your Pterodactyl settings aren't saved yet. Leave without saving?");

  // The typed key goes with the typed URL; otherwise the server uses what's saved.
  const target = () => (key.trim() ? { apiKey: key.trim(), panelUrl: url } : {});
  const done = (r: PteroReply) => {
    qc.setQueryData<SettingsResponse>(["settings"], (old) => (old ? { ...old, ...r.settings } : old));
    setLastSync(r.sync);
  };
  const save = useMutation({
    mutationFn: () => api<PteroReply>("/ptero", { method: "PUT", body: { enabled, panelUrl: url, servers, ...(key.trim() ? { apiKey: key.trim() } : {}) } }),
    onSuccess: (r) => {
      done(r);
      setKey("");
      toast.success("Pterodactyl settings saved");
    },
  });
  const clearKey = useMutation({
    mutationFn: () => api<PteroReply>("/ptero/key", { method: "DELETE" }),
    onSuccess: (r) => {
      done(r);
      setTest(null);
      toast.success("Pterodactyl API key removed");
    },
  });
  const sync = useMutation({ mutationFn: () => api<PteroReply>("/ptero/sync", { method: "POST" }), onSuccess: done });
  const runTest = useMutation({ mutationFn: () => api<PteroTestResult>("/ptero/test", { method: "POST", body: target() }), onSuccess: setTest });
  const load = useMutation({
    mutationFn: () => api<{ servers: PanelServer[] }>("/ptero/servers", { method: "POST", body: { ...target(), all: allServers } }),
    onSuccess: (r) => setPanelServers(r.servers),
  });
  const setFeature = useMutation({
    mutationFn: (v: { env: string; on: boolean }) => api<{ env: EnvSummary; sync: McpHubSyncResult }>(`/envs/${v.env}/features`, { method: "PUT", body: { ptero: v.on } }),
    onSuccess: (r, v) => {
      qc.invalidateQueries({ queryKey: ["envs"] });
      setLastSync(r.sync);
      toast.success(`Pterodactyl tools ${v.on ? "turned on" : "turned off"} for ${v.env}`);
    },
    onError: (e) => toast.error("Could not change the environment", errorMessage(e)),
  });
  const error = save.error || clearKey.error || sync.error || runTest.error || load.error;

  // Rows: servers from the panel, plus saved ones the panel didn't list.
  const rows: { id: string; uuid?: string; name: string; node?: string; missing?: boolean }[] = [
    ...(panelServers ?? []).map((p) => ({ id: p.id, uuid: p.uuid, name: p.name, node: p.node })),
    ...servers.filter((x) => !panelServers?.some((p) => p.id === x.id)).map((x) => ({ id: x.id, uuid: x.uuid, name: x.name, missing: !!panelServers })),
  ];
  const entry = (id: string) => servers.find((x) => x.id === id);
  const setMode = (row: (typeof rows)[number], mode: AccessMode) =>
    setServers((cur) => {
      const rest = cur.filter((x) => x.id !== row.id);
      if (mode === "hidden") return rest;
      const old = cur.find((x) => x.id === row.id);
      const next: PteroServerSetting = { id: row.id, ...(row.uuid ? { uuid: row.uuid } : {}), name: row.name, mode, ...(old?.readyPattern ? { readyPattern: old.readyPattern } : {}) };
      return old ? cur.map((x) => (x.id === row.id ? next : x)) : [...rest, next];
    });
  const setReady = (id: string, readyPattern: string) =>
    setServers((cur) => cur.map((x) => (x.id === id ? { ...x, readyPattern: readyPattern || undefined } : x)));
  const badPattern = servers.find((x) => {
    if (!x.readyPattern) return false;
    try {
      new RegExp(x.readyPattern);
      return false;
    } catch {
      return true;
    }
  });

  return (
    <Card className="p-5" id="section-ptero">
      <SectionTitle
        title="Pterodactyl"
        subtitle={
          <>
            Lets agents in the environments you choose diagnose and manage game servers on your Pterodactyl panel: status, console, logs, files (with
            exact-string edits), uploads, power and MySQL databases. They can't create, delete, suspend or reinstall servers, and only see the servers listed
            below. The key stays in the dashboard and the internal MCP hub; environments only get a token for the hub.
          </>
        }
        action={
          <Button size="sm" variant="ghost" loading={sync.isPending} disabled={dirty} title={dirty ? "Save your changes first" : undefined} onClick={() => sync.mutate()}>
            Apply to environments
          </Button>
        }
      />
      {!s.mcpHubConfigured && (
        <div className="mb-4">
          <Notice tone="warning" title="The MCP hub isn't set up">
            Set <code className="font-mono text-xs">MCP_HUB_MANAGEMENT_PASSWORD</code> in <code className="font-mono text-xs">deploy/.env</code> and run{" "}
            <code className="font-mono text-xs">docker compose up -d --build</code>.
          </Notice>
        </div>
      )}
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <h3 className="text-sm font-semibold">Enable</h3>
          <p className="text-xs text-ink-3 mt-0.5">
            Environments still have to be turned on one by one (below, or from the Environments page). Registers the <span className="font-mono">ptero</span> MCP
            server there and adds a usage note to the agents' instructions.
          </p>
        </div>
        <Toggle checked={enabled} onChange={setEnabled} label="Enable the Pterodactyl tools" />
      </div>
      <div className="grid md:grid-cols-2 gap-5">
        <Field label="Panel URL" hint="The address you open the panel at. The MCP hub must reach it and the Wings nodes (they're not reached over the tailnet).">
          <input className={cx(inputClass, "font-mono text-xs")} placeholder="https://panel.example.com" value={panelUrl} onChange={(e) => setPanelUrl(e.target.value)} />
        </Field>
        <Field
          label="Client API key"
          hint={
            <>
              {d.keySet ? <>Saved: <span className="font-mono">{d.keyHint}</span>. </> : "Not set. "}
              Create it under Account → API Credentials for a dedicated panel user, added as a subuser on just the servers agents need, with matching
              permissions. Application keys (ptla_) are refused.
            </>
          }
        >
          <div className="flex gap-2">
            <input
              className={inputClass}
              type="password"
              autoComplete="off"
              placeholder={d.keySet ? "Paste a new key to replace it" : "ptlc_…"}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            {d.keySet && (
              <Button
                variant="ghost"
                loading={clearKey.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    title: "Remove the Pterodactyl API key?",
                    body: "This also turns the Pterodactyl tools off and removes them from every environment.",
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
      </div>

      <div className="mt-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
          <div>
            <h3 className="text-sm font-semibold">Servers agents can use</h3>
            <p className="text-xs text-ink-3 mt-0.5">
              Read-only: status, console, logs, files and database names. Full: also console commands, power, file changes, uploads, databases and startup
              variables. Hidden servers don't exist for agents.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs text-ink-3">
              <input type="checkbox" checked={allServers} onChange={(e) => setAllServers(e.target.checked)} />
              All servers (admin keys)
            </label>
            <Button size="sm" loading={load.isPending} disabled={(!d.keySet && !key.trim()) || !url} onClick={() => load.mutate()}>
              Load servers from panel
            </Button>
          </div>
        </div>
        {rows.length === 0 ? (
          <p className="text-xs text-ink-3">{panelServers ? "The key can't see any servers." : "Load the servers from the panel to choose which ones agents may use."}</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm">
              <thead className="bg-surface-2 text-xs text-ink-3">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Server</th>
                  <th className="px-3 py-2 text-left font-medium">Access</th>
                  <th className="px-3 py-2 text-left font-medium">Ready line (regex)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const e = entry(r.id);
                  return (
                    <tr key={r.id} className="border-t border-line">
                      <td className="px-3 py-2">
                        <div className="font-medium">{r.name}</div>
                        <div className="font-mono text-xs text-ink-3">
                          {r.id}
                          {r.node ? ` · ${r.node}` : ""}
                          {r.missing ? " · not visible to this key" : ""}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <Select label={`Access to ${r.name}`} value={e?.mode ?? "hidden"} onChange={(v) => setMode(r, v)} options={accessOptions} />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          className={cx(inputClass, "font-mono text-xs")}
                          disabled={!e}
                          placeholder={e ? 'state only, e.g. Done \\(' : ""}
                          value={e?.readyPattern ?? ""}
                          onChange={(ev) => setReady(r.id, ev.target.value)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="mt-6">
        <h3 className="text-sm font-semibold">Environments</h3>
        <p className="text-xs text-ink-3 mt-0.5 mb-2">
          Only these environments' agents get the tools. Each one can also have its own access: read-only everywhere, more or less on single servers.
          Changes apply right away.
        </p>
        {envsQ.data?.length ? (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {envsQ.data.map((e) => (
              <li key={e.name} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="text-sm">
                  {e.name}
                  {e.owner && <span className="text-xs text-ink-3"> · {e.owner}</span>}
                </span>
                <span className="flex items-center gap-2">
                  {e.features.ptero && <PteroAccessButton env={e} servers={d.servers} disabled={!d.enabled} />}
                  <Toggle
                    checked={e.features.ptero}
                    pending={setFeature.isPending && setFeature.variables?.env === e.name}
                    disabled={!d.enabled}
                    onChange={(on) => setFeature.mutate({ env: e.name, on })}
                    label={`Pterodactyl tools for ${e.name}`}
                  />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-ink-3">{envsQ.isLoading ? "Loading…" : "No environments yet."}</p>
        )}
        {!d.enabled && <p className="text-xs text-ink-3 mt-1.5">Enable and save the settings above first.</p>}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="primary"
          disabled={!dirty || needsKey || appKey || urlChangedWithoutKey || !!badPattern || (enabled && !url)}
          loading={save.isPending}
          onClick={() => save.mutate()}
        >
          Save
        </Button>
        <Button size="sm" variant="ghost" disabled={(!d.keySet && !key.trim()) || !url} loading={runTest.isPending} onClick={() => runTest.mutate()}>
          Test connection
        </Button>
        <span className="text-xs text-ink-3">
          {appKey
            ? "That's an Application API key; use a Client API key (ptlc_)."
            : needsKey
              ? "Add a Client API key to enable it."
              : urlChangedWithoutKey
                ? "Enter the API key again for the new panel URL."
                : badPattern
                  ? `The ready line for ${badPattern.name} isn't a valid regex.`
                  : dirty
                    ? "Unsaved changes."
                    : d.enabled
                      ? `Enabled for ${envsQ.data?.filter((e) => e.features.ptero).length ?? 0} environment(s), ${d.servers.length} server(s).`
                      : "Off."}
        </span>
      </div>
      {test && (
        <div className="mt-3 space-y-2">
          <Notice tone={test.ok ? "info" : "critical"}>{test.message}</Notice>
          {test.nodes?.map((n) => (
            <p key={n.node} className="text-xs text-ink-3">
              Node {n.node}: {n.reachable ? "reachable from the hub" : "NOT reachable from the hub"} ({n.detail})
            </p>
          ))}
          {test.warnings.length > 0 && (
            <Notice tone="warning" title="Check these">
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
                {test.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Notice>
          )}
        </div>
      )}
      {error && (
        <div className="mt-3">
          <Notice tone="critical">{(error as Error).message}</Notice>
        </div>
      )}
      {lastSync && (
        <div className="mt-3">
          <PteroSyncNotice sync={lastSync} enabled={d.enabled} />
        </div>
      )}
    </Card>
  );
}

export default function Section() {
  return <SettingsGate>{(s) => <PteroCard s={s} />}</SettingsGate>;
}
