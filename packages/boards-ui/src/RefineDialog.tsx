import { Eye, Pencil, RotateCcw, Wand } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { BOARD_LIMITS } from "@t3m/boards-core";
import { useApi } from "./context";
import { errorMessage } from "./feedback";
import { Button, Modal, Notice, Skeleton, cx } from "./ui";
import { Markdown } from "./bits";

/** What POST /boards/items/:id/refine answers (server/boards-refine.ts). */
interface RefineResult {
  body: string;
  model: string;
}

/**
 * Refine a description with the small model: the current text next to the refined one, which
 * can be edited before it replaces the description. Nothing is saved until Replace.
 */
export function RefineDialog({
  itemId,
  text,
  replaceLabel = "Replace description",
  onReplace,
  onClose,
}: {
  itemId: string;
  /** The description to refine (the saved one, or the draft being edited). */
  text: string;
  replaceLabel?: string;
  /** True when it was used; the dialog closes then. */
  onReplace: (body: string) => Promise<boolean> | boolean;
  onClose: () => void;
}) {
  const api = useApi();
  const [result, setResult] = useState<RefineResult | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  // Only the latest request's answer counts (Try again, or a close while one runs).
  const seq = useRef(0);

  const run = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const r = await api<RefineResult>(`/boards/items/${itemId}/refine`, { body: { body: text } });
      if (mine !== seq.current) return;
      setResult(r);
      setDraft(r.body);
      setEditing(false);
    } catch (e) {
      if (mine === seq.current) setError(errorMessage(e));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [itemId, text]);

  useEffect(() => {
    void run();
    return () => {
      seq.current++;
    };
  }, [run]);

  const changed = result !== null && draft.trim() !== "" && draft !== text;
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-5xl"
      title={
        <span className="inline-flex items-center gap-2">
          <Wand className="size-4 text-accent" /> Refine description
        </span>
      }
      subtitle={result ? `Written by ${result.model}. Check it before you use it: nothing changes until you replace the description.` : "The small model tidies the wording and structure and keeps the meaning."}
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>
            Discard
          </Button>
          <Button icon={<RotateCcw className="size-4" />} onClick={() => void run()} disabled={loading || saving}>
            Try again
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!changed || loading || draft.length > BOARD_LIMITS.body}
            onClick={async () => {
              setSaving(true);
              try {
                if (await onReplace(draft)) onClose();
              } finally {
                setSaving(false);
              }
            }}
          >
            {replaceLabel}
          </Button>
        </>
      }
    >
      {error && (
        <Notice tone="critical" title="Couldn't refine the description">
          {error}
        </Notice>
      )}
      <div className={cx("grid gap-4 md:grid-cols-2", error && "mt-3")}>
        <div className="min-w-0">
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-3">Current</h4>
          <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-line p-3">
            <Markdown text={text} />
          </div>
        </div>
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Refined</h4>
            {result && !loading && (
              <Button size="sm" variant="ghost" icon={editing ? <Eye className="size-3.5" /> : <Pencil className="size-3.5" />} onClick={() => setEditing(!editing)}>
                {editing ? "Preview" : "Edit"}
              </Button>
            )}
          </div>
          {loading ? (
            <div className="space-y-2 rounded-lg border border-line p-3" aria-busy="true" aria-label="Refining">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4" />
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : result && editing ? (
            <textarea
              aria-label="Refined description (Markdown)"
              className="block h-[60vh] min-h-48 w-full resize-y rounded-lg border border-line bg-surface px-3 py-2 font-mono text-[13px] leading-relaxed text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
              value={draft}
              maxLength={BOARD_LIMITS.body}
              onChange={(e) => setDraft(e.target.value)}
              autoFocus
            />
          ) : result ? (
            <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-line p-3">
              <Markdown text={draft} />
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-line p-3 text-sm text-ink-3">No refined text yet.</div>
          )}
        </div>
      </div>
    </Modal>
  );
}
