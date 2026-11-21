import { WORKER_POOL, WORKER_POOL_LABEL } from "../../../../server/shared/workers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { BoardSummary, ReviewBotSettings as Settings } from "../../../../server/shared/boards";
import type { EnvSummary } from "../../../../server/shared/types";
import { api } from "../../lib/api";
import { confirmDiscard, useUnsavedChangesGuard } from "../../lib/hooks";
import { errorMessage, useConfirm, useToast } from "../feedback";
import { Button, Field, Modal, Notice, Select, Skeleton, Toggle, inputClass } from "../ui";

const EFFORTS = [
  { value: "", label: "Provider default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

const MarkdownEditor = lazy(() => import("../MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })));

export const reviewBotKey = ["review-bot"] as const;

/** The review bot's settings (admins): one bot for every board and repository. */
export function ReviewBotSettings({ onClose }: { onClose: () => void }) {
  const q = useQuery({ queryKey: reviewBotKey, queryFn: () => api<{ reviewBot: Settings }>("/review-bot") });
  // The form swaps this for a close that asks before dropping unsaved edits.
  const closeRef = useRef<() => void>(onClose);
  return (
    <Modal
      open
      onClose={() => closeRef.current()}
      title="Review bot"
      subtitle="Audits the pull request of every card in review from its own thread, pushes fixes to the PR branch and comments on the card for each one."
      width="max-w-2xl"
    >
      {q.error ? (
        <Notice tone="critical" title="Could not load the review bot's settings">
          {errorMessage(q.error)}
        </Notice>
      ) : q.data ? (
        <Form saved={q.data.reviewBot} onClose={onClose} closeRef={closeRef} />
      ) : (
        <Skeleton className="h-96" />
      )}
    </Modal>
  );
}

function Form({ saved, onClose, closeRef }: { saved: Settings; onClose: () => void; closeRef: MutableRefObject<() => void> }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const envsQ = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const boardsQ = useQuery({ queryKey: ["boards"], queryFn: () => api<BoardSummary[]>("/boards") });
  const [d, setD] = useState<Settings>(saved);
  const [numbers, setNumbers] = useState(() => ({ maxRounds: String(saved.maxRounds), debounceSeconds: String(saved.debounceSeconds), turnTimeoutMinutes: String(saved.turnTimeoutMinutes), stopAfterRejections: String(saved.stopAfterRejections ?? 3) }));
  const [profileBoard, setProfileBoard] = useState("");
  useEffect(() => {
    setD(saved);
    setNumbers({ maxRounds: String(saved.maxRounds), debounceSeconds: String(saved.debounceSeconds), turnTimeoutMinutes: String(saved.turnTimeoutMinutes), stopAfterRejections: String(saved.stopAfterRejections ?? 3) });
  }, [saved]);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setD((x) => ({ ...x, [k]: v }));
  const setModel = <K extends keyof Settings["model"]>(k: K, v: Settings["model"][K]) => setD((x) => ({ ...x, model: { ...x.model, [k]: v } }));

  const draft: Settings = {
    ...d,
    maxRounds: Number(numbers.maxRounds),
    debounceSeconds: Number(numbers.debounceSeconds),
    turnTimeoutMinutes: Number(numbers.turnTimeoutMinutes),
    stopAfterRejections: Number(numbers.stopAfterRejections),
  };
  const profileKey = profileBoard || (boardsQ.data ?? [])[0]?.key || "";
  const profile = d.profiles?.[profileKey] ?? {};
  const setProfileInstructions = (text: string) =>
    setD((x) => {
      const profiles = { ...(x.profiles ?? {}) };
      if (text.trim()) profiles[profileKey] = { ...profiles[profileKey], instructions: text };
      else {
        const { instructions: _drop, ...rest } = profiles[profileKey] ?? {};
        if (Object.keys(rest).length) profiles[profileKey] = rest;
        else delete profiles[profileKey];
      }
      return { ...x, profiles };
    });
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  useUnsavedChangesGuard(dirty, "Your review bot changes aren't saved. Discard them?");

  const save = useMutation({
    mutationFn: () =>
      api<{ reviewBot: Settings }>("/review-bot", {
        method: "PUT",
        body: { ...draft, name: draft.name.trim(), model: { ...draft.model, provider: draft.model.provider.trim(), model: draft.model.model.trim() } },
      }),
    onSuccess: (r) => {
      qc.setQueryData(reviewBotKey, r);
      toast.success("Review bot saved", r.reviewBot.enabled ? "It starts on cards in review with an open PR within a minute." : undefined);
    },
    onError: (e) => toast.error("Couldn't save", errorMessage(e)),
  });

  const workers = (envsQ.data ?? []).filter((e) => e.role === "worker");
  const envOptions = [
    { value: "", label: "Pick an environment…" },
    { value: WORKER_POOL, label: `${WORKER_POOL_LABEL}${workers.length ? `: ${workers.length}` : ": none yet"}` },
    ...(envsQ.data ?? []).map((e) => ({ value: e.name, label: `${e.name}${e.role === "worker" ? " (worker)" : ""}${e.dockerState === "running" ? "" : ` (${e.dockerState})`}` })),
  ];
  if (d.env && !envOptions.some((o) => o.value === d.env)) envOptions.push({ value: d.env, label: `${d.env} (missing)` });
  const effortSupported = d.model.provider === "claudeAgent" || d.model.provider === "codex";
  const allBoards = d.boards.length === 0;
  const toggleBoard = (key: string, on: boolean) => set("boards", on ? [...d.boards, key] : d.boards.filter((k) => k !== key));

  const close = async () => {
    if (!dirty || (await confirmDiscard(confirm))) onClose();
  };
  closeRef.current = () => void close();

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2.5">
        <div>
          <div className="text-[13px] font-medium">{d.enabled ? "On" : "Off"}</div>
          <div className="text-xs text-ink-3">Turning it off starts no new reviews and no follow-ups; running reviews still settle when their PR merges.</div>
        </div>
        <Toggle checked={d.enabled} onChange={(v) => set("enabled", v)} label="Review bot on" />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" hint="Shown on cards and in the implementing thread's updates.">
          <input className={inputClass} value={d.name} maxLength={60} onChange={(e) => set("name", e.target.value)} />
        </Field>
        <Field
          label="Reviewer environment"
          hint="Review threads run here; repositories are cloned to /home/dev/reviews and cleaned up when reviews end. Its git tokens must be able to push to PR branches. A worker environment (or the worker pool) keeps reviews out of people's environments and their usage limits."
        >
          <Select value={d.env} onChange={(v) => set("env", v)} options={envOptions} className="w-full" label="Reviewer environment" />
        </Field>
        <div className="grid grid-cols-[1fr_1.4fr] gap-2">
          <Field label="Provider" hint="T3 provider instance">
            <input className={inputClass} value={d.model.provider} onChange={(e) => setModel("provider", e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Model">
            <input className={inputClass} value={d.model.model} onChange={(e) => setModel("model", e.target.value)} spellCheck={false} />
          </Field>
        </div>
        <Field label="Reasoning effort" hint={effortSupported ? undefined : "Only Claude (claudeAgent) and Codex (codex) threads take an effort; others use their default."}>
          <Select value={d.model.effort} onChange={(v) => setModel("effort", v)} options={EFFORTS} className="w-full" label="Reasoning effort" />
        </Field>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2 sm:col-span-2">
          <div>
            <div className="text-[13px] font-medium">Fast mode</div>
            <div className="text-xs text-ink-3">Faster turns where the model offers it. Audits usually want depth more than speed.</div>
          </div>
          <Toggle checked={d.model.fastMode} onChange={(v) => setModel("fastMode", v)} label="Fast mode" />
        </div>
      </div>

      <div className="space-y-2">
        <div className="text-[13px] font-medium">Boards</div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={allBoards} onChange={(e) => set("boards", e.target.checked ? [] : (boardsQ.data ?? []).map((b) => b.key))} />
          Every board, including new ones
        </label>
        {!allBoards && (
          <div className="grid gap-1.5 rounded-lg border border-line p-3 sm:grid-cols-2">
            {(boardsQ.data ?? []).map((b) => (
              <label key={b.key} className="flex min-w-0 items-center gap-2 text-sm">
                <input type="checkbox" checked={d.boards.includes(b.key)} onChange={(e) => toggleBoard(b.key, e.target.checked)} />
                <span className="font-mono text-xs text-ink-3">{b.key}</span>
                <span className="truncate">{b.title}</span>
              </label>
            ))}
            {d.boards
              .filter((k) => !(boardsQ.data ?? []).some((b) => b.key === k))
              .map((k) => (
                <label key={k} className="flex items-center gap-2 text-sm text-ink-3">
                  <input type="checkbox" checked onChange={() => toggleBoard(k, false)} />
                  <span className="font-mono text-xs">{k}</span> (no such board)
                </label>
              ))}
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="text-[13px] font-medium">Extra instructions</div>
        <Suspense fallback={<Skeleton className="h-[180px]" />}>
          <MarkdownEditor
            label="Extra review instructions"
            value={d.instructions}
            onChange={(v) => set("instructions", v)}
            maxLength={8000}
            height={180}
            placeholder="What else the bot should check, e.g. “Every SQL query takes parameters; no string building.”"
          />
        </Suspense>
        <p className="text-xs text-ink-3">Added to every audit. The bot already checks correctness, security, the card's requirements and approved plan, and tests.</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Audits per PR" hint="The first audit included. Then it stops until someone presses Run review.">
          <input className={inputClass} type="number" min={1} max={100} value={numbers.maxRounds} onChange={(e) => setNumbers((n) => ({ ...n, maxRounds: e.target.value }))} />
        </Field>
        <Field label="Wait after a push (seconds)" hint="Pushes within this window get one follow-up.">
          <input className={inputClass} type="number" min={0} max={3600} value={numbers.debounceSeconds} onChange={(e) => setNumbers((n) => ({ ...n, debounceSeconds: e.target.value }))} />
        </Field>
        <Field label="Turn time limit (minutes)" hint="A longer audit is interrupted.">
          <input className={inputClass} type="number" min={10} max={480} value={numbers.turnTimeoutMinutes} onChange={(e) => setNumbers((n) => ({ ...n, turnTimeoutMinutes: e.target.value }))} />
        </Field>
        <Field label="Stop after changes asked in a row" hint="Audits that each ask for changes, before the bot stops for a person (0: never). Keeps the bot and the implementing thread from going back and forth.">
          <input className={inputClass} type="number" min={0} max={20} value={numbers.stopAfterRejections} onChange={(e) => setNumbers((n) => ({ ...n, stopAfterRejections: e.target.value }))} />
        </Field>
      </div>

      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[13px] font-medium">Wait for CI</div>
            <div className="text-xs text-ink-3">Audit a commit once its Gitea CI has finished, and tell the bot what failed.</div>
          </div>
          <Toggle checked={!!d.waitForCi} onChange={(v) => set("waitForCi", v)} label="Wait for CI" />
        </div>
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[13px] font-medium">Review on the PR</div>
            <div className="text-xs text-ink-3">Post each verdict as a Gitea review: approve, or request changes, with the bot's summary. The Gitea CLI token's user is the reviewer.</div>
          </div>
          <Toggle checked={!!d.postPrReview} onChange={(v) => set("postPrReview", v)} label="Post reviews on the PR" />
        </div>
      </div>

      {(boardsQ.data ?? []).length > 0 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="text-[13px] font-medium">Instructions for one board</div>
            <Select value={profileKey} onChange={setProfileBoard} label="Board" options={(boardsQ.data ?? []).map((b) => ({ value: b.key, label: `${b.key}: ${b.title}${d.profiles?.[b.key]?.instructions ? " ✓" : ""}` }))} />
          </div>
          <textarea
            className={`${inputClass} h-24 py-2 text-[13px]`}
            value={profile.instructions ?? ""}
            maxLength={8000}
            onChange={(e) => setProfileInstructions(e.target.value)}
            placeholder={`Added to the audits of ${profileKey} cards, e.g. what this repository's reviews should focus on.`}
          />
        </div>
      )}

      {saved.webhookSecret && (
        <details className="text-xs text-ink-3">
          <summary className="cursor-pointer">Gitea webhook (start reviews and follow-ups at once)</summary>
          <p className="mt-2">
            In the repository (or organization) settings, add a webhook for push and pull request events to{" "}
            <span className="font-mono text-ink-2">{`${window.location.origin}/api/hooks/gitea`}</span> with this secret:{" "}
            <span className="font-mono text-ink-2 break-all">{saved.webhookSecret}</span>. Without it the bot checks every 30 seconds.
          </p>
        </details>
      )}

      <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
        <Button onClick={() => void close()}>{dirty ? "Cancel" : "Close"}</Button>
        <Button variant="primary" loading={save.isPending} disabled={!dirty} onClick={() => save.mutate()}>
          Save
        </Button>
      </div>
    </div>
  );
}
