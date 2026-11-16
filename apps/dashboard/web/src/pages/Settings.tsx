import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Boxes, Calculator, GitBranch, KeyRound, Network, Package, Plus, RotateCcw, Server, SquareTerminal, Trash2, Wrench } from "lucide-react";
import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import { MAX_AGENT_INSTRUCTIONS } from "../../../server/agents";
import { defaultGitUsername, fillTemplate, normalizeGitHost } from "../../../server/git";
import { normalizeGiteaUrl } from "../../../server/gitea";
import { normalizePanelUrl, type PteroMode, type PteroServerSetting } from "../../../server/ptero";
import { SANDBOX_LIMITS, SANDBOX_SIZES, SIZE_LABELS, type SandboxSize, type SandboxTestResult } from "../../../server/sandbox";
import type { AgentSyncResult, CreatedApiKey, EnvSummary, GiteaSyncResult, GitSyncResult, ImageInfo, McpHubSyncResult, PanelServer, PriceRule, PteroTestResult, PublicApiKey, SandboxSyncResult, Settings } from "../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import { Button, Card, CopyButton, Field, IconButton, Modal, Notice, PageHeader, RelativeTime, SectionTitle, Segmented, Select, Skeleton, Spinner, Toggle, inputClass, cx } from "../components/ui";
import { api } from "../lib/api";
import { useDocumentTitle, useHashParams, useUnsavedChangesGuard } from "../lib/hooks";

// CodeMirror is large: load it only when Settings is opened.
const MarkdownEditor = lazy(() => import("../components/MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })));

type SettingsResponse = Settings & { defaultPricing: PriceRule[] };

type SettingsPatch = Partial<{ tsAuthKey: string; hostnamePrefix: string; image: string; pricing: PriceRule[] }>;
type SaveFn = (patch: SettingsPatch, opts: { success: string; onSuccess?: () => void }) => void;

const SECTIONS: { id: string; label: string; icon: ReactNode }[] = [
  { id: "tailnet", label: "Tailnet", icon: <Network className="size-4" /> },
  { id: "tools", label: "Environment tools", icon: <Wrench className="size-4" /> },
  { id: "git", label: "Git", icon: <GitBranch className="size-4" /> },
  { id: "gitea", label: "Gitea CLI", icon: <SquareTerminal className="size-4" /> },
  { id: "agents", label: "Agent instructions", icon: <Bot className="size-4" /> },
  { id: "sandbox", label: "Cloud sandboxes", icon: <Boxes className="size-4" /> },
  { id: "ptero", label: "Pterodactyl", icon: <Server className="size-4" /> },
  { id: "api", label: "Developer API", icon: <KeyRound className="size-4" /> },
  { id: "pricing", label: "Pricing", icon: <Calculator className="size-4" /> },
];

export function SettingsPage() {
  useDocumentTitle("Settings");
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api<SettingsResponse>("/settings") });
  const save = useMutation({
    mutationFn: (patch: SettingsPatch) => api<Settings>("/settings", { method: "PUT", body: patch }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["settings"] }),
  });
  const onSave: SaveFn = (patch, opts) =>
    save.mutate(patch, {
      onSuccess: () => {
        toast.success(opts.success);
        opts.onSuccess?.();
      },
      onError: (e) => toast.error("Could not save settings", errorMessage(e)),
    });

  const [params, setParams] = useHashParams();
  const [current, setCurrent] = useState(params.get("section") ?? SECTIONS[0].id);
  const jumped = useRef(false);
  // Jump to the linked section once the cards have rendered.
  useEffect(() => {
    if (!q.data || jumped.current) return;
    jumped.current = true;
    const id = params.get("section");
    if (id) document.getElementById(`section-${id}`)?.scrollIntoView({ block: "start" });
  }, [q.data, params]);
  // Highlight the section being read.
  useEffect(() => {
    if (!q.data) return;
    const els = SECTIONS.map((x) => document.getElementById(`section-${x.id}`)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver(
      (entries) => {
        const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (top) setCurrent(top.target.id.replace(/^section-/, ""));
      },
      { rootMargin: "-80px 0px -60% 0px" },
    );
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [q.data]);
  const jump = (id: string) => {
    setCurrent(id);
    setParams({ section: id });
    document.getElementById(`section-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const header = <PageHeader title="Settings" description="Stored on the host in the dashboard's data volume." />;
  if (!q.data) {
    return (
      <div className="space-y-6 max-w-5xl">
        {header}
        {q.error ? (
          <Notice tone="critical" title="Could not load settings" action={<Button size="sm" onClick={() => q.refetch()}>Retry</Button>}>
            {errorMessage(q.error)}
          </Notice>
        ) : (
          [0, 1, 2].map((i) => <Skeleton key={i} className="h-48 rounded-[14px]" />)
        )}
      </div>
    );
  }
  const s = q.data;
  return (
    <div className="space-y-6">
      {header}
      <div className="lg:grid lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-8">
        <nav aria-label="Settings sections" className="sticky top-14 z-20 -mx-4 mb-4 border-b border-line bg-page/90 px-4 py-2 backdrop-blur lg:top-20 lg:mx-0 lg:mb-0 lg:self-start lg:border-0 lg:bg-transparent lg:p-0">
          <ul className="flex gap-1 overflow-x-auto scrollbar-none lg:flex-col">
            {SECTIONS.map((x) => (
              <li key={x.id}>
                <a
                  href={`#/settings?section=${x.id}`}
                  aria-current={current === x.id ? "location" : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    jump(x.id);
                  }}
                  className={cx(
                    "flex items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition",
                    current === x.id ? "bg-surface-2 text-ink" : "text-ink-3 hover:text-ink",
                  )}
                >
                  {x.icon}
                  {x.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="max-w-5xl min-w-0 space-y-6 [&>[id^=section-]]:scroll-mt-32 lg:[&>[id^=section-]]:scroll-mt-20">
          <TailnetCard s={s} onSave={onSave} saving={save.isPending} />
          <ImageCard image={s.image} />
          <GitCard s={s} />
          <GiteaCard s={s} />
          <AgentInstructionsCard s={s} />
          <SandboxCard s={s} />
          <PteroCard s={s} />
          <DeveloperApiCard />
          <PricingCard s={s} onSave={onSave} saving={save.isPending} />
        </div>
      </div>
    </div>
  );
}

function TailnetCard({ s, onSave, saving }: { s: SettingsResponse; onSave: SaveFn; saving: boolean }) {
  const confirm = useConfirm();
  const [key, setKey] = useState("");
  const [prefix, setPrefix] = useState(s.hostnamePrefix);
  const [image, setImage] = useState(s.image);
  useEffect(() => {
    setPrefix(s.hostnamePrefix);
    setImage(s.image);
  }, [s.hostnamePrefix, s.image]);
  const defaultsDirty = prefix !== s.hostnamePrefix || image !== s.image;
  useUnsavedChangesGuard(defaultsDirty || !!key.trim(), "Your tailnet settings aren't saved yet. Leave without saving?");
  const saveKey = () => onSave({ tsAuthKey: key.trim() }, { success: "Tailscale auth key saved", onSuccess: () => setKey("") });
  return (
    <Card className="p-5" id="section-tailnet">
      <SectionTitle title="Tailnet and environments" subtitle="Used when creating new environments. Existing ones keep their settings." />
      <div className="grid md:grid-cols-2 gap-5">
        <Field
          label="Tailscale auth key"
          hint={
            <>
              {s.tsAuthKeySet ? <>Saved: <span className="font-mono">{s.tsAuthKeyHint}</span>. </> : "Not set: each new environment shows a login link instead. "}
              Use a <b>reusable</b>, <b>pre-approved</b>, <b>tagged</b> key that is not ephemeral (admin console → Settings → Keys).
            </>
          }
        >
          <div className="flex gap-2">
            <input
              className={inputClass}
              type="password"
              autoComplete="off"
              placeholder={s.tsAuthKeySet ? "Paste a new key to replace it" : "tskey-auth-…"}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && key.trim() && saveKey()}
            />
            <Button loading={saving} disabled={!key.trim()} onClick={saveKey}>
              Save
            </Button>
            {s.tsAuthKeySet && (
              <Button
                variant="ghost"
                onClick={async () => {
                  const ok = await confirm({
                    title: "Clear the saved Tailscale auth key?",
                    body: "New environments will each show a login link to join your tailnet instead. Existing environments aren't affected.",
                    confirmLabel: "Clear key",
                    danger: true,
                  });
                  if (ok) onSave({ tsAuthKey: "" }, { success: "Tailscale auth key cleared" });
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Hostname prefix" hint={`New machines are named ${prefix || ""}<name>.`}>
            <input className={inputClass} value={prefix} onChange={(e) => setPrefix(e.target.value.toLowerCase())} />
          </Field>
          <Field label="Environment image">
            <input className={cx(inputClass, "font-mono text-xs")} value={image} onChange={(e) => setImage(e.target.value)} />
          </Field>
          <div className="col-span-2">
            <Button size="sm" loading={saving} disabled={!defaultsDirty} onClick={() => onSave({ hostnamePrefix: prefix, image }, { success: "Environment defaults saved" })}>
              Save environment defaults
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

/** What the environment image contains, read from the image itself. */
function ImageCard({ image }: { image: string }) {
  const q = useQuery({ queryKey: ["image", image], queryFn: () => api<ImageInfo>("/image"), staleTime: 60_000 });
  const info = q.data;
  const tc = info?.toolchains;
  return (
    <Card className="p-5" id="section-tools">
      <SectionTitle
        title="Environment tools"
        subtitle={
          <>
            Every environment gets these preinstalled. Other versions install on first use (for example{" "}
            <code className="font-mono text-xs">mise use node@18</code>) and are kept in the environment's home folder. To change the list, edit{" "}
            <code className="font-mono text-xs">images/t3-env/toolchains/</code> and rebuild the image.
          </>
        }
      />
      {q.isLoading ? (
        <div className="grid md:grid-cols-2 gap-x-6 gap-y-3">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-12" />
          ))}
        </div>
      ) : q.error ? (
        <Notice tone="critical">{(q.error as Error).message}</Notice>
      ) : info?.missing ? (
        <Notice tone="warning" title={`Image ${info.name} is not built`}>
          Run <code className="font-mono text-xs">docker compose build</code> on the host to build it.
        </Notice>
      ) : !tc ? (
        <Notice tone="info" title="This image doesn't list its tools">
          It was built before toolchains were added. Rebuild it with <code className="font-mono text-xs">docker compose build t3-env-image</code>, then update
          your environments from the Environments page.
        </Notice>
      ) : (
        <>
          <div className="text-xs text-ink-3 mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <Package className="size-3.5" />
              <span className="font-mono">{info.name}</span>
            </span>
            <span>
              <RelativeTime value={tc.built || info.created} prefix="built" />
            </span>
            {tc.toolchains === "minimal" && <span className="text-ink-2">minimal build: one version per language</span>}
          </div>
          <div className="grid md:grid-cols-2 gap-x-6 gap-y-3">
            {tc.languages.map((l) => (
              <div key={l.name} className="min-w-0">
                <div className="text-sm font-medium">{l.name}</div>
                <div className="flex flex-wrap gap-1 mt-1">
                  {l.versions.map((v) => (
                    <span
                      key={v}
                      className={cx(
                        "rounded-md px-1.5 py-0.5 font-mono text-[11px] border",
                        v === l.default ? "border-accent bg-accent-wash text-ink" : "border-line text-ink-2",
                      )}
                      title={v === l.default ? "Default" : undefined}
                    >
                      {v}
                    </span>
                  ))}
                </div>
                {l.tools && <div className="text-xs text-ink-3 mt-1">{l.tools}</div>}
              </div>
            ))}
          </div>
          {tc.missing.length > 0 && (
            <div className="mt-4">
              <Notice tone="warning" title="Some tools failed to install when this image was built">
                <span className="font-mono text-xs">{tc.missing.join(", ")}</span>. Rebuilding the image usually fixes it, since
                these are often a network or rate-limit hiccup. Until then, each is one <code className="font-mono text-xs">mise use -g …</code>{" "}
                away inside an environment.
              </Notice>
            </div>
          )}
          <p className="text-xs text-ink-3 mt-4">
            Also: git, gh, glab, gt (Gitea CLI), jq, yq, ripgrep, fd, fzf, tmux, protoc, buf, shellcheck, database clients (psql, mariadb, redis-cli,
            mongosh, sqlite3) and headless Chromium. Docker is not available inside environments.
          </p>
        </>
      )}
    </Card>
  );
}

function PricingCard({ s, onSave, saving }: { s: SettingsResponse; onSave: SaveFn; saving: boolean }) {
  const [rows, setRows] = useState<PriceRule[]>(s.pricing);
  useEffect(() => setRows(s.pricing), [s.pricing]);
  const dirty = JSON.stringify(rows) !== JSON.stringify(s.pricing);
  useUnsavedChangesGuard(dirty, "Your pricing changes aren't saved yet. Leave without saving?");
  const update = (i: number, patch: Partial<PriceRule>) => setRows((r) => r.map((row, j) => (j === i ? { ...row, ...patch } : row)));
  const numInput = (i: number, field: keyof Pick<PriceRule, "input" | "output" | "cacheRead" | "cacheWrite">) => (
    <input
      type="number"
      min={0}
      step="0.01"
      className={cx(inputClass, "h-8 text-right tabular")}
      aria-label={`${rows[i].match || "New rule"} ${field}`}
      value={rows[i][field]}
      onChange={(e) => update(i, { [field]: Number(e.target.value) })}
    />
  );
  return (
    <Card className="p-5" id="section-pricing">
      <SectionTitle
        title="Pricing"
        subtitle="USD per million tokens, used for cost estimates. The first rule whose pattern matches a model wins; * matches anything. Subscription accounts aren't billed per token, so these show API-equivalent value."
        action={
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-4" />} onClick={() => setRows(s.defaultPricing)}>
              Defaults
            </Button>
            {dirty && (
              <Button size="sm" variant="ghost" onClick={() => setRows(s.pricing)}>
                Discard
              </Button>
            )}
            <Button size="sm" variant="primary" loading={saving} disabled={!dirty} onClick={() => onSave({ pricing: rows.filter((r) => r.match.trim()) }, { success: "Pricing saved" })}>
              Save pricing
            </Button>
          </div>
        }
      />
      <div className="overflow-x-auto -mx-5">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="text-left text-ink-3 border-b border-line">
              <th className="font-medium py-2 pl-5 pr-2">Model pattern</th>
              <th className="font-medium py-2 px-2 text-right w-28">Input</th>
              <th className="font-medium py-2 px-2 text-right w-28">Output</th>
              <th className="font-medium py-2 px-2 text-right w-28">Cache read</th>
              <th className="font-medium py-2 px-2 text-right w-28">Cache write</th>
              <th className="w-12 pr-5" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-b border-line last:border-0">
                <td className="py-1.5 pl-5 pr-2">
                  <input aria-label="Model pattern" className={cx(inputClass, "h-8 font-mono text-xs")} value={r.match} onChange={(e) => update(i, { match: e.target.value })} placeholder="gpt-6*" />
                </td>
                <td className="py-1.5 px-2">{numInput(i, "input")}</td>
                <td className="py-1.5 px-2">{numInput(i, "output")}</td>
                <td className="py-1.5 px-2">{numInput(i, "cacheRead")}</td>
                <td className="py-1.5 px-2">{numInput(i, "cacheWrite")}</td>
                <td className="py-1.5 pr-5 text-right">
                  <IconButton label={`Remove rule ${r.match || ""}`.trim()} tooltipSide="top" icon={<Trash2 className="size-4" />} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button size="sm" icon={<Plus className="size-4" />} onClick={() => setRows((r) => [...r, { match: "", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }])}>
          Add rule
        </Button>
        <span className="text-xs text-ink-3">OpenAI / Codex models have no default price. Add a rule (for example <span className="font-mono">gpt-*</span>) to include them in cost estimates.</span>
      </div>
    </Card>
  );
}

type GitReply = { settings: Settings; sync: GitSyncResult };

/** Environments a settings change couldn't be written to. */
function FailedEnvsNotice({ failed }: { failed: { env: string; error: string }[] }) {
  if (!failed.length) return null;
  return (
    <Notice tone="warning" title={`${failed.length} environment${failed.length === 1 ? "" : "s"} weren't updated`}>
      <ul className="mt-1 space-y-0.5 text-xs">
        {failed.map((f) => (
          <li key={f.env}>
            <span className="font-medium">{f.env}</span>: {f.error}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

/** Shows where a git change was applied and whether git in each environment gets its tokens. */
function SyncNotice({ sync }: { sync: GitSyncResult }) {
  if (sync.error) return <Notice tone="warning">{sync.error}</Notice>;
  const bad = sync.checks.filter((c) => !c.ok);
  const okEnvs = new Set(sync.checks.filter((c) => c.ok).map((c) => c.env));
  for (const c of bad) okEnvs.delete(c.env);
  const hosts = [...new Set(sync.checks.map((c) => c.host))];
  return (
    <div className="space-y-2">
      <FailedEnvsNotice failed={sync.failed} />
      {bad.length > 0 && (
        <Notice tone="critical" title="git couldn't get a token in some environments">
          <ul className="mt-1 space-y-2 text-xs">
            {bad.map((c) => (
              <li key={`${c.env}/${c.host}`}>
                <div>
                  <span className="font-medium">{c.env}</span> → <span className="font-mono">{c.protocol}://{c.host}</span>
                </div>
                {c.detail && <div className="mt-0.5 font-mono text-[11px] text-ink-3 break-all">{c.detail}</div>}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      <p className="text-xs text-ink-3">
        Written to {sync.synced} environment{sync.synced === 1 ? "" : "s"}.
        {hosts.length > 0 && okEnvs.size > 0 && (
          <>
            {" "}
            Checked inside {okEnvs.size}: git gets the token for {hosts.join(", ")}.
          </>
        )}
        {sync.unchecked.length > 0 && <> Not checked because they're stopped: {sync.unchecked.join(", ")}.</>}
        {sync.synced === 0 && " New environments get it when they're created."}
      </p>
    </div>
  );
}

function GitCard({ s }: { s: SettingsResponse }) {
  const qc = useQueryClient();
  const [lastSync, setLastSync] = useState<GitSyncResult | null>(null);
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const done = (r: GitReply) => {
    qc.setQueryData<SettingsResponse>(["settings"], (old) => (old ? { ...old, ...r.settings } : old));
    qc.invalidateQueries({ queryKey: ["envs"] });
    setLastSync(r.sync);
  };
  const remove = useMutation({
    mutationFn: (host: string) => api<GitReply>(`/git/credentials/${encodeURIComponent(host)}`, { method: "DELETE" }),
    onSuccess: (r) => {
      done(r);
      setRemoving(null);
    },
  });
  const sync = useMutation({ mutationFn: () => api<GitReply>("/git/sync", { method: "POST" }), onSuccess: done });

  return (
    <Card className="p-5 space-y-6" id="section-git">
      <SectionTitle
        title="Git"
        subtitle="Pushed into every environment, existing and new: HTTPS tokens for your git servers, and a commit author that names the environment, so every commit can be traced back to where it was made."
        action={
          <Button size="sm" variant="ghost" loading={sync.isPending} onClick={() => sync.mutate()}>
            Apply and check
          </Button>
        }
      />
      {lastSync && <SyncNotice sync={lastSync} />}
      {(remove.error || sync.error) && <Notice tone="critical">{((remove.error || sync.error) as Error).message}</Notice>}

      <div>
        <div className="flex items-end justify-between gap-3 mb-2">
          <div>
            <h3 className="text-sm font-semibold">Credentials</h3>
            <p className="text-xs text-ink-3 mt-0.5">
              One token per server. Tokens can't be viewed again after saving, only replaced. Git sends them only over HTTPS unless you allow plain HTTP for a server.
            </p>
          </div>
          <Button size="sm" variant={s.gitCredentials.length ? "secondary" : "primary"} icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
            Add server
          </Button>
        </div>
        {s.gitCredentials.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line px-4 py-5 text-center text-[13px] text-ink-3">
            No git servers yet. Add one so <span className="font-mono text-xs">git clone</span> and <span className="font-mono text-xs">git push</span> work over HTTPS in every environment.
          </div>
        ) : (
          <div className="rounded-lg border border-line divide-y divide-line">
            {s.gitCredentials.map((g) => (
              <div key={g.host} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2.5">
                <KeyRound className="size-4 text-ink-3 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-[13px] truncate">{g.allowHttp ? `http://${g.host}` : g.host}</div>
                  <div className="text-xs text-ink-3">
                    Token set · <RelativeTime value={g.updatedAt} prefix="updated" />
                    {g.customUsername && " · custom username"}
                    {g.allowHttp && <span className="text-ink-2"> · plain HTTP allowed (token sent unencrypted)</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <Button size="sm" onClick={() => setChanging(g.host)}>
                    Change token
                  </Button>
                  <IconButton label={`Remove ${g.host}`} icon={<Trash2 className="size-4" />} onClick={() => setRemoving(g.host)} />
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="text-xs text-ink-3 mt-2">
          Anyone with an environment can use these tokens, and can read them from inside it. Give each token only the repositories and permissions people should have.
        </p>
      </div>

      <AuthorSection s={s} onDone={done} />

      {adding && <CredentialModal mode="add" existing={s.gitCredentials.map((g) => g.host)} onClose={() => setAdding(false)} onDone={done} />}
      {changing && (
        <CredentialModal
          mode="change"
          host={changing}
          allowHttp={!!s.gitCredentials.find((g) => g.host === changing)?.allowHttp}
          onClose={() => setChanging(null)}
          onDone={done}
        />
      )}
      {removing && (
        <Modal
          open
          onClose={() => setRemoving(null)}
          title={`Remove the token for ${removing}?`}
          footer={
            <>
              <Button variant="ghost" onClick={() => setRemoving(null)}>Cancel</Button>
              <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(removing)}>
                Remove token
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-2">Environments stop using it right away. Revoke it on {removing} too if it shouldn't work anywhere else.</p>
        </Modal>
      )}
    </Card>
  );
}

function CredentialModal(
  props: { onClose: () => void; onDone: (r: GitReply) => void } & (
    | { mode: "add"; existing: string[] }
    | { mode: "change"; host: string; allowHttp: boolean }
  ),
) {
  const [hostInput, setHostInput] = useState("");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [showUser, setShowUser] = useState(false);
  // null: follow the scheme typed in the address (http:// turns it on).
  const [httpChoice, setHttpChoice] = useState<boolean | null>(props.mode === "change" ? props.allowHttp : null);
  const parsed = props.mode === "add" && hostInput.trim() ? normalizeGitHost(hostInput) : null;
  const allowHttp = httpChoice ?? (!!parsed && "scheme" in parsed && parsed.scheme === "http");
  const httpChanged = props.mode === "change" && allowHttp !== props.allowHttp;
  const host = props.mode === "change" ? props.host : parsed && "host" in parsed ? parsed.host : "";
  const duplicate = props.mode === "add" && !!host && props.existing.includes(host);
  const save = useMutation({
    mutationFn: () =>
      props.mode === "add"
        ? api<GitReply>("/git/credentials", { body: { host: hostInput, token, username: username.trim() || undefined, allowHttp } })
        : api<GitReply>(`/git/credentials/${encodeURIComponent(props.host)}`, {
            method: "PUT",
            body: { token: token.trim() || undefined, allowHttp, ...(showUser ? { username: username.trim() } : {}) },
          }),
    onSuccess: (r) => {
      props.onDone(r);
      props.onClose();
    },
  });
  const canSave =
    (props.mode === "add" ? !!token.trim() : !!token.trim() || httpChanged || showUser) && !!host && !duplicate && !save.isPending;
  return (
    <Modal
      open
      onClose={props.onClose}
      title={props.mode === "add" ? "Add a git server" : `Change the token for ${props.host}`}
      subtitle={props.mode === "add" ? "Every environment can then clone and push over HTTPS without signing in." : "The old token stops being used in every environment right away."}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={() => save.mutate()}>
            {props.mode === "add" ? "Save" : token.trim() ? "Replace token" : "Save"}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) save.mutate();
        }}
      >
        {props.mode === "add" && (
          <Field
            label="Server address"
            hint={
              parsed && "error" in parsed ? (
                <span className="text-critical-ink">{parsed.error}</span>
              ) : duplicate ? (
                <span className="text-critical-ink">{host} already has a token. Change it from the list instead.</span>
              ) : host ? (
                <>Saved as <span className="font-mono">{host}</span>. Applies to every repository on this server.</>
              ) : (
                "For example github.com, gitlab.com or git.example.com:8443. Pasting a repository URL works too."
              )
            }
          >
            <input className={cx(inputClass, "font-mono text-xs")} autoFocus value={hostInput} onChange={(e) => setHostInput(e.target.value)} placeholder="github.com" />
          </Field>
        )}
        <Field
          label={props.mode === "add" ? "Token" : "New token"}
          hint={props.mode === "change" ? "Leave empty to keep the current token." : host ? tokenHint(host) : undefined}
        >
          <input
            className={cx(inputClass, "font-mono text-xs")}
            type="password"
            autoComplete="off"
            autoFocus={props.mode === "change"}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Paste the token"
          />
        </Field>
        {showUser ? (
          <Field
            label="Username"
            hint={
              props.mode === "change"
                ? `Leave empty to use the default (${defaultGitUsername(host)}).`
                : `Only needed if your server checks it. Empty uses ${host ? defaultGitUsername(host) : "the default for the server"}.`
            }
          >
            <input className={cx(inputClass, "font-mono text-xs")} value={username} onChange={(e) => setUsername(e.target.value)} placeholder={host ? defaultGitUsername(host) : ""} />
          </Field>
        ) : (
          <button type="button" className="text-xs text-ink-3 hover:text-ink" onClick={() => setShowUser(true)}>
            {props.mode === "change" ? "Change the username too" : "Set a username (only some servers need one)"}
          </button>
        )}
        <div className="rounded-lg border border-line px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[13px] font-medium">Allow plain HTTP</div>
              <div className="text-xs text-ink-3 mt-0.5">For servers without HTTPS, like a LAN Gitea at http://10.0.0.5:3000.</div>
            </div>
            <Toggle checked={allowHttp} onChange={setHttpChoice} label="Allow plain HTTP" />
          </div>
          {allowHttp && (
            <p className="mt-2 text-xs text-ink-2">
              The token is sent unencrypted to <span className="font-mono">http://{host || "…"}</span>. Only use this on a network you trust.
            </p>
          )}
        </div>
        {save.error && <Notice tone="critical">{(save.error as Error).message}</Notice>}
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}

type GiteaReply = { settings: Settings; sync: GiteaSyncResult };

/** Shows where a Gitea CLI change was applied and whether gt could log in in each environment. */
function GiteaSyncNotice({ sync }: { sync: GiteaSyncResult }) {
  if (sync.error) return <Notice tone="warning">{sync.error}</Notice>;
  const bad = sync.checks.filter((c) => !c.ok);
  const okEnvs = new Set(sync.checks.filter((c) => c.ok).map((c) => c.env));
  for (const c of bad) okEnvs.delete(c.env);
  const urls = [...new Set(sync.checks.map((c) => c.url))];
  return (
    <div className="space-y-2">
      <FailedEnvsNotice failed={sync.failed} />
      {bad.length > 0 && (
        <Notice tone="critical" title="gt couldn't log in in some environments">
          <ul className="mt-1 space-y-2 text-xs">
            {bad.map((c) => (
              <li key={`${c.env}/${c.url}`}>
                <div>
                  <span className="font-medium">{c.env}</span> → <span className="font-mono">{c.url}</span>
                </div>
                {c.detail && <div className="mt-0.5 font-mono text-[11px] text-ink-3 break-all">{c.detail}</div>}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs">Check the token and that the server runs Gitea 28 or newer and can be reached from the environments. Any earlier login for that server is kept.</p>
        </Notice>
      )}
      {sync.skipped.length > 0 && (
        <Notice tone="warning" title="gt wasn't set up in some environments">
          <ul className="mt-1 space-y-0.5 text-xs">
            {sync.skipped.map((k) => (
              <li key={k.env}>
                <span className="font-medium">{k.env}</span>: {k.reason}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {sync.warnings.length > 0 && (
        <Notice tone="warning">
          <ul className="space-y-0.5 text-xs">
            {sync.warnings.map((w, i) => (
              <li key={i}>
                <span className="font-medium">{w.env}</span>: {w.message}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      <p className="text-xs text-ink-3">
        Written to {sync.synced} environment{sync.synced === 1 ? "" : "s"}.
        {urls.length > 0 && okEnvs.size > 0 && (
          <>
            {" "}
            gt is logged in to {urls.join(", ")} in {okEnvs.size}.
          </>
        )}
        {sync.unchecked.length > 0 && <> Stopped, so gt logs in when they next start: {sync.unchecked.join(", ")}.</>}
        {sync.synced === 0 && " New environments get it when they're created."}
      </p>
    </div>
  );
}

function GiteaCard({ s }: { s: SettingsResponse }) {
  const qc = useQueryClient();
  const [lastSync, setLastSync] = useState<GiteaSyncResult | null>(null);
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const done = (r: GiteaReply) => {
    qc.setQueryData<SettingsResponse>(["settings"], (old) => (old ? { ...old, ...r.settings } : old));
    setLastSync(r.sync);
  };
  const remove = useMutation({
    mutationFn: (url: string) => api<GiteaReply>(`/gitea/servers?url=${encodeURIComponent(url)}`, { method: "DELETE" }),
    onSuccess: (r) => {
      done(r);
      setRemoving(null);
    },
  });
  const makeDefault = useMutation({
    mutationFn: (url: string) => api<GiteaReply>("/gitea/servers", { method: "PUT", body: { url, isDefault: true } }),
    onSuccess: done,
  });
  const sync = useMutation({ mutationFn: () => api<GiteaReply>("/gitea/sync", { method: "POST" }), onSuccess: done });
  const error = remove.error || makeDefault.error || sync.error;

  return (
    <Card className="p-5 space-y-6" id="section-gitea">
      <SectionTitle
        title="Gitea CLI"
        subtitle={
          <>
            Logs <span className="font-mono">gt</span>, Gitea's official CLI, in to these servers in every environment, existing and new. Needs Gitea 28 or newer. Logins
            people add themselves with <span className="font-mono">gt auth login</span> are kept.
          </>
        }
        action={
          <Button size="sm" variant="ghost" loading={sync.isPending} onClick={() => sync.mutate()}>
            Apply and check
          </Button>
        }
      />
      {lastSync && <GiteaSyncNotice sync={lastSync} />}
      {error && <Notice tone="critical">{(error as Error).message}</Notice>}

      <div>
        <div className="flex items-end justify-between gap-3 mb-2">
          <div>
            <h3 className="text-sm font-semibold">Servers</h3>
            <p className="text-xs text-ink-3 mt-0.5">
              One token per server. Tokens can't be viewed again after saving, only replaced. The default server is used when no <span className="font-mono">--host</span> or repository picks one.
            </p>
          </div>
          <Button size="sm" variant={s.giteaServers.length ? "secondary" : "primary"} icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
            Add server
          </Button>
        </div>
        {s.giteaServers.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line px-4 py-5 text-center text-[13px] text-ink-3">
            No Gitea servers yet. Add one so <span className="font-mono text-xs">gt pr list</span>, <span className="font-mono text-xs">gt issue create</span> and the rest work in every environment.
          </div>
        ) : (
          <div className="rounded-lg border border-line divide-y divide-line">
            {s.giteaServers.map((g) => (
              <div key={g.url} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2.5">
                <SquareTerminal className="size-4 text-ink-3 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-[13px] truncate">
                    {g.url}
                    {g.isDefault && <span className="ml-2 rounded bg-surface-2 px-1.5 py-0.5 font-sans text-[11px] text-ink-2">Default</span>}
                  </div>
                  <div className="text-xs text-ink-3">
                    Token set · <RelativeTime value={g.updatedAt} prefix="updated" />
                    {g.url.startsWith("http://") && <span className="text-ink-2"> · plain HTTP (token sent unencrypted)</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  {!g.isDefault && (
                    <Button size="sm" variant="ghost" loading={makeDefault.isPending && makeDefault.variables === g.url} onClick={() => makeDefault.mutate(g.url)}>
                      Make default
                    </Button>
                  )}
                  <Button size="sm" onClick={() => setChanging(g.url)}>
                    Change token
                  </Button>
                  <IconButton label={`Remove ${g.url}`} icon={<Trash2 className="size-4" />} onClick={() => setRemoving(g.url)} />
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="text-xs text-ink-3 mt-2">
          Anyone with an environment can use these tokens, and can read them from inside it. Give each token only the scopes people should have.
        </p>
      </div>

      {adding && <GiteaServerModal mode="add" existing={s.giteaServers.map((g) => g.url)} first={s.giteaServers.length === 0} onClose={() => setAdding(false)} onDone={done} />}
      {changing && <GiteaServerModal mode="change" url={changing} onClose={() => setChanging(null)} onDone={done} />}
      {removing && (
        <Modal
          open
          onClose={() => setRemoving(null)}
          title={`Remove ${removing}?`}
          footer={
            <>
              <Button variant="ghost" onClick={() => setRemoving(null)}>Cancel</Button>
              <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(removing)}>
                Remove server
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-2">
            gt logs out of it in every running environment right away, and in stopped ones when they next start. Revoke the token on the server too if it shouldn't work anywhere else.
          </p>
        </Modal>
      )}
    </Card>
  );
}

function GiteaServerModal(
  props: { onClose: () => void; onDone: (r: GiteaReply) => void } & ({ mode: "add"; existing: string[]; first: boolean } | { mode: "change"; url: string }),
) {
  const [urlInput, setUrlInput] = useState("");
  const [token, setToken] = useState("");
  const [isDefault, setIsDefault] = useState(props.mode === "add" && props.first);
  const parsed = props.mode === "add" && urlInput.trim() ? normalizeGiteaUrl(urlInput) : null;
  const url = props.mode === "change" ? props.url : parsed && "url" in parsed ? parsed.url : "";
  const duplicate = props.mode === "add" && !!url && props.existing.includes(url);
  const save = useMutation({
    mutationFn: () =>
      props.mode === "add"
        ? api<GiteaReply>("/gitea/servers", { body: { url: urlInput, token, isDefault } })
        : api<GiteaReply>("/gitea/servers", { method: "PUT", body: { url: props.url, token } }),
    onSuccess: (r) => {
      props.onDone(r);
      props.onClose();
    },
  });
  const canSave = !!token.trim() && !!url && !duplicate && !save.isPending;
  return (
    <Modal
      open
      onClose={props.onClose}
      title={props.mode === "add" ? "Add a Gitea server" : `Change the token for ${props.url}`}
      subtitle={props.mode === "add" ? "gt is then logged in to it in every environment." : "gt logs in again with the new token in every environment."}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={() => save.mutate()}>
            {props.mode === "add" ? "Save" : "Replace token"}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) save.mutate();
        }}
      >
        {props.mode === "add" && (
          <Field
            label="Server address"
            hint={
              parsed && "error" in parsed ? (
                <span className="text-critical-ink">{parsed.error}</span>
              ) : duplicate ? (
                <span className="text-critical-ink">{url} is already set up. Change its token from the list instead.</span>
              ) : url ? (
                <>
                  Saved as <span className="font-mono">{url}</span>.
                  {url.startsWith("http://") && " Plain HTTP: the token is sent unencrypted, so only use this on a network you trust."}
                </>
              ) : (
                "The address you open in a browser, like https://gitea.example.com, or http://10.0.0.5:3000 for a LAN server without HTTPS."
              )
            }
          >
            <input className={cx(inputClass, "font-mono text-xs")} autoFocus value={urlInput} onChange={(e) => setUrlInput(e.target.value)} placeholder="https://gitea.example.com" />
          </Field>
        )}
        <Field
          label={props.mode === "add" ? "Token" : "New token"}
          hint={
            <>
              An access token from <span className="font-mono">{url || "your server"}/user/settings/applications</span>, with at least read access to user, plus the repository, issue and other
              scopes people need.
            </>
          }
        >
          <input
            className={cx(inputClass, "font-mono text-xs")}
            type="password"
            autoComplete="off"
            autoFocus={props.mode === "change"}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Paste the token"
          />
        </Field>
        {props.mode === "add" && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2.5">
            <div>
              <div className="text-[13px] font-medium">Default server</div>
              <div className="text-xs text-ink-3 mt-0.5">Used when no --host or repository picks one.{props.first && " The first server is always the default."}</div>
            </div>
            <Toggle checked={isDefault || props.first} onChange={setIsDefault} label="Default server" />
          </div>
        )}
        {save.error && <Notice tone="critical">{(save.error as Error).message}</Notice>}
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}

function tokenHint(host: string): string {
  const h = host.replace(/:\d+$/, "");
  if (h === "github.com") return "A fine-grained personal access token with Contents read and write on the repositories people need.";
  if (h === "gitlab.com" || h.startsWith("gitlab.")) return "A personal, project or group access token with read_repository and write_repository.";
  if (h === "bitbucket.org") return "A repository, project or workspace access token.";
  return "A personal access token, or the password for HTTPS access.";
}

function AuthorSection({ s, onDone }: { s: SettingsResponse; onDone: (r: GitReply) => void }) {
  const [enabled, setEnabled] = useState(s.gitAuthor.enabled);
  const [name, setName] = useState(s.gitAuthor.name);
  const [email, setEmail] = useState(s.gitAuthor.email);
  useEffect(() => {
    setEnabled(s.gitAuthor.enabled);
    setName(s.gitAuthor.name);
    setEmail(s.gitAuthor.email);
  }, [s.gitAuthor]);
  const envs = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs"), retry: false });
  const sample = envs.data?.[0];
  const vars = { env: sample?.name ?? "alice", owner: sample?.owner ?? (sample ? undefined : "Alice Example"), hostname: sample?.hostname ?? `${s.hostnamePrefix}alice` };
  const dirty = enabled !== s.gitAuthor.enabled || name !== s.gitAuthor.name || email !== s.gitAuthor.email;
  const toast = useToast();
  useUnsavedChangesGuard(dirty, "Your commit author changes aren't saved yet. Leave without saving?");
  const save = useMutation({
    mutationFn: () => api<GitReply>("/git/author", { method: "PUT", body: { enabled, name, email } }),
    onSuccess: (r) => {
      onDone(r);
      toast.success("Commit author saved");
    },
  });
  const previewName = fillTemplate(name, vars);
  const previewEmail = fillTemplate(email, vars).replace(/[<>\s]/g, "");
  return (
    <div>
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h3 className="text-sm font-semibold">Commit author</h3>
          <p className="text-xs text-ink-3 mt-0.5">
            Set as the system-wide git identity in each environment. Placeholders: <span className="font-mono">{"{env}"}</span>,{" "}
            <span className="font-mono">{"{owner}"}</span> (falls back to the environment name), <span className="font-mono">{"{hostname}"}</span>.
          </p>
        </div>
        <Toggle checked={enabled} onChange={setEnabled} label="Set the commit author" />
      </div>
      <div className={cx("grid md:grid-cols-2 gap-4", !enabled && "opacity-50 pointer-events-none")}>
        <Field label="Name">
          <input className={cx(inputClass, "font-mono text-xs")} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Email" hint="t3.invalid is a reserved domain that never receives mail. Use your own domain if your git server requires a verified email.">
          <input className={cx(inputClass, "font-mono text-xs")} value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 items-center gap-2 rounded-lg bg-surface-2 px-3 py-2 text-xs">
          <GitBranch className="size-3.5 text-ink-3 shrink-0" />
          {enabled ? (
            <span className="truncate">
              In <span className="font-medium">{vars.env}</span>, commits are authored as{" "}
              <span className="font-mono text-ink">
                {previewName || "…"} &lt;{previewEmail || "…"}&gt;
              </span>
            </span>
          ) : (
            <span className="text-ink-3">Off: environments use whatever author people set themselves.</span>
          )}
        </div>
        <Button size="sm" variant="primary" disabled={!dirty || (enabled && (!name.trim() || !email.trim()))} loading={save.isPending} onClick={() => save.mutate()}>
          Save author
        </Button>
        {dirty && (
          <Button size="sm" variant="ghost" onClick={() => { setName("{env} (T3)"); setEmail("{env}@t3.invalid"); }}>
            Defaults
          </Button>
        )}
      </div>
      {save.error && <div className="mt-2"><Notice tone="critical">{(save.error as Error).message}</Notice></div>}
    </div>
  );
}

// --- global agent instructions ---------------------------------------------

type AgentReply = { settings: Settings; sync: AgentSyncResult };

const STARTER_INSTRUCTIONS = `# Team guidelines

These apply in every repository on this machine. Each repository's own CLAUDE.md or AGENTS.md comes first when they disagree.

## Working style
- Read the surrounding code before changing it, and follow its conventions.
- Keep changes small and focused on the task. Ask before large refactors.
- Run the project's tests and linters before saying a change is done.

## Git
- Never force-push to \`main\` or shared branches.
- Write commit messages in the imperative mood, with a short summary line.

## Safety
- Never commit secrets, tokens or \`.env\` files.
`;

const plural = (n: number, word: string) => `${n} environment${n === 1 ? "" : "s"}${word}`;

/** Where saved instructions went: rewritten now, on next start, or not at all. */
function AgentSyncNotice({ sync }: { sync: AgentSyncResult }) {
  if (sync.error) return <Notice tone="warning">{sync.error}</Notice>;
  return (
    <div className="space-y-2">
      {sync.failed.length > 0 && (
        <Notice tone="warning" title={`${plural(sync.failed.length, "")} weren't updated`}>
          <ul className="mt-1 space-y-0.5 text-xs">
            {sync.failed.map((f) => (
              <li key={f.env}>
                <span className="font-medium">{f.env}</span>: {f.error}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {sync.outdated.length > 0 && (
        <Notice tone="warning" title="Some environments run an image that can't apply these yet">
          {sync.outdated.join(", ")}. Rebuild the image with <code className="font-mono text-xs">docker compose build t3-env-image</code>, then update
          these environments from the Environments page.
        </Notice>
      )}
      <p className="text-xs text-ink-3">
        {sync.applied.length > 0 && <>Applied in {sync.applied.join(", ")}: agents use them from their next conversation. </>}
        {sync.unchecked.length > 0 && <>Stopped, so they get them on their next start: {sync.unchecked.join(", ")}. </>}
        {sync.synced === 0 && "No environments yet. New environments get them when they're created."}
      </p>
    </div>
  );
}

function AgentInstructionsCard({ s }: { s: SettingsResponse }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(s.agentInstructions);
  const [lastSync, setLastSync] = useState<AgentSyncResult | null>(null);
  useEffect(() => setDraft(s.agentInstructions), [s.agentInstructions]);
  const dirty = draft !== s.agentInstructions;
  const tooLong = draft.length > MAX_AGENT_INSTRUCTIONS;

  // Ask before leaving the page (or switching pages) with unsaved changes.
  useUnsavedChangesGuard(dirty, "Your agent instructions aren't saved yet. Leave without saving?");
  const toast = useToast();

  const done = (r: AgentReply) => {
    qc.setQueryData<SettingsResponse>(["settings"], (old) => (old ? { ...old, ...r.settings } : old));
    setLastSync(r.sync);
  };
  const save = useMutation({
    mutationFn: () => api<AgentReply>("/agents/instructions", { method: "PUT", body: { instructions: draft } }),
    onSuccess: (r) => {
      done(r);
      toast.success("Agent instructions saved");
    },
  });
  const sync = useMutation({ mutationFn: () => api<AgentReply>("/agents/sync", { method: "POST" }), onSuccess: done });
  const error = save.error || sync.error;

  return (
    <Card className="p-5" id="section-agents">
      <SectionTitle
        title="Agent instructions"
        subtitle={
          <>
            Global instructions for Claude Code and Codex in every environment, existing and new. They're kept in a managed section of{" "}
            <code className="font-mono text-xs">~/.claude/CLAUDE.md</code> and <code className="font-mono text-xs">~/.codex/AGENTS.md</code>. Notes people
            add to those files themselves are kept.
          </>
        }
        action={
          <Button size="sm" variant="ghost" loading={sync.isPending} disabled={dirty} title={dirty ? "Save your changes first" : undefined} onClick={() => sync.mutate()}>
            Apply to environments
          </Button>
        }
      />
      <Suspense
        fallback={
          <div className="grid h-[505px] place-items-center rounded-xl border border-line">
            <Spinner />
          </div>
        }
      >
        <MarkdownEditor
          label="Agent instructions"
          value={draft}
          onChange={setDraft}
          maxLength={MAX_AGENT_INSTRUCTIONS}
          placeholder={"# Guidelines\n\nWrite instructions every agent should follow, in markdown…"}
        />
      </Suspense>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button size="sm" variant="primary" icon={<Bot className="size-4" />} disabled={!dirty || tooLong} loading={save.isPending} onClick={() => save.mutate()}>
          Save instructions
        </Button>
        {dirty && (
          <Button size="sm" variant="ghost" onClick={() => setDraft(s.agentInstructions)}>
            Discard changes
          </Button>
        )}
        {!draft.trim() && (
          <Button size="sm" variant="ghost" onClick={() => setDraft(STARTER_INSTRUCTIONS)}>
            Start from an example
          </Button>
        )}
        <span className="text-xs text-ink-3">
          {dirty
            ? "Unsaved changes."
            : s.agentInstructions.trim()
              ? "Both agents load these into every conversation, so keep them short."
              : "No global instructions yet. Saving an empty text removes the section."}
        </span>
      </div>
      {tooLong && (
        <div className="mt-3">
          <Notice tone="critical">That's over the {MAX_AGENT_INSTRUCTIONS / 1024} KB limit. Shorten it to save.</Notice>
        </div>
      )}
      {error && (
        <div className="mt-3">
          <Notice tone="critical">{(error as Error).message}</Notice>
        </div>
      )}
      {lastSync && (
        <div className="mt-3">
          <AgentSyncNotice sync={lastSync} />
        </div>
      )}
    </Card>
  );
}

type SandboxReply = { settings: Settings; sync: SandboxSyncResult };

/** Where saved cloud sandbox settings went: applied now, on next start, or needing a newer image. */
function SandboxSyncNotice({ sync, enabled }: { sync: SandboxSyncResult; enabled: boolean }) {
  if (sync.error) return <Notice tone="warning">{sync.error}</Notice>;
  return (
    <div className="space-y-2">
      <FailedEnvsNotice failed={sync.failed} />
      {enabled && sync.outdated.length > 0 && (
        <Notice tone="warning" title="Some environments run an image without the sandbox tools">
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
    setApiUrl(d.apiUrl);
    setMaxSandboxes(String(d.maxSandboxes));
    setAutoStop(String(d.autoStopMinutes));
    setCmdTimeout(String(Math.round(d.maxCommandTimeoutSec / 60)));
    setDefaultSize(d.defaultSize);
    setMaxSize(d.maxSize);
    setSnapshot(d.defaultSnapshot);
    setProviderEnv(d.providerEnvironment);
  }, [d.enabled, d.apiUrl, d.maxSandboxes, d.autoStopMinutes, d.maxCommandTimeoutSec, d.defaultSize, d.maxSize, d.defaultSnapshot, d.providerEnvironment]);

  const num = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
  const inRange = (v: number, k: keyof typeof SANDBOX_LIMITS, scale = 1) => Number.isInteger(v) && v * scale >= SANDBOX_LIMITS[k].min && v * scale <= SANDBOX_LIMITS[k].max;
  const values = {
    enabled,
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
            Gives Claude Code and Codex in every environment tools to create a cloud sandbox on{" "}
            <a className="underline" href="https://boat.dev" target="_blank" rel="noreferrer">
              boat.dev
            </a>
            , upload the committed git branch, run builds and tests there (Docker included), and delete it. Sandboxes are labelled with their
            environment, stop after the idle timeout (which erases them), and are deleted when the agent session ends. The agents only see neutral
            "sandbox" tools.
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
          <h3 className="text-sm font-semibold">Enable for all environments</h3>
          <p className="text-xs text-ink-3 mt-0.5">Registers the <span className="font-mono">sandbox</span> MCP server and adds a short usage note to the agents' instructions.</p>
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
              nothing else. Everyone with an environment can read it, so a separate boat.dev account or organization with a spending limit is a good idea.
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
    </Card>
  );
}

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
        <p className="text-xs text-ink-3 mt-0.5 mb-2">Only these environments' agents get the tools. Changes apply right away.</p>
        {envsQ.data?.length ? (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {envsQ.data.map((e) => (
              <li key={e.name} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="text-sm">
                  {e.name}
                  {e.owner && <span className="text-xs text-ink-3"> · {e.owner}</span>}
                </span>
                <Toggle
                  checked={e.features.ptero}
                  pending={setFeature.isPending && setFeature.variables?.env === e.name}
                  disabled={!d.enabled}
                  onChange={(on) => setFeature.mutate({ env: e.name, on })}
                  label={`Pterodactyl tools for ${e.name}`}
                />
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

// --- Developer API -------------------------------------------------------------

function DeveloperApiCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: () => api<PublicApiKey[]>("/api-keys") });
  const [creating, setCreating] = useState(false);
  const revoke = useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.success("API key revoked");
      void qc.invalidateQueries({ queryKey: ["api-keys"] });
    },
    onError: (e) => toast.error("Could not revoke the key", errorMessage(e)),
  });
  const base = `${window.location.origin}/api/v1`;
  const list = keys.data ?? [];

  return (
    <Card className="p-5 space-y-5" id="section-api">
      <SectionTitle
        title="Developer API"
        subtitle={
          <>
            Lets scripts, bots and CI start threads in environments, read them, send messages and follow them live over SSE, at{" "}
            <span className="font-mono">{base}</span>. Send a key as <span className="font-mono">Authorization: Bearer t3mk_…</span>. See{" "}
            <span className="font-mono">docs/developer-api.md</span>.
          </>
        }
      />
      <div>
        <div className="flex items-end justify-between gap-3 mb-2">
          <div>
            <h3 className="text-sm font-semibold">API keys</h3>
            <p className="text-xs text-ink-3 mt-0.5">A key is shown once, when it's created. It only opens the developer API, never the dashboard.</p>
          </div>
          <Button size="sm" variant={list.length ? "secondary" : "primary"} icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>
            Create key
          </Button>
        </div>
        {keys.error ? (
          <Notice tone="critical">{errorMessage(keys.error)}</Notice>
        ) : !keys.data ? (
          <Skeleton className="h-14 rounded-lg" />
        ) : list.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line px-4 py-5 text-center text-[13px] text-ink-3">No API keys yet.</div>
        ) : (
          <div className="rounded-lg border border-line divide-y divide-line">
            {list.map((k) => (
              <div key={k.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2.5">
                <KeyRound className="size-4 text-ink-3 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium truncate">
                    {k.name} <span className="font-mono text-xs text-ink-3">t3mk_…{k.hint}</span>
                  </div>
                  <div className="text-xs text-ink-3">
                    {k.envs === "*" ? "All environments" : k.envs.join(", ")} · <RelativeTime value={k.createdAt} prefix="created" /> ·{" "}
                    {k.lastUsedAt ? <RelativeTime value={k.lastUsedAt} prefix="last used" /> : "never used"}
                  </div>
                </div>
                <IconButton
                  label={`Revoke ${k.name}`}
                  icon={<Trash2 className="size-4" />}
                  onClick={async () => {
                    const ok = await confirm({
                      title: `Revoke ${k.name}?`,
                      body: "Requests with this key fail right away, and its open event streams close within 15 seconds. This can't be undone.",
                      confirmLabel: "Revoke key",
                      danger: true,
                    });
                    if (ok) revoke.mutate(k.id);
                  }}
                />
              </div>
            ))}
          </div>
        )}
        <p className="text-xs text-ink-3 mt-2">
          A key can start agents in its environments with full access, like someone using T3 Code there. Give it only the environments it needs.
        </p>
      </div>
      {creating && <CreateApiKeyModal onClose={() => setCreating(false)} onCreated={() => qc.invalidateQueries({ queryKey: ["api-keys"] })} />}
    </Card>
  );
}

function CreateApiKeyModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const envs = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"all" | "some">("some");
  const [picked, setPicked] = useState<string[]>([]);
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const create = useMutation({
    mutationFn: () => api<CreatedApiKey>("/api-keys", { body: { name, envs: scope === "all" ? "*" : picked } }),
    onSuccess: (r) => {
      setCreated(r);
      onCreated();
    },
  });
  const canCreate = !!name.trim() && (scope === "all" || picked.length > 0) && !create.isPending;

  if (created) {
    return (
      <Modal
        open
        onClose={onClose}
        title="Copy your API key"
        subtitle="It won't be shown again. If you lose it, revoke it and create another."
        footer={<Button variant="primary" onClick={onClose}>Done</Button>}
      >
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <input className={cx(inputClass, "font-mono text-xs")} readOnly value={created.key} onFocus={(e) => e.currentTarget.select()} aria-label="API key" />
            <CopyButton text={created.key} />
          </div>
          <pre className="overflow-x-auto rounded-lg bg-surface-2 p-3 text-xs font-mono text-ink-2">{`curl -H "Authorization: Bearer $T3M_KEY" \\\n  ${window.location.origin}/api/v1/envs`}</pre>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="Create an API key"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canCreate} loading={create.isPending} onClick={() => create.mutate()}>
            Create key
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canCreate) create.mutate();
        }}
      >
        <Field label="Name" hint="What uses it, e.g. CI or the Discord bot.">
          <input className={inputClass} autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="CI" />
        </Field>
        <div className="space-y-2">
          <div className="text-[13px] font-medium">Environments</div>
          <Segmented
            label="Environments"
            value={scope}
            onChange={setScope}
            options={[
              { value: "some", label: "Chosen ones" },
              { value: "all", label: "All, including new ones" },
            ]}
          />
          {scope === "some" &&
            (envs.data ? (
              envs.data.length === 0 ? (
                <p className="text-xs text-ink-3">There are no environments yet.</p>
              ) : (
                <div className="rounded-lg border border-line divide-y divide-line max-h-56 overflow-y-auto">
                  {envs.data.map((e) => (
                    <label key={e.name} className="flex items-center gap-3 px-3 py-2 text-[13px] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={picked.includes(e.name)}
                        onChange={(ev) => setPicked((p) => (ev.target.checked ? [...p, e.name] : p.filter((x) => x !== e.name)))}
                      />
                      <span className="font-mono">{e.name}</span>
                      {e.owner && <span className="text-xs text-ink-3">{e.owner}</span>}
                    </label>
                  ))}
                </div>
              )
            ) : envs.error ? (
              <Notice tone="critical">{errorMessage(envs.error)}</Notice>
            ) : (
              <Spinner />
            ))}
        </div>
        {create.error && <Notice tone="critical">{errorMessage(create.error)}</Notice>}
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}
