import { useBoardsClient, useBoardsKit } from "./context";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, Hammer, History, Loader2, MessageSquareDiff, NotebookPen, Play } from "lucide-react";
import { useState } from "react";
import { planView, latestPr, prNumber, boardKeyOfRef, threadModelLabel, type BoardDetail, type BoardItem, type BoardItemDetail, type ThreadModel, type ThreadModels } from "@t3m/boards-core";
import { applyItem, itemKey, useModelCatalog } from "./data";
import { modelProblem } from "@t3m/boards-core";
import { useApi } from "./context";
import { useFormat } from "./format";
import { useUnsavedChangesGuard } from "./hooks";
import { errorMessage, useToast } from "./feedback";
import { Button, Field, Menu, Modal, Notice, Select, Skeleton, Spinner, cx, inputClass } from "./ui";
import { Markdown, Section } from "./bits";
import { ModelPicker } from "./ModelPicker";
import { TranscriptButton, CloneRepoButton, PlanHistory } from "./CardExtras";

interface Target {
  name: string;
  mine: boolean;
  owner: string | null;
}
interface ProjectRow {
  id: string;
  title: string;
  workspaceRoot: string;
  remote: string | null;
  matches: boolean;
}

/** Plan → Implement for one card. One card is one thread, one branch and one PR. */
export function PlanSection({ board, item }: { board: BoardDetail; item: BoardItemDetail }) {
  const { canWrite } = useBoardsClient().capabilities;
  const kit = useBoardsKit();
  const api = useApi();
  const { ago } = useFormat();
  const qc = useQueryClient();
  const toast = useToast();
  const [dialog, setDialog] = useState<"plan" | "run" | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const thread = item.links.find((l) => l.kind === "thread" && l.primary) ?? null;
  const ended = thread ? ["settled", "archived", "deleted"].includes(thread.state) : true;
  const p = item.plan;

  const done = (next: BoardItem) => {
    applyItem(qc, board.key, next);
    void qc.invalidateQueries({ queryKey: itemKey(item.id) });
  };
  // undefined: implement with the model chosen at start; anything else replaces it for this run.
  const [implementWith, setImplementWith] = useState<ThreadModel | null | undefined>(undefined);
  const [changingModel, setChangingModel] = useState(false);
  const implementCatalog = useModelCatalog(board.key, changingModel ? thread?.env : null);
  const implement = useMutation({
    mutationFn: () => api<BoardItem>(`/boards/items/${item.id}/implement`, { method: "POST", body: implementWith !== undefined ? { implement: implementWith } : {} }),
    onSuccess: (next) => {
      done(next);
      setChangingModel(false);
      setImplementWith(undefined);
      toast.success(`Implementing ${item.ref}`, "Same thread, out of plan mode. It ends in one pull request.");
    },
    onError: (e) => toast.error("Could not start implementing", errorMessage(e)),
  });
  const sendFeedback = useMutation({
    mutationFn: (text: string) => api<BoardItem>(`/boards/items/${item.id}/plan/feedback`, { body: { text } }),
    onSuccess: (next) => {
      done(next);
      setFeedback(null);
      toast.success("Sent to the planning thread", "The revised plan replaces this one when it's ready.");
    },
    onError: (e) => toast.error("Could not send your changes", errorMessage(e)),
  });
  useUnsavedChangesGuard(!!feedback?.trim(), "Your requested changes aren't sent yet. Leave anyway?");

  const openThread = thread && kit.canOpenThread && !kit.canOpenThread(thread) ? <TranscriptButton item={item} link={thread} /> : thread?.url ? (
    <a href={thread.url} onClick={(e) => { e.preventDefault(); kit.openThread(thread); }} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[13px] text-accent hover:underline">
      Open thread <ExternalLink className="size-3" />
    </a>
  ) : null;
  const versions = item.activity.filter((a) => a.kind === "plan");

  const view = planView(item, board.statuses.find((s) => s.id === item.statusId)?.category);
  let body;
  if (view === "done") {
    const pr = latestPr(item.links) ?? item.links.findLast((l) => l.kind === "pull_request");
    const number = pr ? prNumber(pr.url) : null;
    body = <div className="space-y-2 rounded-xl border border-line p-3 text-[13px]">
      <p className="font-medium text-ink">Done</p>
      {pr ? <p><a href={pr.url ?? undefined} target="_blank" rel="noreferrer" className="text-accent hover:underline">{pr.title || `PR #${number ?? ""}`}</a> · {pr.state}</p> : <p className="text-ink-3">No pull request</p>}
      {openThread}
      {item.planMd && <details><summary className="cursor-pointer text-ink-3">Plan v{p.version}</summary><Markdown text={item.planMd} /></details>}
    </div>;
  } else if (p.state === "none" && (ended || !thread)) {
    body = (
      <div className="rounded-xl border border-dashed border-line p-4">
        <p className="text-[13px] leading-relaxed text-ink-2">
          Have an agent plan this card in plan mode. The plan lands here; then you <b className="font-medium text-ink">implement</b> it in the same thread or{" "}
          <b className="font-medium text-ink">ask for changes</b>. One card is one thread, one branch and one pull request.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" icon={<NotebookPen className="size-4" />} disabled={!canWrite} onClick={() => setDialog("plan")}>
            Plan
          </Button>
          <Button variant="ghost" icon={<Play className="size-4" />} disabled={!canWrite} onClick={() => setDialog("run")}>
            Run without plan
          </Button>
        </div>
      </div>
    );
  } else if (p.state === "none") {
    body = (
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line px-3 py-2.5 text-[13px] text-ink-2">
        {thread?.state === "running" ? <Loader2 className="size-4 animate-spin" style={{ color: "var(--boards-accent, var(--accent))" }} /> : <Hammer className="size-4 text-ink-3" />}
        <span className="flex-1">
          Working without a plan{thread?.env ? ` in ${thread.env}` : ""} · {thread?.state === "running" ? "working" : thread?.state}
        </span>
        {openThread}
      </div>
    );
  } else if (p.state === "planning") {
    body = ended ? null : (
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line px-3 py-2.5 text-[13px] text-ink-2">
        <Loader2 className="size-4 animate-spin" style={{ color: "var(--boards-accent, var(--accent))" }} />
        <span className="flex-1">Planning{thread?.env ? ` in ${thread.env}` : ""}… The plan shows up here when the agent finishes it.</span>
        {openThread}
      </div>
    );
  } else {
    const ready = p.state === "ready";
    body = (
      <div className="space-y-3">
        {p.state === "revising" && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line px-3 py-2.5 text-[13px] text-ink-2">
            <Loader2 className="size-4 animate-spin" style={{ color: "var(--boards-accent, var(--accent))" }} />
            <span className="flex-1">Revising the plan… v{p.version} is shown until the new one arrives.</span>
            {openThread}
          </div>
        )}
        {p.state === "approved" && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line px-3 py-2.5 text-[13px] text-ink-2">
            {thread?.state === "running" ? <Loader2 className="size-4 animate-spin" style={{ color: "var(--boards-accent, var(--accent))" }} /> : <Hammer className="size-4 text-ink-3" />}
            <span className="flex-1">
              Implementing plan v{p.version}
              {thread?.state && thread.state !== "running" ? ` · thread ${thread.state}` : ""}
            </span>
            {openThread}
          </div>
        )}
        {p.stale && ready && (
          <Notice
            tone="warning"
            title="Description changed since this plan"
            action={
              <Button size="sm" onClick={() => setFeedback(`The card's description changed after plan v${p.version}. The current description is:\n\n${item.body}\n\nUpdate the plan to match.`)}>
                Re-plan
              </Button>
            }
          >
            The plan may not cover what the card asks for now.
          </Notice>
        )}
        {item.planMd ? (
          <>
          <details open={p.state !== "approved"} className="group rounded-xl border border-line">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[13px] text-ink-3">
              <NotebookPen className="size-3.5" />
              Plan v{p.version}
              {p.updatedAt && <span>· {ago(p.updatedAt)}</span>}
              <span className="flex-1" />
              <span className="group-open:hidden">Show</span>
            </summary>
            <div className="border-t border-line px-4 py-3">
              <Markdown text={item.planMd} />
            </div>
          </details>
          <PlanHistory item={item} />
          </>
        ) : (
          <Skeleton className="h-24" />
        )}
        {ready && feedback === null && thread && changingModel && (
          <div className="space-y-2 rounded-xl border border-line p-3">
            <ModelPicker
              label="Implement with"
              value={implementWith !== undefined ? implementWith : implementModel(thread.models, board.threadModels)}
              onChange={setImplementWith}
              catalog={implementCatalog.data}
              loading={implementCatalog.isLoading}
              nullLabel="Keep the planning model"
            />
            <p className="text-xs text-ink-3">Only for this card. The thread switches to it before it starts implementing.</p>
          </div>
        )}
        {canWrite && ready && feedback === null && thread && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              icon={<Hammer className="size-4" />}
              loading={implement.isPending}
              disabled={!!modelProblem(implementWith ?? null)}
              onClick={() => implement.mutate()}
            >
              Implement
            </Button>
            <Button icon={<MessageSquareDiff className="size-4" />} onClick={() => setFeedback("")}>
              Request changes
            </Button>
            <span className="flex-1 text-xs text-ink-3">
              {!changingModel && (
                <>
                  Implements with {implementLabel(implementWith !== undefined ? implementWith : implementModel(thread.models, board.threadModels))} ·{" "}
                  <button type="button" className="text-accent hover:underline" onClick={() => setChangingModel(true)}>
                    Change
                  </button>
                </>
              )}
            </span>
            {openThread}
          </div>
        )}
        {ready && feedback !== null && (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (feedback.trim()) sendFeedback.mutate(feedback.trim());
            }}
          >
            <textarea
              aria-label="Changes to the plan"
              autoFocus
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              rows={5}
              maxLength={16_000}
              placeholder="What should change in the plan? The same thread revises it, still in plan mode."
              className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none placeholder:text-ink-3 focus:border-accent focus:ring-2 focus:ring-accent/20"
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={() => setFeedback(null)} disabled={sendFeedback.isPending}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" type="submit" loading={sendFeedback.isPending} disabled={!feedback.trim()}>
                Send to the thread
              </Button>
            </div>
          </form>
        )}
      </div>
    );
  }
  // With no live thread the card can always start over, whatever its plan state says.
  const restart = canWrite && view !== "done" && p.state !== "none" && ended && (
    <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-3">
      <AlertTriangle className="size-3.5" style={{ color: "var(--warning)" }} />
      <span>{thread ? `The card's thread is ${thread.state}.` : "The card has no thread."}</span>
      <Button size="sm" variant="ghost" icon={<NotebookPen className="size-3.5" />} disabled={!canWrite} onClick={() => setDialog("plan")}>
        Plan again in a new thread
      </Button>
      <Button size="sm" variant="ghost" icon={<Play className="size-3.5" />} disabled={!canWrite} onClick={() => setDialog("run")}>
        Run without plan
      </Button>
    </div>
  );

  return (
    <Section
      title={p.version > 0 ? `Plan v${p.version}` : "Plan"}
      action={view === "done" && canWrite ? <Menu label="Start again" icon={<Play className="size-3.5" />} items={[
        { label: "Plan again in a new thread", onClick: () => setDialog("plan") },
        { label: "Run without plan", onClick: () => setDialog("run") },
      ]} /> : versions.length > 1 && (
          <Button size="sm" variant="ghost" icon={<History className="size-3.5" />} aria-expanded={history} onClick={() => setHistory((h) => !h)}>
            {versions.length} versions
          </Button>
        )
      }
    >
      <div className="space-y-3">
        {body}
        {restart}
      </div>
      {history && (
        <ol className="mt-3 space-y-2">
          {[...versions].reverse().map((a) => (
            <li key={a.id}>
              <details className="rounded-xl border border-line">
                <summary className="cursor-pointer px-3 py-2 text-[13px] text-ink-2">
                  Plan v{String(a.data.version)} · {ago(a.at)}
                </summary>
                <div className="border-t border-line px-4 py-3">
                  <Markdown text={String(a.data.markdown ?? "")} />
                </div>
              </details>
            </li>
          ))}
        </ol>
      )}
      {dialog && <StartDialog kind={dialog} item={item} onClose={() => setDialog(null)} onStarted={done} />}
    </Section>
  );
}

/** The model Implement switches to: the one chosen at start, or the board's default for older threads. */
function implementModel(models: ThreadModels | undefined, defaults: ThreadModels): ThreadModel | null {
  return models ? models.implement : defaults.implement;
}
const implementLabel = (m: ThreadModel | null) => (m ? threadModelLabel(m) : "the planning model");

const RUNTIME_MODES = [
  { value: "full-access", label: "Full access" },
  { value: "auto", label: "Auto" },
  { value: "auto-accept-edits", label: "Accept edits, ask for commands" },
  { value: "approval-required", label: "Ask for everything" },
] as const;

/** Where and how the card's thread starts. */
function StartDialog({ kind, item, onClose, onStarted }: { kind: "plan" | "run"; item: BoardItemDetail; onClose: () => void; onStarted: (i: BoardItem) => void }) {
  const api = useApi();
  const toast = useToast();
  const targets = useQuery({ queryKey: ["board-targets", item.id], queryFn: () => api<{ envs: Target[] }>(`/boards/items/${item.id}/targets`) });
  const [env, setEnv] = useState("");
  const chosenEnv = env || targets.data?.envs.find((e) => e.mine)?.name || targets.data?.envs[0]?.name || "";
  const projects = useQuery({
    queryKey: ["board-projects", item.id, chosenEnv],
    enabled: !!chosenEnv,
    retry: false,
    queryFn: () =>
      api<{ projects: ProjectRow[]; prompts: { plan: string; run: string }; threadModels?: ThreadModels }>(`/boards/items/${item.id}/projects?env=${encodeURIComponent(chosenEnv)}`),
  });
  // null until someone changes a model here: then the board's defaults apply on the server.
  const [models, setModels] = useState<ThreadModels | null>(null);
  const [editModels, setEditModels] = useState(false);
  const catalog = useModelCatalog(boardKeyOfRef(item.ref), editModels ? chosenEnv : null);
  const shownModels = models ?? projects.data?.threadModels ?? { plan: null, implement: null };
  const setModel = (side: keyof ThreadModels, v: ThreadModel | null) => setModels({ ...shownModels, [side]: v });
  const modelsProblem = modelProblem(kind === "plan" ? shownModels.plan : null) ?? modelProblem(shownModels.implement);
  const [projectId, setProjectId] = useState("");
  const chosenProject = projectId || projects.data?.projects[0]?.id || "";
  const [prompt, setPrompt] = useState<string | null>(null);
  const [mode, setMode] = useState<(typeof RUNTIME_MODES)[number]["value"]>("full-access");
  const project = projects.data?.projects.find((p) => p.id === chosenProject);
  const start = useMutation({
    mutationFn: () =>
      api<BoardItem>(`/boards/items/${item.id}/${kind}`, {
        body: {
          env: chosenEnv,
          projectId: chosenProject,
          runtimeMode: mode,
          ...(prompt !== null ? { prompt } : {}),
          ...(models ? { models: kind === "plan" ? models : { implement: models.implement } } : {}),
        },
      }),
    onSuccess: (next) => {
      onStarted(next);
      toast.success(kind === "plan" ? `Planning ${item.ref}` : `Started ${item.ref}`, `In ${chosenEnv}${project ? ` · ${project.title}` : ""}, on branch for ${item.ref}.`);
      onClose();
    },
    onError: (e) => toast.error("Could not start the thread", errorMessage(e)),
  });
  const shownPrompt = prompt ?? (kind === "plan" ? projects.data?.prompts.plan : projects.data?.prompts.run) ?? "";
  const noEnvs = targets.data && targets.data.envs.length === 0;
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-2xl"
      title={kind === "plan" ? `Plan ${item.ref}` : `Run ${item.ref} without a plan`}
      subtitle={
        kind === "plan"
          ? "Starts a thread in plan mode on a new branch. Its plan comes back to this card."
          : "Starts a thread that does the work right away, on a new branch, ending in one PR."
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            loading={start.isPending}
            disabled={!chosenEnv || !chosenProject || !shownPrompt.trim() || !!modelsProblem}
            icon={kind === "plan" ? <NotebookPen className="size-4" /> : <Play className="size-4" />}
            onClick={() => start.mutate()}
          >
            {kind === "plan" ? "Start planning" : "Start thread"}
          </Button>
        </>
      }
    >
      {targets.error ? (
        <Notice tone="critical" title="Could not read where this card can run">
          {errorMessage(targets.error)}
        </Notice>
      ) : noEnvs ? (
        <Notice tone="warning" title="You don't have an environment">
          An admin gives you one on the Environments page. Then you can plan and run cards there.
        </Notice>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Environment">
              {targets.isLoading ? (
                <Skeleton className="h-9" />
              ) : (
                <Select
                  label="Environment"
                  className="w-full"
                  value={chosenEnv}
                  onChange={(v) => {
                    setEnv(v);
                    setProjectId("");
                  }}
                  options={(targets.data?.envs ?? []).map((e) => ({ value: e.name, label: e.mine || !e.owner ? e.name : `${e.name} (${e.owner})` }))}
                />
              )}
            </Field>
            <Field
              label="Project"
              hint={project ? (project.matches ? `Matches ${item.repo}` : item.repo ? `Doesn't match ${item.repo}` : project.remote ?? project.workspaceRoot) : undefined}
            >
              {projects.isLoading ? (
                <Skeleton className="h-9" />
              ) : (
                <Select
                  label="Project"
                  className="w-full"
                  value={chosenProject}
                  onChange={setProjectId}
                  options={(projects.data?.projects ?? []).map((p) => ({ value: p.id, label: `${p.matches ? "✓ " : ""}${p.title}` }))}
                />
              )}
            </Field>
          </div>
          {projects.data && projects.data.projects.length === 0 && (
            <Notice tone="warning" title={`${chosenEnv} has no projects`} action={<CloneRepoButton item={item} env={chosenEnv} onCloned={setProjectId} />}>
              Add or clone {item.repo ?? "the repository"} as a project in T3 Code there, then try again.
            </Notice>
          )}
          {projects.error && (
            <Notice tone="critical" title={`Could not read ${chosenEnv}'s projects`}>
              {errorMessage(projects.error)}
            </Notice>
          )}
          {project && !project.matches && item.repo && (
            <Notice tone="warning" title="No project matches the card's repository" action={<CloneRepoButton item={item} env={chosenEnv} onCloned={setProjectId} />}>
              Pick the right project, or clone {item.repo} into {chosenEnv} here.
            </Notice>
          )}
          <Field label="Permissions">
            <Select label="Permissions" className="w-full" value={mode} onChange={setMode} options={RUNTIME_MODES.map((m) => ({ value: m.value, label: m.label }))} />
          </Field>
          {editModels ? (
            <div className="space-y-4 rounded-xl border border-line p-3">
              {kind === "plan" && (
                <ModelPicker label="Planning" value={shownModels.plan} onChange={(v) => setModel("plan", v)} catalog={catalog.data} loading={catalog.isLoading} />
              )}
              <ModelPicker
                label={kind === "plan" ? "Implementing" : "Model"}
                value={shownModels.implement}
                onChange={(v) => setModel("implement", v)}
                catalog={catalog.data}
                loading={catalog.isLoading}
                nullLabel={kind === "plan" ? "Keep the planning model" : "Environment default"}
              />
              <p className="text-xs text-ink-3">
                {kind === "plan" ? "Implement switches the thread to the implementing model. " : ""}Defaults come from the board's settings.
              </p>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="font-medium text-ink">Model</span>
              <span className="min-w-0 flex-1 truncate text-ink-2">
                {kind === "plan"
                  ? `Plans with ${threadModelLabel(shownModels.plan)} · implements with ${shownModels.implement ? threadModelLabel(shownModels.implement) : "the same"}`
                  : threadModelLabel(shownModels.implement)}
              </span>
              <Button size="sm" variant="ghost" onClick={() => setEditModels(true)}>
                Change
              </Button>
            </div>
          )}
          <Field label="First message" hint="Built from the card. Edit it if the agent needs more context.">
            {projects.isLoading ? (
              <Skeleton className="h-40" />
            ) : (
              <textarea
                value={shownPrompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={10}
                className={cx(inputClass, "h-auto py-2 font-mono text-[12px] leading-relaxed")}
              />
            )}
          </Field>
          {start.isPending && <Spinner label="Starting the thread" />}
        </div>
      )}
    </Modal>
  );
}
