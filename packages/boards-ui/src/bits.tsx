import { useBoardsKit } from "./context";
import { AlertTriangle, Bot, CircleDot, GitMerge, GitPullRequest, GitPullRequestClosed, Loader2, MessageSquareText, NotebookPen, SignalHigh, SignalLow, SignalMedium, Siren, Minus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { editVersion, type EditStart } from "@t3m/boards-core";
import type { BoardItem, BoardLink, BoardStatus, BoardUser, Priority } from "@t3m/boards-core";
import { PRIORITY_LABELS, colorVar } from "./data";
import { cx } from "./ui";

export function StatusDot({ status, className }: { status: Pick<BoardStatus, "color" | "category"> | undefined; className?: string }) {
  const color = colorVar(status?.color ?? "gray");
  const done = status?.category === "done";
  return (
    <span
      aria-hidden
      className={cx("inline-block size-2.5 shrink-0 rounded-full border-2", className)}
      style={{ borderColor: color, background: done ? color : status?.category === "todo" ? "transparent" : `color-mix(in srgb, ${color} 45%, transparent)` }}
    />
  );
}

export function PriorityIcon({ priority, className }: { priority: Priority; className?: string }) {
  const label = PRIORITY_LABELS[priority];
  const cls = cx("size-3.5 shrink-0", className);
  const icon =
    priority === "urgent" ? <Siren className={cls} style={{ color: "var(--critical)" }} /> :
    priority === "high" ? <SignalHigh className={cls} style={{ color: "var(--serious)" }} /> :
    priority === "medium" ? <SignalMedium className={cx(cls, "text-ink-2")} /> :
    priority === "low" ? <SignalLow className={cx(cls, "text-ink-3")} /> :
    <Minus className={cx(cls, "text-ink-3")} />;
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex">
      {icon}
    </span>
  );
}

export function Avatar({ user, size = "sm" }: { user: BoardUser | undefined; size?: "sm" | "md" }) {
  if (!user) return null;
  const initials = (user.displayName || user.username).split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <span
      title={user.displayName}
      className={cx("grid shrink-0 place-items-center rounded-full bg-accent-wash font-semibold text-accent", size === "sm" ? "size-5 text-[9.5px]" : "size-7 text-[11px]")}
    >
      <span aria-hidden>{initials}</span>
      <span className="sr-only">{user.displayName}</span>
    </span>
  );
}

/** Labels get a stable colour from their text. */
export function labelColor(label: string): string {
  let h = 0;
  for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return colorVar(["blue", "orange", "teal", "yellow", "pink", "green", "purple", "red"][h % 8]);
}

export function LabelChip({ label, onRemove }: { label: string; onRemove?: () => void }) {
  const c = labelColor(label);
  return (
    <span
      className="inline-flex max-w-full items-center gap-1 rounded-full border px-1.5 py-px text-[11px] font-medium text-ink-2"
      style={{ borderColor: `color-mix(in srgb, ${c} 45%, var(--line))`, background: `color-mix(in srgb, ${c} 12%, transparent)` }}
    >
      <span className="truncate">{label}</span>
      {onRemove && (
        <button type="button" onClick={onRemove} className="-mr-0.5 rounded-full px-0.5 text-ink-3 hover:text-ink" aria-label={`Remove label ${label}`}>
          ×
        </button>
      )}
    </span>
  );
}

export function linkIcon(l: Pick<BoardLink, "kind" | "state" | "role">, className = "size-3.5") {
  if (l.kind === "pull_request") {
    if (l.state === "merged") return <GitMerge className={className} style={{ color: "var(--s7)" }} />;
    if (l.state === "closed") return <GitPullRequestClosed className={className} style={{ color: "var(--critical)" }} />;
    return <GitPullRequest className={className} style={{ color: "var(--good)" }} />;
  }
  if (l.kind === "issue") return <CircleDot className={className} style={{ color: l.state === "closed" ? "var(--s7)" : "var(--good)" }} />;
  if (l.state === "running") return <Loader2 className={cx(className, "animate-spin")} style={{ color: "var(--boards-accent, var(--accent))" }} />;
  if (l.role === "reviewer") return <Bot className={cx(className, "text-ink-3")} />;
  return <MessageSquareText className={cx(className, "text-ink-3")} />;
}

const LINK_STATE: Record<string, string> = {
  running: "working", idle: "idle", settled: "settled", archived: "archived", deleted: "deleted",
  open: "open", merged: "merged", closed: "closed", unknown: "",
};

export function linkLabel(l: BoardLink): string {
  if (l.kind === "thread") {
    const mode = l.mode === "plan" ? "planning" : "";
    return [l.role === "reviewer" ? "Review bot" : "Thread", l.state === "running" ? (mode || "working") : LINK_STATE[l.state]].filter(Boolean).join(" · ");
  }
  const num = l.url?.match(/\/(\d+)$/)?.[1];
  const kind = l.kind === "pull_request" ? "PR" : "Issue";
  return [`${kind}${num ? ` #${num}` : ""}`, LINK_STATE[l.state]].filter(Boolean).join(" · ");
}

/** Small badges on a card: plan state, links, warnings. */
export function CardBadges({ item }: { item: BoardItem }) {
  const badges: { key: string; node: React.ReactNode; label: string }[] = [];
  const p = item.plan;
  if (p.state === "planning" || p.state === "revising")
    badges.push({ key: "plan", label: p.state === "planning" ? "Planning…" : "Revising plan…", node: <Loader2 className="size-3 animate-spin" style={{ color: "var(--boards-accent, var(--accent))" }} /> });
  else if (p.state === "ready") badges.push({ key: "plan", label: `Plan ready v${p.version}`, node: <NotebookPen className="size-3" style={{ color: "var(--boards-accent, var(--accent))" }} /> });
  const planning = p.state === "planning" || p.state === "revising";
  // While planning, the plan badge already says what the thread is doing.
  for (const l of item.links.filter((l) => l.kind !== "issue" && !(planning && l.kind === "thread" && l.primary)).slice(0, 3))
    badges.push({ key: l.id, label: linkLabel(l), node: linkIcon(l, "size-3") });
  if (item.warnings.length) badges.push({ key: "warn", label: item.warnings[0], node: <AlertTriangle className="size-3" style={{ color: "var(--warning)" }} /> });
  if (!badges.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {badges.map((b) => (
        <span key={b.key} className="inline-flex items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink-2">
          {b.node}
          {b.label}
        </span>
      ))}
    </div>
  );
}

export function Section({ title, action, children }: { title: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex min-h-8 items-center gap-2">
        <h3 className="text-[13px] font-semibold text-ink">{title}</h3>
        <span className="flex-1" />
        {action}
      </div>
      {children}
    </section>
  );
}

export function Markdown({ text }: { text: string }) {
  const Component = useBoardsKit().Markdown;
  return <Component text={text} />;
}

/** A date that saves once complete (on blur or Enter), not on every keystroke. */
export function DateInput({
  value,
  version,
  onSave,
  label,
  disabled,
  className,
}: {
  value: string;
  /** The card's content version: the save gets `editVersion`'s. */
  version?: number;
  onSave: (v: string | null, version: number | undefined) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [start, setStart] = useState<EditStart | null>(null);
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    setStart(null);
    if (draft === value || (draft !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(draft))) return;
    onSave(draft || null, editVersion(start, { value, version }));
  };
  return (
    <input
      type="date"
      aria-label={label}
      value={draft ?? value}
      disabled={disabled}
      onChange={(e) => {
        if (draft === null) setStart({ value, version });
        setDraft(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          e.stopPropagation();
          setDraft(null);
          setStart(null);
        }
      }}
      className={cx(className, disabled && "pointer-events-none")}
    />
  );
}
