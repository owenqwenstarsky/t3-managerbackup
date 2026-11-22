/** Settings → Agent instructions: global instructions for every agent. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot } from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";
import { MAX_AGENT_INSTRUCTIONS } from "../../../../server/agents";
import type { AgentSyncResult, Settings } from "../../../../server/shared/types";
import { useToast } from "../../components/feedback";
import { AgentSyncNotice } from "../../components/SyncNotice";
import { Button, Card, Notice, SectionTitle, Spinner } from "../../components/ui";
import { api } from "../../lib/api";
import { useUnsavedChangesGuard } from "../../lib/hooks";
import { SettingsGate, type SettingsResponse } from "./shared";

// CodeMirror is large: load it only when this section is opened.
const MarkdownEditor = lazy(() => import("../../components/MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })));

type AgentReply = { settings: Settings; sync: AgentSyncResult };

const STARTER_INSTRUCTIONS = `# Team guidelines

These apply in every repository on this machine. Each repository's own CLAUDE.md, AGENTS.md or GEMINI.md comes first when they disagree.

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
            Global instructions for Claude Code, Codex and Gemini CLI in every environment, existing and new. They're kept in a managed section of{" "}
            <code className="font-mono text-xs">~/.claude/CLAUDE.md</code>, <code className="font-mono text-xs">~/.codex/AGENTS.md</code> and{" "}
            <code className="font-mono text-xs">~/.gemini/GEMINI.md</code>. Notes people add to those files themselves are kept.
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

export default function Section() {
  return <SettingsGate>{(s) => <AgentInstructionsCard s={s} />}</SettingsGate>;
}
