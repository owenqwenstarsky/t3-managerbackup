import { useBoardsClient } from "./context";
/**
 * Card panel pieces: the review bot's verdict, what the card waits for and
 * what waits for it, archiving, thread transcripts (other environments'
 * threads included), plan version diffs, and cloning a card's repository.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, FileText, GitCompare, Link2, Lock, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { BoardDetail, BoardItemDetail, BoardLink, ReviewInfo } from "@t3m/boards-core";
import { useApi } from "./context";
import { useFormat } from "./format";
import { errorMessage, useToast } from "./feedback";
import { Button, Modal, Notice, Select, Skeleton, StatusBadge, cx, inputClass } from "./ui";
import { applyItem, itemKey } from "./data";
import { Section } from "./bits";
import { diffLines } from "@t3m/boards-core";

// --- review verdict -------------------------------------------------------------

const VERDICT: Record<string, { label: string; tone: "info" | "warning" | "critical" }> = {
  approved: { label: "Approved", tone: "info" },
  fixed: { label: "Fixed and approved", tone: "info" },
  "changes-requested": { label: "Changes requested", tone: "warning" },
  "needs-human": { label: "Needs a person", tone: "critical" },
};

/** The bot's last verdict, under its review status. */
export function VerdictLine({ review }: { review: ReviewInfo }) {
  const { ago } = useFormat();
  const v = review.verdict;
  if (!v) return null;
  const meta = VERDICT[v.kind] ?? { label: v.kind, tone: "info" as const };
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        <StatusBadge tone={meta.tone} label={meta.label} />
        {v.sha && (
          <span>
            at <code className="font-mono">{v.sha.slice(0, 7)}</code>
          </span>
        )}
        <span>{ago(v.at)}</span>
      </div>
      {v.summary && <p className="whitespace-pre-wrap text-xs text-ink-2 line-clamp-4">{v.summary}</p>}
    </div>
  );
}

// --- dependencies and archive -----------------------------------------------------

/** "Blocked by" and "Blocks", with add and remove; and archiving the card. */
export function DepsSection({ board, item }: { board: BoardDetail; item: BoardItemDetail }) {
  const { canWrite } = useBoardsClient().capabilities;
  const api = useApi();
  const { ago } = useFormat();
  const qc = useQueryClient();
  const toast = useToast();
  const [ref, setRef] = useState("");
  const done = (r: { item: BoardItemDetail }) => {
    qc.setQueryData(itemKey(item.id), r.item);
    applyItem(qc, board.key, r.item);
  };
  const add = useMutation({
    mutationFn: () => api<{ item: BoardItemDetail }>(`/boards/items/${item.id}/deps`, { method: "POST", body: { blockedBy: ref.trim() } }),
    onSuccess: (r) => {
      done(r);
      setRef("");
    },
    onError: (e) => toast.error("Couldn't add it", errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (blocker: string) => api<{ item: BoardItemDetail }>(`/boards/items/${item.id}/deps/${blocker}`, { method: "DELETE" }),
    onSuccess: done,
    onError: (e) => toast.error("Couldn't remove it", errorMessage(e)),
  });
  const archive = useMutation({
    mutationFn: (on: boolean) => api<{ item: BoardItemDetail }>(`/boards/items/${item.id}/${on ? "archive" : "unarchive"}`, { method: "POST" }),
    onSuccess: (r, on) => {
      done(r);
      void qc.invalidateQueries({ queryKey: ["board", board.key] });
      toast.success(on ? `${item.ref} archived` : `${item.ref} restored`);
    },
  });
  const deps = item.deps ?? { blockedBy: [], blocks: [] };
  const open = deps.blockedBy.filter((d) => !d.done);
  return (
    <Section
      title="Dependencies"
      action={
        <Button size="sm" variant="ghost" icon={item.archivedAt ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />} disabled={!canWrite} loading={archive.isPending} onClick={() => archive.mutate(!item.archivedAt)}>
          {item.archivedAt ? "Restore" : "Archive"}
        </Button>
      }
    >
      {item.archivedAt && <p className="mb-2 text-xs text-ink-3">Archived {ago(item.archivedAt)}: it's left out of the board until restored.</p>}
      {open.length > 0 && (
        <p className="mb-2 inline-flex items-center gap-1.5 text-xs font-medium" style={{ color: "var(--warning)" }}>
          <Lock className="size-3.5" /> Blocked: Plan and Run wait until {open.map((d) => d.ref).join(", ")} {open.length === 1 ? "is" : "are"} done.
        </p>
      )}
      <ul className="space-y-1 text-[13px]">
        {deps.blockedBy.map((d) => (
          <li key={`by-${d.id}`} className="flex items-center gap-2">
            <span className="text-xs text-ink-3 w-20 shrink-0">Blocked by</span>
            <span className={cx("min-w-0 flex-1 truncate", d.done && "text-ink-3 line-through")}>
              <span className="font-mono text-xs">{d.ref}</span> {d.title}
            </span>
            <button type="button" className="rounded p-1 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label={`Remove ${d.ref}`} disabled={!canWrite} onClick={() => remove.mutate(d.id)}>
              <X className="size-3.5" />
            </button>
          </li>
        ))}
        {deps.blocks.map((d) => (
          <li key={`blocks-${d.id}`} className="flex items-center gap-2">
            <span className="text-xs text-ink-3 w-20 shrink-0">Blocks</span>
            <span className={cx("min-w-0 flex-1 truncate", d.done && "text-ink-3 line-through")}>
              <span className="font-mono text-xs">{d.ref}</span> {d.title}
            </span>
          </li>
        ))}
      </ul>
      <form
        className="mt-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (ref.trim()) add.mutate();
        }}
      >
        <input className={cx(inputClass, "h-8 font-mono text-xs")} disabled={!canWrite} placeholder={`Blocked by… e.g. ${board.key}-12`} value={ref} onChange={(e) => setRef(e.target.value)} aria-label="Card this one is blocked by" />
        <Button size="sm" type="submit" icon={<Link2 className="size-3.5" />} disabled={!canWrite || !ref.trim()} loading={add.isPending}>
          Add
        </Button>
      </form>
    </Section>
  );
}

// --- transcripts -------------------------------------------------------------------

interface Transcript {
  title: string;
  status: string;
  live: boolean;
  entries: { type: string; title: string | null; text: string; at: string }[];
  truncated: boolean;
  takenAt?: string;
}

/** A button on a thread link that shows its transcript (read-only, secrets masked). */
export function TranscriptButton({ item, link }: { item: BoardItemDetail; link: BoardLink }) {
  const { canWrite } = useBoardsClient().capabilities;
  const [open, setOpen] = useState(false);
  if (!canWrite) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="rounded-md p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label={`Read the transcript of ${link.title || "the thread"}`} title="Read the thread here (read-only)">
        <FileText className="size-3.5" />
      </button>
      {open && <TranscriptModal item={item} link={link} onClose={() => setOpen(false)} />}
    </>
  );
}

function TranscriptModal({ item, link, onClose }: { item: BoardItemDetail; link: BoardLink; onClose: () => void }) {
  const api = useApi();
  const { ago } = useFormat();
  const q = useQuery({ queryKey: ["transcript", item.id, link.id], queryFn: () => api<Transcript>(`/boards/items/${item.id}/links/${link.id}/transcript`) });
  const t = q.data;
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-3xl"
      title={t?.title || link.title || "Thread"}
      subtitle={
        t
          ? `${link.env ?? ""}${link.env ? " · " : ""}${t.live ? `live, ${t.status}` : `copy kept when it settled${t.takenAt ? `, ${ago(t.takenAt)}` : ""}`} · read-only, secrets masked`
          : undefined
      }
    >
      {q.isLoading ? (
        <Skeleton className="h-40" />
      ) : q.error ? (
        <Notice tone="warning">{errorMessage(q.error)}</Notice>
      ) : !t?.entries.length ? (
        <p className="text-sm text-ink-3">No messages yet.</p>
      ) : (
        <div className="max-h-[65vh] space-y-3 overflow-y-auto">
          {t.entries.map((e, i) => (
            <div key={i} className={cx("rounded-lg px-3 py-2 text-[13px]", e.type.includes("user") ? "bg-surface-2" : "border border-line")}>
              <div className="mb-1 text-[11px] uppercase tracking-wide text-ink-3">{e.type.includes("user") ? "Message" : e.type.includes("plan") ? "Plan" : "Agent"}</div>
              <div className="whitespace-pre-wrap break-words">{e.text}</div>
            </div>
          ))}
          {t.truncated && <p className="text-xs text-ink-3">Only the first {t.entries.length} messages are shown.</p>}
        </div>
      )}
    </Modal>
  );
}

// --- plan versions ------------------------------------------------------------------

/** "What changed between plan versions", from the plan entries in the card's activity. */
export function PlanHistory({ item }: { item: BoardItemDetail }) {
  const versions = useMemo(
    () =>
      item.activity
        .filter((a) => a.kind === "plan" && typeof a.data.markdown === "string")
        .map((a) => ({ version: Number(a.data.version), markdown: String(a.data.markdown) }))
        .filter((v) => Number.isFinite(v.version))
        .sort((a, b) => a.version - b.version),
    [item.activity],
  );
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState<string>("");
  const [to, setTo] = useState<string>("");
  if (versions.length < 2) return null;
  const last = versions[versions.length - 1]!;
  const prev = versions[versions.length - 2]!;
  const a = versions.find((v) => String(v.version) === from) ?? prev;
  const b = versions.find((v) => String(v.version) === to) ?? last;
  const lines = open ? diffLines(a.markdown, b.markdown) : [];
  const changed = lines.filter((l) => l.kind !== "same").length;
  const options = versions.map((v) => ({ value: String(v.version), label: `Version ${v.version}` }));
  return (
    <div className="mt-2">
      <Button size="sm" variant="ghost" icon={<GitCompare className="size-3.5" />} onClick={() => setOpen((o) => !o)}>
        {open ? "Hide changes" : `What changed in version ${last.version}`}
      </Button>
      {open && (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
            <Select label="From version" value={String(a.version)} onChange={setFrom} options={options} />
            <span>to</span>
            <Select label="To version" value={String(b.version)} onChange={setTo} options={options} />
            <span>{changed ? `${changed} changed line${changed === 1 ? "" : "s"}` : "No changes"}</span>
          </div>
          <pre className="max-h-[50vh] overflow-auto rounded-lg border border-line p-2 font-mono text-[11.5px] leading-relaxed">
            {lines.map((l, i) => (
              <div
                key={i}
                className={cx("whitespace-pre-wrap break-words px-1", l.kind === "add" && "bg-[color-mix(in_srgb,var(--accent)_14%,transparent)]", l.kind === "del" && "bg-[color-mix(in_srgb,var(--critical)_12%,transparent)] line-through opacity-70")}
              >
                <span className="select-none text-ink-3">{l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}</span>
                {l.text || " "}
              </div>
            ))}
          </pre>
        </div>
      )}
    </div>
  );
}

// --- clone the card's repository ---------------------------------------------------------

/** For the start dialog: clone the card's repository into the environment as a project. */
export function CloneRepoButton({ item, env, onCloned }: { item: BoardItemDetail; env: string; onCloned: (projectId: string) => void }) {
  const api = useApi();
  const toast = useToast();
  const qc = useQueryClient();
  const clone = useMutation({
    mutationFn: () => api<{ project: { id: string } }>(`/boards/items/${item.id}/clone`, { method: "POST", body: { env } }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["board-projects", item.id, env] });
      onCloned(r.project.id);
      toast.success(`Cloned ${item.repo} in ${env}`);
    },
    onError: (e) => toast.error("Couldn't clone it", errorMessage(e)),
  });
  if (!item.repo || !env) return null;
  return (
    <Button size="sm" loading={clone.isPending} onClick={() => clone.mutate()}>
      Clone {item.repo} in {env}
    </Button>
  );
}

// --- archive: board settings and the archived list -------------------------------------

/** Board settings: archive done cards after N days. */
export function ArchivePolicy({ board }: { board: BoardDetail }) {
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [days, setDays] = useState(board.archiveAfterDays ? String(board.archiveAfterDays) : "");
  const save = useMutation({
    mutationFn: () => api(`/boards/${board.key}/archive-policy`, { method: "PUT", body: { days: days.trim() ? Number(days) : null } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["board", board.key] });
      toast.success(days.trim() ? `Done cards are archived after ${days} days` : "Cards are only archived by hand");
    },
    onError: (e) => toast.error("Couldn't save it", errorMessage(e)),
  });
  const dirty = (days.trim() ? Number(days) : null) !== (board.archiveAfterDays ?? null);
  return (
    <div className="space-y-1.5">
      <div className="text-[13px] font-medium">Archive done cards</div>
      <div className="flex items-center gap-2">
        <input className={cx(inputClass, "w-28")} type="number" min={1} max={3650} placeholder="never" value={days} onChange={(e) => setDays(e.target.value)} aria-label="Days after which done cards are archived" />
        <span className="text-xs text-ink-3">days after they're done</span>
        <Button size="sm" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
          Save
        </Button>
      </div>
      <p className="text-xs text-ink-3">Archived cards leave the board but keep their history; find them under Archived. Empty: only by hand.</p>
    </div>
  );
}

/** The board's archived cards, with Restore. */
export function ArchivedCards({ board, onClose, onOpen }: { board: BoardDetail; onClose: () => void; onOpen: (id: string) => void }) {
  const { canWrite } = useBoardsClient().capabilities;
  const api = useApi();
  const { ago } = useFormat();
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const list = useQuery({
    queryKey: ["archived", board.key, q],
    queryFn: () => api<{ items: { id: string; ref: string; title: string; archivedAt: string }[] }>(`/boards/${board.key}/archived?q=${encodeURIComponent(q)}`),
  });
  const restore = useMutation({
    mutationFn: (id: string) => api(`/boards/items/${id}/unarchive`, { method: "POST" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["archived", board.key] });
      void qc.invalidateQueries({ queryKey: ["board", board.key] });
    },
  });
  return (
    <Modal open onClose={onClose} title={`Archived cards on ${board.title}`} width="max-w-2xl">
      <input className={cx(inputClass, "mb-3")} placeholder="Search by title or ref" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search archived cards" />
      {list.isLoading ? (
        <Skeleton className="h-24" />
      ) : !list.data?.items.length ? (
        <p className="text-sm text-ink-3">No archived cards{q ? " match" : ""}.</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {list.data.items.map((c) => (
            <li key={c.id} className="flex items-center gap-3 px-3 py-2 text-[13px]">
              <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpen(c.id)}>
                <span className="font-mono text-xs text-ink-3">{c.ref}</span> {c.title}
              </button>
              <span className="text-xs text-ink-3">{ago(c.archivedAt)}</span>
              <Button size="sm" variant="ghost" disabled={!canWrite} loading={restore.isPending && restore.variables === c.id} onClick={() => restore.mutate(c.id)}>
                Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
