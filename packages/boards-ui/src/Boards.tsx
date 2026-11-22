import { useBoardsClient, useBoardsKit } from "./context";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArrowLeft, KanbanSquare, Plus, Search, Settings2, WifiOff } from "lucide-react";
import { ArchivedCards } from "./CardExtras";
import { useState } from "react";
import { BOARD_LIMITS, PRIORITIES, type BoardDetail, type BoardItem, type BoardSummary, type Priority } from "@t3m/boards-core";
import { Markdown } from "./bits";
import { BoardSettings } from "./BoardSettings";
import { BoardTable } from "./BoardTable";
import { ItemPanel } from "./ItemPanel";
import { Kanban } from "./Kanban";
import { errorMessage, useConfirm, useToast } from "./feedback";
import { Button, EmptyState, Field, Modal, Notice, PageHeader, Segmented, Select, Skeleton, Tooltip, cx, inputClass } from "./ui";
import { useApi } from "./context";
import { boardParamsPatch } from "@t3m/boards-core";
import { PRIORITY_LABELS, applyItem, matches, useBoard, type BoardFilter } from "./data";
import { confirmDiscard, useDocumentTitle, useHashParams, type HashParamsUpdate } from "./hooks";
import { useMe } from "./context";

/** Boards: the list, or one board (`#/boards?b=KEY&view=table&item=<id>`). */
export function BoardsPage() {
  const [params, setParams] = useHashParams();
  // Keys are capitals; a hand-typed `b=t3m` still opens T3M.
  const key = params.get("b")?.toUpperCase();
  if (key) return <BoardView key={key} boardKey={key} params={params} setParams={setParams} />;
  return <BoardList onOpen={(b) => setParams(boardParamsPatch({ b }), { push: true })} />;
}

export function BoardList({ onOpen }: { onOpen: (key: string) => void }) {
  const { canAdmin } = useBoardsClient().capabilities;
  const kit = useBoardsKit();
  const api = useApi();
  useDocumentTitle("Boards");
  const boards = useQuery({ queryKey: ["boards"], refetchInterval: 30_000, queryFn: () => api<BoardSummary[]>("/boards") });
  const [creating, setCreating] = useState(false);
  const { boardListActions } = useBoardsKit();
  const isAdmin = canAdmin;
  return (
    <div className="space-y-5">
      <PageHeader
        title="Boards"
        description="Plan work as cards, plan and build each one with an agent, and watch cards move as threads run and PRs merge."
        actions={
          isAdmin && (
            <>
              {boardListActions}
              <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>New board</Button>
            </>
          )
        }
      />
      {boards.error && (
        <Notice tone="critical" title="Could not load boards">
          {errorMessage(boards.error)}
        </Notice>
      )}
      {boards.isLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
      ) : boards.data?.length ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {boards.data.map((b) => (
            <a
              key={b.id}
              href={kit.cardHref(b.key)}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                e.preventDefault();
                onOpen(b.key);
              }}
              className="card block p-4 transition hover:border-line-strong"
            >
              <div className="flex items-center gap-2">
                <span className="rounded-md bg-accent-wash px-1.5 py-0.5 font-mono text-[11px] font-medium text-accent">{b.key}</span>
                <span className="min-w-0 truncate font-semibold text-ink">{b.title}</span>
              </div>
              {b.description && <p className="mt-1.5 line-clamp-2 text-[13px] text-ink-3">{b.description}</p>}
              <div className="mt-3 text-xs text-ink-3 tabular">
                {b.openCount} open · {b.itemCount} cards
              </div>
            </a>
          ))}
        </div>
      ) : (
        !boards.error && (
          <EmptyState
            icon={<KanbanSquare className="size-6" />}
            title="No boards yet"
            action={isAdmin && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>New board</Button>}
          >
            {isAdmin ? "Create a board for a project or team. Everyone on this dashboard can see it and add cards." : "An admin creates boards. Once there is one, you can add and work on cards here."}
          </EmptyState>
        )
      )}
      {creating && <NewBoard onClose={() => setCreating(false)} onCreated={onOpen} />}
    </div>
  );
}

function suggestKey(title: string): string {
  const words = title.toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  const k = words.length > 1 ? words.map((w) => w[0]).join("") : (words[0] ?? "").slice(0, 4);
  return /^[A-Z]/.test(k) ? k.slice(0, 10) : "";
}

function NewBoard({ onClose, onCreated }: { onClose: () => void; onCreated: (key: string) => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [key, setKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [description, setDescription] = useState("");
  const effectiveKey = keyTouched ? key : suggestKey(title);
  const valid = /^[A-Z][A-Z0-9]{1,9}$/.test(effectiveKey) && title.trim().length > 0;
  const create = useMutation({
    mutationFn: () => api<BoardSummary>("/boards", { body: { title: title.trim(), key: effectiveKey, description } }),
    onSuccess: (b) => {
      void qc.invalidateQueries({ queryKey: ["boards"] });
      toast.success(`${b.title} created`);
      onClose();
      onCreated(b.key);
    },
    onError: (e) => toast.error("Could not create the board", errorMessage(e)),
  });
  return (
    <Modal
      open
      onClose={onClose}
      title="New board"
      subtitle="It starts with Todo, In progress, In review and Done. You can change them later."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} disabled={!valid} onClick={() => create.mutate()}>
            Create board
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) create.mutate();
        }}
      >
        <Field label="Name">
          <input data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} placeholder="T3 Manager" className={inputClass} />
        </Field>
        <Field label="Key" hint={`Cards are numbered with it, like ${effectiveKey || "T3M"}-12. 2–10 capitals and digits, starting with a letter. It can't be changed later.`}>
          <input
            value={effectiveKey}
            onChange={(e) => {
              setKeyTouched(true);
              setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10));
            }}
            placeholder="T3M"
            className={cx(inputClass, "font-mono uppercase")}
          />
        </Field>
        <Field label="Description (optional)" hint="Markdown. Shown on the boards list and under the board's name.">
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} rows={3} className={cx(inputClass, "h-auto py-2")} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

export function BoardView({
  boardKey,
  params,
  setParams,
}: {
  boardKey: string;
  params: URLSearchParams;
  setParams: HashParamsUpdate;
}) {
  const { canWrite, canAdmin, readOnlyReason } = useBoardsClient().capabilities;
  const api = useApi();
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const board = useBoard(boardKey);
  const [settings, setSettings] = useState(false);
  const [archived, setArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  useDocumentTitle(board.data?.title ?? "Board");
  const view = params.get("view") === "table" ? "table" : "board";
  const filter: BoardFilter = { q: params.get("q") ?? "", assignee: params.get("assignee") ?? "", label: params.get("label") ?? "", priority: params.get("priority") ?? "" };
  const openItem = params.get("item");
  const backToList = async () => {
    if (await confirmDiscard(confirm)) setParams(boardParamsPatch(), { push: true });
  };
  // Opening a card adds a history entry, so Back closes it; closing it the other way pops that entry.
  const open = (id: string) => setParams({ item: id }, { push: true, state: { t3mItem: id } });
  const closeItem = () => {
    if ((window.history.state as { t3mItem?: string } | null)?.t3mItem === openItem) window.history.back();
    else setParams({ item: undefined });
  };

  if (board.isLoading)
    return (
      <div className="space-y-4">
        <Skeleton className="h-9 w-72" />
        <div className="flex gap-3">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-96 w-[280px]" />
          ))}
        </div>
      </div>
    );
  if (!board.data)
    return (
      <div className="space-y-4">
        <BackLink onBack={() => void backToList()} />
        <Notice tone="critical" title="Could not load the board">
          {errorMessage(board.error)}
        </Notice>
      </div>
    );
  const b: BoardDetail = board.data;
  const items = b.items.filter((i) => matches(i, filter, me.id));
  const labels = [...new Set(b.items.flatMap((i) => i.labels))].sort();
  const filtered = items.length !== b.items.length;

  const create = async (statusId: string, title: string) => {
    try {
      const item = await api<BoardItem>(`/boards/${b.key}/items`, { body: { title, statusId, top: true } });
      applyItem(qc, b.key, item);
    } catch (e) {
      toast.error("Could not add the card", errorMessage(e));
      throw e;
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <BackLink onBack={() => void backToList()} />
        <h1 className="flex min-w-0 items-center gap-2 text-xl font-semibold tracking-tight">
          <span className="rounded-md bg-accent-wash px-1.5 py-0.5 font-mono text-xs font-medium text-accent">{b.key}</span>
          <span className="truncate">{b.title}</span>
        </h1>
        {board.stream === "offline" && (
          <Tooltip content="Live updates stopped. Reconnecting… others' changes show up when it's back.">
            <span className="inline-flex items-center gap-1 text-xs text-ink-3">
              <WifiOff className="size-3.5" /> Not live
            </span>
          </Tooltip>
        )}
        <span className="flex-1" />
        <Segmented
          label="View"
          value={view}
          onChange={(v) => setParams({ view: v === "table" ? "table" : undefined })}
          options={[
            { value: "board", label: "Board" },
            { value: "table", label: "Table" },
          ]}
        />
        <Button disabled={!canWrite} icon={<Archive className="size-4" />} onClick={() => setArchived(true)}>
          Archived
        </Button>
        {canAdmin && (
          <Button icon={<Settings2 className="size-4" />} onClick={() => setSettings(true)}>
            Settings
          </Button>
        )}
        <Button disabled={!canWrite} variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
          New card
        </Button>
      </div>

      {!canWrite && readOnlyReason && <Notice title="Read-only">{readOnlyReason}</Notice>}
      {b.description.trim() && (
        <div className="-mt-2 max-w-3xl text-[13px] text-ink-3 [&_.md-preview]:text-ink-3">
          <Markdown text={b.description} />
        </div>
      )}
      {board.error && (
        <Notice tone="warning" title="Could not refresh the board">
          {errorMessage(board.error)} What you see may be out of date.
        </Notice>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-3" />
          <input
            aria-label="Filter cards"
            value={filter.q}
            onChange={(e) => setParams({ q: e.target.value || undefined })}
            placeholder="Filter by text, ref, label or repo"
            className={cx(inputClass, "pl-8")}
          />
        </div>
        <Select
          label="Assignee"
          value={filter.assignee}
          onChange={(v) => setParams({ assignee: v || undefined })}
          options={[{ value: "", label: "Anyone" }, { value: "me", label: "Assigned to me" }, { value: "none", label: "Unassigned" }, ...b.users.map((u) => ({ value: u.id, label: u.displayName }))]}
        />
        {labels.length > 0 && (
          <Select label="Label" value={filter.label} onChange={(v) => setParams({ label: v || undefined })} options={[{ value: "", label: "Any label" }, ...labels.map((l) => ({ value: l, label: l }))]} />
        )}
        <Select
          label="Priority"
          value={filter.priority}
          onChange={(v) => setParams({ priority: v || undefined })}
          options={[{ value: "", label: "Any priority" }, ...["urgent", "high", "medium", "low", "none"].map((p) => ({ value: p, label: PRIORITY_LABELS[p] }))]}
        />
        {filtered && (
          <Button variant="ghost" size="sm" onClick={() => setParams({ q: undefined, assignee: undefined, label: undefined, priority: undefined })}>
            Clear filters · {items.length} of {b.items.length}
          </Button>
        )}
      </div>

      {view === "table" ? (
        <BoardTable board={b} items={items} onOpen={open} />
      ) : (
        <Kanban board={b} items={items} onOpen={open} onCreate={create} />
      )}

      {openItem && <ItemPanel key={openItem} board={b} itemId={openItem} onClose={closeItem} />}
      {adding && (
        <NewCard
          board={b}
          onClose={() => setAdding(false)}
          onCreated={(item) => {
            applyItem(qc, b.key, item);
            setAdding(false);
            open(item.id);
          }}
        />
      )}
      {settings && <BoardSettings board={b} onClose={() => setSettings(false)} onDeleted={() => { setSettings(false); setParams(boardParamsPatch()); }} />}
      {archived && <ArchivedCards board={b} onClose={() => setArchived(false)} onOpen={(id) => { setArchived(false); setParams({ item: id }); }} />}
    </div>
  );
}

export function NewCard({ board, onClose, onCreated }: { board: BoardDetail; onClose: () => void; onCreated: (item: BoardItem) => void }) {
  const api = useApi();
  const toast = useToast();
  const statuses = [...board.statuses].sort((a, b) => a.position - b.position);
  const [title, setTitle] = useState("");
  const [statusId, setStatusId] = useState(statuses[0]?.id ?? "");
  // The board's repository; a card can name another or none.
  const [repo, setRepo] = useState(board.defaultRepo ?? "");
  const [body, setBody] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [priority, setPriority] = useState<Priority>("none");
  const [labels, setLabels] = useState("");
  const labelList = [...new Set(labels.split(",").map((l) => l.trim()).filter(Boolean))];
  const labelsInvalid = labelList.length > BOARD_LIMITS.labels || labelList.some((l) => l.length > BOARD_LIMITS.label);
  const create = useMutation({
    mutationFn: () =>
      api<BoardItem>(`/boards/${board.key}/items`, {
        body: { title: title.trim(), statusId, repo: repo.trim() || null, top: true, body, assigneeId: assigneeId || null, priority, labels: labelList },
      }),
    onSuccess: onCreated,
    onError: (e) => toast.error("Could not add the card", errorMessage(e)),
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`New card in ${board.title}`}
      subtitle="It goes to the top of its column. Only the title is required."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} disabled={!title.trim() || labelsInvalid} onClick={() => create.mutate()}>
            Create card
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim() && !labelsInvalid) create.mutate();
        }}
      >
        <Field label="Title">
          <input data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} placeholder="What needs doing?" className={inputClass} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Status">
            <Select label="Status" value={statusId} onChange={setStatusId} options={statuses.map((s) => ({ value: s.id, label: s.name }))} className="w-full" />
          </Field>
          <Field label="Repository" hint="Picks the T3 project when an agent works on it.">
            <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/name" className={inputClass} />
          </Field>
          <Field label="Assignee">
            <Select
              label="Assignee"
              value={assigneeId}
              onChange={setAssigneeId}
              options={[{ value: "", label: "Unassigned" }, ...board.users.map((u) => ({ value: u.id, label: u.displayName }))]}
              className="w-full"
            />
          </Field>
          <Field label="Priority">
            <Select<Priority> label="Priority" value={priority} onChange={setPriority} options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABELS[p] }))} className="w-full" />
          </Field>
        </div>
        <Field
          label="Labels (optional)"
          hint={labelsInvalid ? `Up to ${BOARD_LIMITS.labels} labels of ${BOARD_LIMITS.label} characters at most.` : "Separate labels with commas."}
        >
          <input value={labels} onChange={(e) => setLabels(e.target.value)} placeholder="bug, ui" className={inputClass} />
        </Field>
        <Field label="Description (optional)" hint="Markdown. What should happen, and how you'll know it's done.">
          <textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={BOARD_LIMITS.body} rows={5} className={cx(inputClass, "h-auto py-2")} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function BackLink({ onBack }: { onBack: () => void }) {
  const kit = useBoardsKit();
  return (
    <a
      href={kit.cardHref("")}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        onBack();
      }}
      className="inline-flex items-center gap-1 rounded-md text-[13px] text-ink-3 hover:text-ink"
    >
      <ArrowLeft className="size-4" /> Boards
    </a>
  );
}
