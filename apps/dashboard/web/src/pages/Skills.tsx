import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Download,
  File,
  FileCode,
  FileImage,
  FilePlus,
  FileText,
  Filter,
  FolderClosed,
  FolderOpen,
  FolderUp,
  GitBranch,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  SKILL_FILE,
  SKILL_LIMITS,
  formatBytes,
  isMarkdownPath,
  normalizeSkillPath,
  parseFrontmatter,
  slugifySkillName,
  validateSkillName,
  withFrontmatter,
} from "../../../server/skills";
import type { AgentSyncResult, SkillFileInfo, SkillSummary, SkillsUsage } from "../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "../components/feedback";
import { AgentSyncNotice } from "../components/SyncNotice";
import { Button, Card, EmptyState, Field, IconButton, Menu, Modal, Notice, PageHeader, RelativeTime, Segmented, Skeleton, Spinner, cx, inputClass, type MenuItem } from "../components/ui";
import { SkillsGitCard, type SkillsGitView } from "../components/SkillsGit";
import { ApiError, api, qs } from "../lib/api";
import { useDocumentTitle, useHashParams, useUnsavedChangesGuard } from "../lib/hooks";

// CodeMirror is large: load the editors only when a file is opened.
const MarkdownEditor = lazy(() => import("../components/MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })));
const CodeEditor = lazy(() => import("../components/CodeEditor").then((m) => ({ default: m.CodeEditor })));

type SkillsState = { skills: SkillSummary[]; usage: SkillsUsage; git?: SkillsGitView };
type SkillsReply = SkillsState & { sync: AgentSyncResult; path?: string; imported?: { skills: string[]; files: number; skipped: string[] } };
type FileData = { path: string; size: number; encoding: "utf8" | "base64"; content: string };
type Upload = { path: string; file: File };

const enc = encodeURIComponent;
const skillUrl = (skill: string, rest = "") => `/skills/${enc(skill)}${rest}`;
/** Base64 grows uploads by a third; the server takes about this much per request. */
const MAX_UPLOAD_BYTES = SKILL_LIMITS.maxTotalBytes;

// --- helpers -----------------------------------------------------------------------

async function toBase64(f: Blob): Promise<string> {
  const buf = new Uint8Array(await f.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

function download(url: string) {
  const a = document.createElement("a");
  a.href = `/api${url}`;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Files (and folders, recursively) dropped on the page, with their relative paths. */
async function droppedFiles(dt: DataTransfer): Promise<Upload[]> {
  // Entries must be taken synchronously: the DataTransfer is emptied after the event.
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return [...dt.files].map((file) => ({ path: file.name, file }));
  const out: Upload[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
      out.push({ path: prefix + entry.name, file });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
      }
    }
  };
  for (const e of entries) await walk(e, "");
  return out;
}

type TreeNode = { kind: "dir"; name: string; path: string; children: TreeNode[] } | { kind: "file"; name: string; path: string; info: SkillFileInfo };

function buildTree(files: SkillFileInfo[]): TreeNode[] {
  const root: TreeNode[] = [];
  for (const f of files) {
    const parts = f.path.split("/");
    let level = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts.slice(0, i + 1).join("/");
      let dir = level.find((n): n is Extract<TreeNode, { kind: "dir" }> => n.kind === "dir" && n.path === p);
      if (!dir) {
        dir = { kind: "dir", name: parts[i], path: p, children: [] };
        level.push(dir);
      }
      level = dir.children;
    }
    level.push({ kind: "file", name: parts[parts.length - 1], path: f.path, info: f });
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      const rank = (n: TreeNode) => (n.path === SKILL_FILE ? 0 : n.kind === "dir" ? 1 : 2);
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });
    for (const n of nodes) if (n.kind === "dir") sort(n.children);
  };
  sort(root);
  return root;
}

const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;
function fileIcon(path: string, text: boolean) {
  if (path === SKILL_FILE) return <Sparkles className="size-3.5 text-accent" />;
  if (isMarkdownPath(path)) return <FileText className="size-3.5" />;
  if (IMAGE_RE.test(path)) return <FileImage className="size-3.5" />;
  if (text) return <FileCode className="size-3.5" />;
  return <File className="size-3.5" />;
}

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

// --- page ----------------------------------------------------------------------------

export function SkillsPage() {
  useDocumentTitle("Skills");
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useQuery({ queryKey: ["skills"], queryFn: () => api<SkillsState>("/skills") });
  const [params, setParams] = useHashParams();
  const selSkill = params.get("skill");
  const selFile = selSkill ? (params.get("file") ?? SKILL_FILE) : null;
  const [dirty, setDirty] = useState(false);
  const [lastSync, setLastSync] = useState<AgentSyncResult | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState<{ depth: number; target: string | null }>({ depth: 0, target: null });
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const uploadTarget = useRef<{ skill: string; dir?: string } | undefined>(undefined);

  useUnsavedChangesGuard(dirty, "This file has unsaved changes. Leave without saving?");

  const skills = q.data?.skills;
  const current = skills?.find((s) => s.name === selSkill);

  // A skill that's gone (deleted, renamed elsewhere) drops out of the URL.
  useEffect(() => {
    if (skills && selSkill && !current) setParams({ skill: undefined, file: undefined });
  }, [skills, selSkill, current, setParams]);

  const select = useCallback(
    async (skill: string | null, file?: string | null, opts: { force?: boolean } = {}) => {
      if (skill === selSkill && (file ?? SKILL_FILE) === selFile) return;
      if (dirty && !opts.force && !(await confirm({ title: "Discard your changes?", body: "This file has unsaved changes.", confirmLabel: "Discard changes", danger: true }))) {
        return;
      }
      setDirty(false);
      setParams({ skill: skill ?? undefined, file: skill && file && file !== SKILL_FILE ? file : undefined });
    },
    [confirm, dirty, selFile, selSkill, setParams],
  );

  /**
   * Takes a reply from any change: the new list, and where it went. Cached
   * files may be out of date after it (an upload can replace them, a skill can
   * be deleted and uploaded again), so closed ones are dropped and the open one
   * reloads (its editor keeps unsaved edits). A save already knows what it wrote.
   */
  const apply = useCallback(
    (r: SkillsReply, success?: string, opts: { saved?: boolean } = {}) => {
      qc.setQueryData<SkillsState>(["skills"], (old) => ({ ...old, skills: r.skills, usage: r.usage }));
      qc.removeQueries({ queryKey: ["skill-file"], type: "inactive" });
      if (!opts.saved) void qc.invalidateQueries({ queryKey: ["skill-file"], type: "active" });
      const s = r.sync;
      const noteworthy = !!s.error || s.failed.length > 0 || s.outdated.length > 0;
      setLastSync(noteworthy ? s : null);
      if (success) {
        const where = s.error
          ? undefined
          : s.applied.length
            ? `Applied in ${s.applied.length} environment${s.applied.length === 1 ? "" : "s"}.`
            : s.synced === 0 && !s.failed.length
              ? "New environments get it when they're created."
              : undefined;
        toast.success(success, where);
      }
    },
    [qc, toast],
  );

  /** Runs a change, with a toast on failure. Returns the reply, or null. */
  const run = useCallback(
    async (fn: () => Promise<SkillsReply>, success: string, failure: string): Promise<SkillsReply | null> => {
      setBusy(true);
      try {
        const r = await fn();
        apply(r, success);
        return r;
      } catch (e) {
        toast.error(failure, errorMessage(e));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [apply, toast],
  );

  const upload = useCallback(
    async (files: Upload[], into?: { skill: string; dir?: string }, fallbackName?: string) => {
      if (!files.length) return;
      const total = files.reduce((n, f) => n + f.file.size, 0);
      if (total > MAX_UPLOAD_BYTES) {
        toast.error("That upload is too large", `It's ${formatBytes(total)}; skills are limited to ${formatBytes(SKILL_LIMITS.maxTotalBytes)} in all.`);
        return;
      }
      // A SKILL.md picked on its own comes without its folder's name: use its
      // frontmatter name, or ask.
      const loose = !into && !fallbackName ? files.find((f) => f.path === SKILL_FILE) : undefined;
      if (loose && !files.some((f) => /\.zip$/i.test(f.path)) && !slugifySkillName(parseFrontmatter(await loose.file.text()).name ?? "")) {
        setModal({ kind: "name-upload", files });
        return;
      }
      setBusy(true);
      try {
        const payload = {
          files: await Promise.all(files.map(async (f) => ({ path: f.path, data: await toBase64(f.file) }))),
          into,
          fallbackName,
        };
        let r: SkillsReply;
        try {
          r = await api<SkillsReply>("/skills/import", { body: payload });
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 409)) throw e;
          const ok = await confirm({
            title: into ? "Replace existing files?" : "Replace existing skills?",
            body: `${e.message}. Uploading replaces ${into ? "those files" : "them, with every file in them"}.`,
            confirmLabel: "Replace",
            danger: true,
          });
          if (!ok) return;
          r = await api<SkillsReply>("/skills/import", { body: { ...payload, replace: true } });
        }
        const imp = r.imported!;
        apply(r, into ? `Added ${imp.files} file${imp.files === 1 ? "" : "s"} to ${into.skill}` : `Uploaded ${imp.skills.join(", ")}`);
        if (imp.skipped.length) toast.warning(`Left out ${imp.skipped.length} file${imp.skipped.length === 1 ? "" : "s"}`, imp.skipped.slice(0, 5).join(", ") + (imp.skipped.length > 5 ? "…" : ""));
        if (!into && imp.skills.length) await select(imp.skills[0], SKILL_FILE);
        else if (into && files.length === 1) {
          const placed = normalizeSkillPath(into.dir ? `${into.dir}/${files[0].path}` : files[0].path);
          if ("path" in placed) await select(into.skill, placed.path);
        }
      } catch (e) {
        toast.error("Upload failed", errorMessage(e));
      } finally {
        setBusy(false);
      }
    },
    [apply, confirm, select, toast],
  );

  const pick = (kind: "files" | "folder", into?: { skill: string; dir?: string }) => {
    uploadTarget.current = into;
    (kind === "files" ? filesInput : folderInput).current?.click();
  };
  const onPicked = (input: HTMLInputElement) => {
    const files = [...(input.files ?? [])].map((file) => ({ path: file.webkitRelativePath || file.name, file }));
    input.value = "";
    void upload(files, uploadTarget.current);
  };

  // Drag and drop: onto a skill or folder adds files to it, anywhere else uploads skills.
  const dropTargetOf = (el: EventTarget | null) => (el instanceof HTMLElement ? el.closest<HTMLElement>("[data-drop-skill]") : null);
  const onDragEnter = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    setDrag((d) => ({ ...d, depth: d.depth + 1 }));
  };
  const onDragLeave = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    setDrag((d) => ({ depth: Math.max(0, d.depth - 1), target: d.depth <= 1 ? null : d.target }));
  };
  const onDragOver = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    const t = dropTargetOf(e.target);
    const key = t ? `${t.dataset.dropSkill}/${t.dataset.dropDir ?? ""}` : null;
    setDrag((d) => (d.target === key ? d : { ...d, target: key }));
  };
  const onDrop = async (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    const t = dropTargetOf(e.target);
    const into = t ? { skill: t.dataset.dropSkill!, dir: t.dataset.dropDir || undefined } : undefined;
    setDrag({ depth: 0, target: null });
    void upload(await droppedFiles(e.dataTransfer), into);
  };

  // --- actions offered by the tree and the editor --------------------------------
  const actions: Actions = {
    newSkill: () => setModal({ kind: "new-skill" }),
    newFile: (skill, dir) => setModal({ kind: "new-file", skill, dir }),
    upload: (kind, into) => pick(kind, into),
    renameSkill: (skill) => setModal({ kind: "rename-skill", skill }),
    move: (skill, path, isDir) => setModal({ kind: "move", skill, path, isDir }),
    deleteSkill: async (skill) => {
      const s = skills?.find((x) => x.name === skill);
      const ok = await confirm({
        title: `Delete ${skill}?`,
        body: `This deletes the skill and its ${s?.files.length ?? 0} file${s?.files.length === 1 ? "" : "s"}, here and in every environment. Download it first if you might want it back.`,
        confirmLabel: "Delete skill",
        danger: true,
      });
      if (!ok) return;
      // The open editor closes (and clears the unsaved flag) once the skill is gone.
      await run(() => api(skillUrl(skill), { method: "DELETE" }), `Deleted ${skill}`, "Could not delete the skill");
    },
    deletePath: async (skill, path, isDir) => {
      const ok = await confirm({
        title: `Delete ${path}?`,
        body: isDir ? "This deletes the folder and everything in it." : "This deletes the file from the skill, here and in every environment.",
        confirmLabel: isDir ? "Delete folder" : "Delete file",
        danger: true,
      });
      if (!ok) return;
      const r = await run(() => api(skillUrl(skill, `/file${qs({ path })}`), { method: "DELETE" }), `Deleted ${path}`, "Could not delete it");
      if (r && selSkill === skill && selFile && (selFile === path || selFile.startsWith(`${path}/`))) await select(skill, SKILL_FILE, { force: true });
    },
    downloadSkill: (skill) => download(skillUrl(skill, "/zip")),
    downloadFile: (skill, path) => download(skillUrl(skill, `/raw${qs({ path })}`)),
  };

  const header = (
    <PageHeader
      title="Skills"
      description={
        <>
          Global skills for Claude Code, Codex and Gemini CLI in every environment, installed in <code className="font-mono text-xs">~/.claude/skills</code>,{" "}
          <code className="font-mono text-xs">~/.codex/skills</code> and <code className="font-mono text-xs">~/.gemini/skills</code>. Skills people add there
          themselves are kept.
        </>
      }
      actions={
        q.data && (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<RefreshCw className="size-4" />}
              disabled={busy}
              onClick={() => run(() => api("/skills/sync", { method: "POST" }), "Skills applied", "Could not apply the skills")}
            >
              Apply to environments
            </Button>
            <Menu
              label="Upload skills"
              icon={
                <span className="inline-flex items-center gap-1.5">
                  <Upload className="size-4" />
                  <span className="text-[13px]">Upload</span>
                </span>
              }
              items={[
                { label: "Zip or files…", icon: <Upload className="size-4" />, hint: "A zip of a skill folder, or a SKILL.md", onClick: () => pick("files") },
                { label: "Folder…", icon: <FolderUp className="size-4" />, hint: "A skill folder, or a folder of skills", onClick: () => pick("folder") },
              ]}
            />
            <Button size="sm" variant="primary" icon={<Plus className="size-4" />} onClick={actions.newSkill}>
              New skill
            </Button>
          </>
        )
      }
    />
  );

  const inputs = (
    <>
      <input ref={filesInput} type="file" multiple hidden onChange={(e) => onPicked(e.currentTarget)} />
      <input ref={folderInput} type="file" hidden onChange={(e) => onPicked(e.currentTarget)} {...{ webkitdirectory: "", directory: "" }} />
    </>
  );

  if (!q.data) {
    return (
      <div className="space-y-6">
        {header}
        {q.error ? (
          <Notice tone="critical" title="Could not load skills" action={<Button size="sm" onClick={() => q.refetch()}>Retry</Button>}>
            {errorMessage(q.error)}
          </Notice>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
            <Skeleton className="h-96 rounded-[14px]" />
            <Skeleton className="h-96 rounded-[14px]" />
          </div>
        )}
      </div>
    );
  }

  const { usage } = q.data;
  return (
    <div className="space-y-5 relative" onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={onDragOver} onDrop={onDrop}>
      {header}
      {inputs}
      {q.data.git && <SkillsGitCard git={q.data.git} onState={(r) => qc.setQueryData<SkillsState>(["skills"], r as SkillsState)} />}
      {lastSync && (
        <div className="relative">
          <AgentSyncNotice sync={lastSync} what="the skills" />
          <button className="absolute right-2 top-2 rounded-md p-1 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label="Dismiss" onClick={() => setLastSync(null)}>
            <X className="size-4" />
          </button>
        </div>
      )}
      {skills!.length === 0 ? (
        <EmptyState
          icon={<Sparkles className="size-6" />}
          title="No global skills yet"
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="primary" icon={<Plus className="size-4" />} onClick={actions.newSkill}>
                New skill
              </Button>
              <Button icon={<Upload className="size-4" />} onClick={() => pick("files")}>
                Upload a zip
              </Button>
              <Button icon={<FolderUp className="size-4" />} onClick={() => pick("folder")}>
                Upload a folder
              </Button>
            </div>
          }
        >
          A skill is a folder with a <code className="font-mono text-xs">SKILL.md</code>: instructions an agent loads when its description matches the task, plus any
          reference files or scripts it needs. You can also drop skill folders or zips anywhere on this page.
        </EmptyState>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)] items-start">
          <SkillTree
            skills={skills!}
            usage={usage}
            selSkill={selSkill}
            selFile={selFile}
            dirty={dirty}
            dropTarget={drag.depth > 0 ? drag.target : null}
            onSelect={(s, f) => void select(s, f)}
            actions={actions}
            className={cx(selSkill && "hidden lg:flex")}
          />
          <div className={cx("min-w-0", !selSkill && "hidden lg:block")}>
            {current && selFile ? (
              <FileEditor
                key={`${current.name}/${selFile}`}
                skill={current}
                path={selFile}
                names={skills!.map((s) => s.name)}
                onDirtyChange={setDirty}
                onSaved={(r, target) => {
                  apply(r, "Saved", { saved: true });
                  if (target !== current.name) void select(target, selFile, { force: true });
                }}
                onBack={() => void select(null)}
                actions={actions}
              />
            ) : (
              <Overview skills={skills!} onSelect={(s) => void select(s, SKILL_FILE)} />
            )}
          </div>
        </div>
      )}
      {drag.depth > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4 lg:left-(--sidebar-w)">
          <div className="card flex items-center gap-2 px-4 py-2.5 text-sm shadow-xl">
            <Upload className="size-4 text-accent" />
            {drag.target ? (
              <span>
                Drop to add files to <span className="font-medium">{drag.target.replace(/\/$/, "")}</span>
              </span>
            ) : (
              <span>Drop skill folders or zips to upload them</span>
            )}
          </div>
        </div>
      )}
      {busy && (
        <div className="fixed bottom-6 right-6 z-40 card flex items-center gap-2 px-3 py-2 text-[13px] shadow-lg">
          <Spinner className="size-4" label="Working" />
          Saving and applying…
        </div>
      )}
      <SkillModals
        modal={modal}
        onClose={() => setModal(null)}
        skills={skills!}
        run={run}
        onSelect={(s, f) => void select(s, f, { force: true })}
        onUpload={(files, name) => upload(files, undefined, name)}
        selSkill={selSkill}
        selFile={selFile}
        dirty={dirty}
        confirm={confirm}
      />
    </div>
  );
}

interface Actions {
  newSkill: () => void;
  newFile: (skill: string, dir?: string) => void;
  upload: (kind: "files" | "folder", into: { skill: string; dir?: string }) => void;
  renameSkill: (skill: string) => void;
  move: (skill: string, path: string, isDir: boolean) => void;
  deleteSkill: (skill: string) => void;
  deletePath: (skill: string, path: string, isDir: boolean) => void;
  downloadSkill: (skill: string) => void;
  downloadFile: (skill: string, path: string) => void;
}

// --- tree ------------------------------------------------------------------------------

function SkillTree({
  skills,
  usage,
  selSkill,
  selFile,
  dirty,
  dropTarget,
  onSelect,
  actions,
  className,
}: {
  skills: SkillSummary[];
  usage: SkillsUsage;
  selSkill: string | null;
  selFile: string | null;
  dirty: boolean;
  dropTarget: string | null;
  onSelect: (skill: string, file: string) => void;
  actions: Actions;
  className?: string;
}) {
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set(selSkill ? [selSkill, ...(selFile ? ancestors(selSkill, selFile) : [])] : []));
  // Keep the open file visible when it changes (links, uploads, renames).
  useEffect(() => {
    if (!selSkill) return;
    setOpen((o) => {
      const need = [selSkill, ...(selFile ? ancestors(selSkill, selFile) : [])].filter((k) => !o.has(k));
      return need.length ? new Set([...o, ...need]) : o;
    });
  }, [selSkill, selFile]);
  const toggle = (key: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const f = filter.trim().toLowerCase();
  const shown = useMemo(
    () =>
      skills
        .map((s) => {
          if (!f) return { skill: s, files: s.files };
          const nameHit = s.name.includes(f) || (s.description ?? "").toLowerCase().includes(f);
          const files = nameHit ? s.files : s.files.filter((x) => x.path.toLowerCase().includes(f));
          return nameHit || files.length ? { skill: s, files } : null;
        })
        .filter((x): x is { skill: SkillSummary; files: SkillFileInfo[] } => !!x),
    [skills, f],
  );
  const pct = Math.min(100, (usage.bytes / usage.limits.maxTotalBytes) * 100);

  return (
    <Card className={cx("flex flex-col overflow-hidden lg:sticky lg:top-6 lg:max-h-[calc(100dvh-3rem)]", className)}>
      <div className="border-b border-line p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter skills and files"
            aria-label="Filter skills and files"
            className={cx(inputClass, "h-8 pl-8 text-[13px]")}
          />
        </div>
      </div>
      <nav aria-label="Skills" className="min-h-0 flex-1 overflow-auto p-1.5">
        {shown.length === 0 && <p className="px-2 py-6 text-center text-[13px] text-ink-3">Nothing matches “{filter}”.</p>}
        <ul>
          {shown.map(({ skill: s, files }) => {
            const expanded = !!f || open.has(s.name);
            const skillSelected = selSkill === s.name;
            return (
              <li key={s.name}>
                <TreeRow
                  depth={0}
                  dropSkill={s.name}
                  dropActive={dropTarget === `${s.name}/`}
                  expanded={expanded}
                  onToggle={() => toggle(s.name)}
                  onClick={() => {
                    if (!open.has(s.name)) toggle(s.name);
                    onSelect(s.name, SKILL_FILE);
                  }}
                  selected={skillSelected && !selFile}
                  highlighted={skillSelected}
                  icon={expanded ? <FolderOpen className="size-4 text-accent" /> : <FolderClosed className="size-4 text-accent" />}
                  label={<span className="font-medium">{s.name}</span>}
                  title={s.description}
                  badge={
                    <span className="inline-flex items-center gap-1">
                      {s.source === "git" && (
                        <span title="Synced from Git: changes made here are overwritten by the next sync" aria-label="From Git">
                          <GitBranch className="size-3.5 text-ink-3" />
                        </span>
                      )}
                      {s.scope && (
                        <span title={`Only for environments tagged ${s.scope.join(" or ")}`} aria-label={`Scoped: ${s.scope.join(", ")}`}>
                          <Filter className="size-3.5 text-ink-3" />
                        </span>
                      )}
                      {s.issues.length > 0 && (
                        <span title={s.issues.join("\n")} aria-label={`${s.issues.length} problem${s.issues.length === 1 ? "" : "s"}`}>
                          <AlertTriangle className="size-3.5" style={{ color: "var(--warning)" }} />
                        </span>
                      )}
                    </span>
                  }
                  menu={[
                    { label: "New file…", icon: <FilePlus className="size-4" />, onClick: () => actions.newFile(s.name) },
                    { label: "Upload files…", icon: <Upload className="size-4" />, onClick: () => actions.upload("files", { skill: s.name }) },
                    { label: "Upload a folder…", icon: <FolderUp className="size-4" />, onClick: () => actions.upload("folder", { skill: s.name }) },
                    { label: "Rename…", icon: <Pencil className="size-4" />, onClick: () => actions.renameSkill(s.name) },
                    { label: "Download as zip", icon: <Download className="size-4" />, onClick: () => actions.downloadSkill(s.name) },
                    { label: "Delete skill…", icon: <Trash2 className="size-4" />, danger: true, onClick: () => actions.deleteSkill(s.name) },
                  ]}
                />
                {expanded && (
                  <TreeLevel
                    skill={s.name}
                    nodes={buildTree(files)}
                    depth={1}
                    open={open}
                    forceOpen={!!f}
                    toggle={toggle}
                    selFile={skillSelected ? selFile : null}
                    dirty={dirty}
                    dropTarget={dropTarget}
                    onSelect={onSelect}
                    actions={actions}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="border-t border-line px-3 py-2.5 text-[11px] text-ink-3">
        <div className="flex justify-between gap-2">
          <span>
            {usage.skills} skill{usage.skills === 1 ? "" : "s"}
          </span>
          <span className="tabular">
            {formatBytes(usage.bytes)} of {formatBytes(usage.limits.maxTotalBytes)}
          </span>
        </div>
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface-3" role="meter" aria-label="Storage used" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full rounded-full" style={{ width: `${Math.max(pct, 1)}%`, background: pct > 90 ? "var(--critical)" : "var(--accent)" }} />
        </div>
        <p className="mt-2 hidden lg:block">Tip: drop files on a skill or folder to add them.</p>
      </div>
    </Card>
  );
}

function ancestors(skill: string, file: string): string[] {
  const parts = file.split("/");
  return parts.slice(0, -1).map((_, i) => `${skill}/${parts.slice(0, i + 1).join("/")}`);
}

function TreeLevel({
  skill,
  nodes,
  depth,
  open,
  forceOpen,
  toggle,
  selFile,
  dirty,
  dropTarget,
  onSelect,
  actions,
}: {
  skill: string;
  nodes: TreeNode[];
  depth: number;
  open: Set<string>;
  forceOpen: boolean;
  toggle: (key: string) => void;
  selFile: string | null;
  dirty: boolean;
  dropTarget: string | null;
  onSelect: (skill: string, file: string) => void;
  actions: Actions;
}) {
  return (
    <ul>
      {nodes.map((n) => {
        if (n.kind === "dir") {
          const key = `${skill}/${n.path}`;
          const expanded = forceOpen || open.has(key);
          return (
            <li key={n.path}>
              <TreeRow
                depth={depth}
                dropSkill={skill}
                dropDir={n.path}
                dropActive={dropTarget === `${skill}/${n.path}`}
                expanded={expanded}
                onToggle={() => toggle(key)}
                onClick={() => toggle(key)}
                icon={expanded ? <FolderOpen className="size-3.5" /> : <FolderClosed className="size-3.5" />}
                label={n.name}
                menu={[
                  { label: "New file here…", icon: <FilePlus className="size-4" />, onClick: () => actions.newFile(skill, n.path) },
                  { label: "Upload files here…", icon: <Upload className="size-4" />, onClick: () => actions.upload("files", { skill, dir: n.path }) },
                  { label: "Rename or move…", icon: <Pencil className="size-4" />, onClick: () => actions.move(skill, n.path, true) },
                  { label: "Delete folder…", icon: <Trash2 className="size-4" />, danger: true, onClick: () => actions.deletePath(skill, n.path, true) },
                ]}
              />
              {expanded && (
                <TreeLevel
                  skill={skill}
                  nodes={n.children}
                  depth={depth + 1}
                  open={open}
                  forceOpen={forceOpen}
                  toggle={toggle}
                  selFile={selFile}
                  dirty={dirty}
                  dropTarget={dropTarget}
                  onSelect={onSelect}
                  actions={actions}
                />
              )}
            </li>
          );
        }
        const selected = selFile === n.path;
        const isSkillMd = n.path === SKILL_FILE;
        return (
          <li key={n.path}>
            <TreeRow
              depth={depth}
              onClick={() => onSelect(skill, n.path)}
              selected={selected}
              icon={fileIcon(n.path, n.info.text)}
              label={<span className={cx(isSkillMd && "font-medium")}>{n.name}</span>}
              title={`${n.path} · ${formatBytes(n.info.size)}`}
              badge={selected && dirty && <span className="size-1.5 rounded-full bg-accent" title="Unsaved changes" aria-label="Unsaved changes" />}
              menu={[
                !isSkillMd && { label: "Rename or move…", icon: <Pencil className="size-4" />, onClick: () => actions.move(skill, n.path, false) },
                { label: "Download", icon: <Download className="size-4" />, onClick: () => actions.downloadFile(skill, n.path) },
                !isSkillMd && { label: "Delete file…", icon: <Trash2 className="size-4" />, danger: true, onClick: () => actions.deletePath(skill, n.path, false) },
              ]}
            />
          </li>
        );
      })}
    </ul>
  );
}

function TreeRow({
  depth,
  icon,
  label,
  title,
  badge,
  selected,
  highlighted,
  expanded,
  onToggle,
  onClick,
  menu,
  dropSkill,
  dropDir,
  dropActive,
}: {
  depth: number;
  icon: ReactNode;
  label: ReactNode;
  title?: string;
  badge?: ReactNode;
  selected?: boolean;
  highlighted?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  onClick: () => void;
  menu: (MenuItem | false | null | undefined)[];
  dropSkill?: string;
  dropDir?: string;
  dropActive?: boolean;
}) {
  return (
    <div
      data-drop-skill={dropSkill}
      data-drop-dir={dropDir}
      className={cx(
        "group flex items-center rounded-lg pr-0.5 transition",
        selected ? "bg-accent-wash text-ink" : highlighted ? "text-ink" : "text-ink-2 hover:bg-surface-2 hover:text-ink",
        dropActive && "ring-2 ring-accent ring-inset bg-accent-wash",
      )}
      style={{ paddingLeft: depth * 14 }}
    >
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          aria-label={expanded ? "Collapse" : "Expand"}
          aria-expanded={expanded}
          className="grid size-6 shrink-0 place-items-center rounded text-ink-3 hover:text-ink"
        >
          <ChevronRight className={cx("size-3.5 transition-transform", expanded && "rotate-90")} />
        </button>
      ) : (
        <span className="size-6 shrink-0" />
      )}
      <button
        type="button"
        onClick={onClick}
        title={title}
        aria-current={selected ? "page" : undefined}
        className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-1 text-left text-[13px] outline-none focus-visible:underline"
      >
        <span className="shrink-0 text-ink-3">{icon}</span>
        <span className="truncate">{label}</span>
        {badge && <span className="ml-auto flex shrink-0 items-center pl-1">{badge}</span>}
      </button>
      <div className={cx("shrink-0 [&_button]:!h-6 [&_button]:!px-1", selected ? "opacity-100" : "opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100")}>
        <Menu label="Actions" icon={<MoreHorizontal className="size-4" />} items={menu} />
      </div>
    </div>
  );
}

// --- right pane --------------------------------------------------------------------------

function Overview({ skills, onSelect }: { skills: SkillSummary[]; onSelect: (s: string) => void }) {
  const withIssues = skills.filter((s) => s.issues.length);
  return (
    <Card className="p-5">
      <h2 className="text-[15px] font-semibold">Pick a skill to edit</h2>
      <p className="mt-1 text-[13px] text-ink-3">
        Agents see each skill's name and description, and load the rest of <code className="font-mono text-xs">SKILL.md</code> only when a task matches. Other
        files are read when <code className="font-mono text-xs">SKILL.md</code> points to them.
      </p>
      {withIssues.length > 0 && (
        <div className="mt-4">
          <Notice tone="warning" title={`${withIssues.length} skill${withIssues.length === 1 ? " needs" : "s need"} attention`}>
            <ul className="mt-1 space-y-0.5 text-xs">
              {withIssues.map((s) => (
                <li key={s.name}>
                  <button className="font-medium underline-offset-2 hover:underline" onClick={() => onSelect(s.name)}>
                    {s.name}
                  </button>
                  : {s.issues[0]}
                </li>
              ))}
            </ul>
          </Notice>
        </div>
      )}
      <ul className="mt-4 grid gap-2 sm:grid-cols-2">
        {skills.map((s) => (
          <li key={s.name}>
            <button onClick={() => onSelect(s.name)} className="block h-full w-full rounded-xl border border-line p-3 text-left transition hover:border-line-strong hover:bg-surface-2">
              <div className="flex items-center gap-2">
                <Sparkles className="size-4 shrink-0 text-accent" />
                <span className="truncate text-[13px] font-medium">{s.name}</span>
                {s.issues.length > 0 && <AlertTriangle className="size-3.5 shrink-0" style={{ color: "var(--warning)" }} />}
              </div>
              <p className="mt-1 line-clamp-2 text-xs text-ink-3">{s.description || "No description"}</p>
              <p className="mt-2 text-[11px] text-ink-3">
                {s.files.length} file{s.files.length === 1 ? "" : "s"} · {formatBytes(s.size)} · <RelativeTime value={s.updatedAt} prefix="edited" />
              </p>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function EditorFallback({ height }: { height: string }) {
  return (
    <div className="grid place-items-center rounded-xl border border-line" style={{ height }}>
      <Spinner />
    </div>
  );
}

function FileEditor({
  skill,
  path,
  names,
  onDirtyChange,
  onSaved,
  onBack,
  actions,
}: {
  skill: SkillSummary;
  path: string;
  names: string[];
  onDirtyChange: (d: boolean) => void;
  onSaved: (r: SkillsReply, target: string) => void;
  onBack: () => void;
  actions: Actions;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const info = skill.files.find((f) => f.path === path);
  const isSkillMd = path === SKILL_FILE;
  const q = useQuery({
    queryKey: ["skill-file", skill.name, path],
    queryFn: () => api<FileData>(skillUrl(skill.name, `/file${qs({ path })}`)),
    enabled: !!info,
    // Reloads whenever the file is opened (another tab may have changed it);
    // the draft only follows the server while it has no edits.
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState(skill.name);
  const [mode, setMode] = useState<"form" | "raw">("form");
  // New content from the server replaces the draft only when it has no edits
  // (typing during a save, or before a reload finishes, is kept).
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    if (q.data?.encoding !== "utf8") return;
    const prev = loaded.current;
    const next = q.data.content;
    loaded.current = next;
    setDraft((d) => (d === null || d === prev ? next : d));
  }, [q.data]);

  const original = q.data?.encoding === "utf8" ? q.data.content : null;
  const dirty = draft !== null && original !== null && (draft !== original || (isSkillMd && nameDraft !== skill.name));
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const fm = useMemo(() => (isSkillMd && draft !== null ? parseFrontmatter(draft) : null), [isSkillMd, draft]);
  const nameError = isSkillMd && nameDraft !== skill.name ? (validateSkillName(nameDraft) ?? (names.includes(nameDraft) ? `There's already a skill called "${nameDraft}"` : null)) : null;
  const descLength = fm?.description?.length ?? 0;
  const tooLong = descLength > SKILL_LIMITS.maxDescriptionLength;
  const tooBig = draft !== null && new Blob([draft]).size > SKILL_LIMITS.maxFileBytes;

  // The file is written first, then the skill renamed: if the rename fails,
  // the content is safe and the editor still shows the new name to try again.
  const save = useMutation({
    mutationFn: async () => {
      const content = draft!;
      const rename = isSkillMd && nameDraft !== skill.name ? nameDraft : null;
      const saved = (name: string) => qc.setQueryData<FileData>(["skill-file", name, path], { path, size: new Blob([content]).size, encoding: "utf8", content });
      const r = await api<SkillsReply>(skillUrl(skill.name, "/file"), { method: "PUT", body: { path, content, encoding: "utf8" } });
      saved(skill.name);
      if (!rename) return { r, target: skill.name };
      try {
        const r2 = await api<SkillsReply>(skillUrl(skill.name, "/rename"), { body: { to: rename } });
        saved(rename);
        return { r: r2, target: rename };
      } catch (e) {
        return { r, target: skill.name, renameError: e };
      }
    },
    onSuccess: ({ r, target, renameError }) => {
      onSaved(r, target);
      if (renameError) toast.error(`Saved, but could not rename the skill to ${nameDraft}`, errorMessage(renameError));
    },
    onError: (e) => toast.error("Could not save", errorMessage(e)),
  });
  const canSave = dirty && !nameError && !tooLong && !tooBig && !save.isPending;

  // Ctrl/⌘+S saves.
  const saveRef = useRef<() => void>(() => undefined);
  saveRef.current = () => canSave && save.mutate();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const setName = (v: string) => {
    const name = v.toLowerCase().replace(/\s+/g, "-");
    setNameDraft(name);
    setDraft((d) => (d === null ? d : withFrontmatter(d, { name, description: parseFrontmatter(d).description ?? "" })));
  };
  const setDescription = (v: string) => {
    const description = v.replace(/[\r\n]+/g, " ");
    setDraft((d) => (d === null ? d : withFrontmatter(d, { name: parseFrontmatter(d).name ?? nameDraft, description })));
  };
  // The blank line after the frontmatter stays in the file but not in the editor.
  const setBody = (v: string) =>
    setDraft((d) => {
      if (d === null) return d;
      const f = parseFrontmatter(d);
      if (f.head === null) return v;
      const lead = /^\r?\n/.exec(f.body)?.[0] ?? "\n";
      return d.slice(0, d.length - f.body.length) + lead + v;
    });
  const revert = () => {
    setDraft(original);
    setNameDraft(skill.name);
  };

  const segments = path.split("/");
  const toolbar = (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
      <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
        <span className="lg:hidden">
          <IconButton label="Back to skills" icon={<ArrowLeft className="size-4" />} onClick={onBack} tooltipSide="bottom" />
        </span>
        <Sparkles className="size-4 shrink-0 text-accent" />
        <span className="truncate font-medium">{skill.name}</span>
        {segments.map((seg, i) => (
          <span key={i} className="flex min-w-0 items-center gap-1.5">
            <ChevronRight className="size-3.5 shrink-0 text-ink-3" />
            <span className={cx("truncate", i === segments.length - 1 ? "text-ink" : "text-ink-3")}>{seg}</span>
          </span>
        ))}
        {dirty && <span className="ml-1 shrink-0 rounded-full bg-accent-wash px-2 py-0.5 text-[11px] font-medium text-accent">Unsaved</span>}
      </div>
      <div className="flex items-center gap-1.5">
        <Menu
          label="File actions"
          icon={<MoreHorizontal className="size-4" />}
          items={[
            !isSkillMd && { label: "Rename or move…", icon: <Pencil className="size-4" />, onClick: () => actions.move(skill.name, path, false) },
            isSkillMd && { label: "Rename skill…", icon: <Pencil className="size-4" />, onClick: () => actions.renameSkill(skill.name) },
            { label: "Download", icon: <Download className="size-4" />, onClick: () => actions.downloadFile(skill.name, path) },
            { label: "New file in this skill…", icon: <FilePlus className="size-4" />, onClick: () => actions.newFile(skill.name, dirOf(path) || undefined) },
            !isSkillMd && { label: "Delete file…", icon: <Trash2 className="size-4" />, danger: true, onClick: () => actions.deletePath(skill.name, path, false) },
            isSkillMd && { label: "Delete skill…", icon: <Trash2 className="size-4" />, danger: true, onClick: () => actions.deleteSkill(skill.name) },
          ]}
        />
        {q.data?.encoding === "utf8" && (
          <>
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-4" />} disabled={!dirty || save.isPending} onClick={revert}>
              <span className="hidden sm:inline">Revert</span>
            </Button>
            <Button size="sm" variant="primary" icon={<Save className="size-4" />} disabled={!canSave} loading={save.isPending} onClick={() => save.mutate()} title="Save (Ctrl/⌘ S)">
              Save
            </Button>
          </>
        )}
      </div>
    </div>
  );

  let content: ReactNode;
  if (!info) {
    content = (
      <div className="p-8 text-center text-sm text-ink-3">
        This file doesn't exist anymore.{" "}
        <button className="text-accent hover:underline" onClick={onBack}>
          Back to skills
        </button>
      </div>
    );
  } else if (q.error) {
    content = (
      <div className="p-4">
        <Notice tone="critical" title="Could not open the file" action={<Button size="sm" onClick={() => q.refetch()}>Retry</Button>}>
          {errorMessage(q.error)}
        </Notice>
      </div>
    );
  } else if (!q.data || (q.data.encoding === "utf8" && draft === null)) {
    content = (
      <div className="p-4">
        <EditorFallback height="420px" />
      </div>
    );
  } else if (q.data.encoding === "base64") {
    content = <BinaryView skill={skill.name} path={path} data={q.data} actions={actions} />;
  } else if (isSkillMd && fm) {
    const issues = skill.issues;
    const h = "max(340px, calc(100dvh - 33rem))";
    content = (
      <div className="space-y-4 p-4">
        {issues.length > 0 && !dirty && (
          <Notice tone="warning" title="Agents may not pick this skill up">
            <ul className="list-disc pl-4 text-xs">
              {issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
            {mode === "form" && <span className="mt-1 block text-xs">Fill in the fields below and save to fix it.</span>}
          </Notice>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 flex-1 basis-60 text-[13px] text-ink-3">{mode === "form" ? "Name and description go in the frontmatter; agents see them before loading the skill." : "The whole file, frontmatter included."}</span>
          <span className="shrink-0">
          <Segmented
            label="Editing mode"
            value={mode}
            onChange={setMode}
            options={[
              { value: "form", label: "Fields" },
              { value: "raw", label: "Raw" },
            ]}
          />
          </span>
        </div>
        {mode === "form" ? (
          <>
            <div className="grid gap-4 md:grid-cols-[minmax(0,240px)_minmax(0,1fr)]">
              <Field label="Name" hint={nameError ? <span className="text-critical-ink">{nameError}</span> : "The folder name too. Lowercase, numbers and hyphens."}>
                <input
                  className={cx(inputClass, "font-mono text-[13px]", nameError && "border-critical")}
                  value={nameDraft}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={SKILL_LIMITS.maxNameLength}
                  spellCheck={false}
                  aria-invalid={!!nameError}
                />
              </Field>
              <Field
                label="Description"
                hint={
                  <span className="flex justify-between gap-3">
                    <span>What it does and when to use it. Agents decide from this alone whether to load the skill.</span>
                    <span className={cx("tabular shrink-0", tooLong && "font-medium text-critical-ink")}>
                      {descLength} / {SKILL_LIMITS.maxDescriptionLength}
                    </span>
                  </span>
                }
              >
                <textarea
                  className={cx(inputClass, "h-auto min-h-[60px] py-2 leading-snug", tooLong && "border-critical")}
                  rows={2}
                  value={fm.description ?? ""}
                  onChange={(e) => setDescription(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
                  placeholder="Reviews pull requests against our conventions. Use when asked to review a PR or a diff."
                />
              </Field>
            </div>
            <Suspense fallback={<EditorFallback height={h} />}>
              <MarkdownEditor label="SKILL.md instructions" value={fm.head === null ? draft! : fm.body.replace(/^\r?\n/, "")} onChange={setBody} height={h} placeholder={"# Skill\n\nStep-by-step instructions the agent follows…"} />
            </Suspense>
          </>
        ) : (
          <Suspense fallback={<EditorFallback height={h} />}>
            <MarkdownEditor label="SKILL.md" value={draft!} onChange={setDraft} height="max(420px, calc(100dvh - 24rem))" />
          </Suspense>
        )}
      </div>
    );
  } else if (isMarkdownPath(path)) {
    const h = "max(380px, calc(100dvh - 21rem))";
    content = (
      <div className="p-4">
        <Suspense fallback={<EditorFallback height={h} />}>
          <MarkdownEditor label={path} value={draft!} onChange={setDraft} height={h} />
        </Suspense>
      </div>
    );
  } else {
    const h = "max(380px, calc(100dvh - 19rem))";
    content = (
      <div className="p-4">
        <Suspense fallback={<EditorFallback height={h} />}>
          <CodeEditor label={path} filename={path.split("/").pop()!} value={draft!} onChange={setDraft} height={h} />
        </Suspense>
      </div>
    );
  }

  return (
    <Card className="overflow-hidden">
      {toolbar}
      {content}
      {info && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2 text-[11px] text-ink-3">
          <span>
            {formatBytes(info.size)} · <RelativeTime value={info.updatedAt} prefix="saved" />
          </span>
          {tooBig ? (
            <span className="font-medium text-critical-ink">Over the {formatBytes(SKILL_LIMITS.maxFileBytes)} file limit</span>
          ) : (
            q.data?.encoding === "utf8" && <span className="hidden sm:inline">Saving applies it to every environment.</span>
          )}
        </div>
      )}
    </Card>
  );
}

function BinaryView({ skill, path, data, actions }: { skill: string; path: string; data: FileData; actions: Actions }) {
  const image = IMAGE_RE.test(path) && !/\.svg$/i.test(path);
  const mime = /\.png$/i.test(path) ? "image/png" : /\.gif$/i.test(path) ? "image/gif" : /\.webp$/i.test(path) ? "image/webp" : "image/jpeg";
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-10 text-center">
      {image ? (
        <img src={`data:${mime};base64,${data.content}`} alt={path} className="max-h-80 max-w-full rounded-lg border border-line bg-surface-2 object-contain" />
      ) : (
        <div className="rounded-2xl bg-surface-2 p-4 text-ink-3">
          <File className="size-8" />
        </div>
      )}
      <div>
        <p className="text-sm font-medium">{path.split("/").pop()}</p>
        <p className="mt-0.5 text-[13px] text-ink-3">{formatBytes(data.size)} · not a text file, so it can't be edited here.</p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button size="sm" icon={<Download className="size-4" />} onClick={() => actions.downloadFile(skill, path)}>
          Download
        </Button>
        <Button size="sm" variant="ghost" icon={<Upload className="size-4" />} onClick={() => actions.upload("files", { skill, dir: dirOf(path) || undefined })}>
          Upload into this folder
        </Button>
        <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => actions.deletePath(skill, path, false)}>
          Delete
        </Button>
      </div>
    </div>
  );
}

// --- modals ---------------------------------------------------------------------------------

type ModalState =
  | { kind: "new-skill" }
  | { kind: "name-upload"; files: Upload[] }
  | { kind: "new-file"; skill: string; dir?: string }
  | { kind: "rename-skill"; skill: string }
  | { kind: "move"; skill: string; path: string; isDir: boolean };

function SkillModals({
  modal,
  onClose,
  skills,
  run,
  onSelect,
  onUpload,
  selSkill,
  selFile,
  dirty,
  confirm,
}: {
  modal: ModalState | null;
  onClose: () => void;
  skills: SkillSummary[];
  run: (fn: () => Promise<SkillsReply>, success: string, failure: string) => Promise<SkillsReply | null>;
  onSelect: (skill: string, file?: string) => void;
  onUpload: (files: Upload[], name: string) => Promise<void>;
  selSkill: string | null;
  selFile: string | null;
  dirty: boolean;
  confirm: ReturnType<typeof useConfirm>;
}) {
  if (!modal) return null;
  const names = skills.map((s) => s.name);
  /** Renaming what's open with unsaved edits would lose them: ask first. */
  const okToLeave = async (affectsOpen: boolean) =>
    !affectsOpen || !dirty || (await confirm({ title: "Discard your changes?", body: "The open file has unsaved changes.", confirmLabel: "Discard changes", danger: true }));

  if (modal.kind === "new-skill") {
    return <NewSkillModal names={names} onClose={onClose} run={run} onCreated={(n) => onSelect(n, SKILL_FILE)} okToLeave={() => okToLeave(true)} />;
  }
  if (modal.kind === "name-upload") {
    return (
      <PromptModal
        title="Name the skill"
        label="Name"
        initial=""
        placeholder="code-review"
        mono
        hint="This SKILL.md doesn't name its skill, so it needs a folder name. Add the same name to its frontmatter after uploading."
        confirmLabel="Upload"
        validate={(v) => validateSkillName(v)}
        transform={(v) => v.toLowerCase().replace(/\s+/g, "-")}
        onClose={onClose}
        onSubmit={async (name) => {
          onClose();
          await onUpload(modal.files, name);
          return false;
        }}
      />
    );
  }
  if (modal.kind === "rename-skill") {
    return (
      <PromptModal
        title={`Rename ${modal.skill}`}
        label="New name"
        initial={modal.skill}
        mono
        hint="Renames the folder and the name in SKILL.md."
        confirmLabel="Rename"
        validate={(v) => (v === modal.skill ? "Enter a different name" : (validateSkillName(v) ?? (names.includes(v) ? `There's already a skill called "${v}"` : null)))}
        transform={(v) => v.toLowerCase().replace(/\s+/g, "-")}
        onClose={onClose}
        onSubmit={async (to) => {
          if (!(await okToLeave(selSkill === modal.skill))) return false;
          const r = await run(() => api(skillUrl(modal.skill, "/rename"), { body: { to } }), `Renamed to ${to}`, "Could not rename the skill");
          if (r && selSkill === modal.skill) onSelect(to, selFile ?? SKILL_FILE);
          return !!r;
        }}
      />
    );
  }
  if (modal.kind === "new-file") {
    const skill = skills.find((s) => s.name === modal.skill);
    return (
      <PromptModal
        title={`New file in ${modal.skill}`}
        label="Path"
        initial={modal.dir ? `${modal.dir}/` : ""}
        placeholder="reference/guide.md"
        mono
        hint="Use slashes for folders. Markdown files open in the markdown editor."
        confirmLabel="Create file"
        validate={(v) => {
          const r = normalizeSkillPath(v);
          if ("error" in r) return r.error;
          if (skill?.files.some((f) => f.path === r.path || f.path.startsWith(`${r.path}/`))) return `${r.path} already exists`;
          return null;
        }}
        onClose={onClose}
        onSubmit={async (raw) => {
          if (!(await okToLeave(true))) return false;
          const p = (normalizeSkillPath(raw) as { path: string }).path;
          const base = p.split("/").pop()!.replace(/\.[^.]+$/, "");
          const content = isMarkdownPath(p) ? `# ${base.charAt(0).toUpperCase()}${base.slice(1).replace(/[-_]+/g, " ")}\n\n` : "";
          const r = await run(() => api(skillUrl(modal.skill, "/file"), { method: "PUT", body: { path: p, content, encoding: "utf8", create: true } }), `Created ${p}`, "Could not create the file");
          if (r) onSelect(modal.skill, r.path ?? p);
          return !!r;
        }}
      />
    );
  }
  const { skill, path, isDir } = modal;
  const affectsOpen = selSkill === skill && !!selFile && (selFile === path || selFile.startsWith(`${path}/`));
  return (
    <PromptModal
      title={`Rename or move ${path}`}
      label="New path"
      initial={path}
      mono
      hint={isDir ? "Moves the folder and everything in it. Use slashes for folders." : "Use slashes to move it into a folder."}
      confirmLabel={isDir ? "Move folder" : "Rename"}
      validate={(v) => {
        const r = normalizeSkillPath(v);
        if ("error" in r) return r.error;
        if (r.path === path) return "Enter a different path";
        if (r.path === SKILL_FILE) return "SKILL.md is the skill's main file; pick another name";
        return null;
      }}
      onClose={onClose}
      onSubmit={async (raw) => {
        if (!(await okToLeave(affectsOpen))) return false;
        const to = (normalizeSkillPath(raw) as { path: string }).path;
        const r = await run(() => api(skillUrl(skill, "/move"), { body: { from: path, to } }), `Moved to ${to}`, "Could not move it");
        if (r && affectsOpen && selFile) onSelect(skill, to + selFile.slice(path.length));
        return !!r;
      }}
    />
  );
}

function PromptModal({
  title,
  label,
  initial,
  placeholder,
  hint,
  confirmLabel,
  mono,
  validate,
  transform,
  onSubmit,
  onClose,
}: {
  title: string;
  label: string;
  initial: string;
  placeholder?: string;
  hint?: ReactNode;
  confirmLabel: string;
  mono?: boolean;
  validate: (v: string) => string | null;
  transform?: (v: string) => string;
  onSubmit: (v: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const error = validate(value.trim());
  const submit = async () => {
    setTouched(true);
    if (error) return;
    setPending(true);
    try {
      if (await onSubmit(value.trim())) onClose();
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={pending} disabled={touched && !!error} onClick={submit}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={label} hint={touched && error ? <span className="text-critical-ink">{error}</span> : hint}>
          <input
            autoFocus
            className={cx(inputClass, mono && "font-mono text-[13px]")}
            value={value}
            placeholder={placeholder}
            spellCheck={false}
            onChange={(e) => {
              setValue(transform ? transform(e.target.value) : e.target.value);
              setTouched(true);
            }}
            onFocus={(e) => {
              // Select the name, not the folder or the extension.
              const v = e.currentTarget.value;
              const start = v.lastIndexOf("/") + 1;
              const dot = v.lastIndexOf(".");
              e.currentTarget.setSelectionRange(start, dot > start ? dot : v.length);
            }}
            aria-invalid={touched && !!error}
          />
        </Field>
      </form>
    </Modal>
  );
}

function NewSkillModal({
  names,
  onClose,
  run,
  onCreated,
  okToLeave,
}: {
  names: string[];
  onClose: () => void;
  run: (fn: () => Promise<SkillsReply>, success: string, failure: string) => Promise<SkillsReply | null>;
  onCreated: (name: string) => void;
  okToLeave: () => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const error = validateSkillName(name) ?? (names.includes(name) ? `There's already a skill called "${name}"` : null);
  const submit = async () => {
    setTouched(true);
    if (error || description.length > SKILL_LIMITS.maxDescriptionLength) return;
    if (!(await okToLeave())) return;
    setPending(true);
    try {
      const r = await run(() => api("/skills", { body: { name, description } }), `Created ${name}`, "Could not create the skill");
      if (r) {
        onCreated(name);
        onClose();
      }
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title="New skill"
      subtitle="Starts with a SKILL.md you can fill in. Add reference files and scripts next to it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={pending} disabled={touched && !!error} onClick={submit}>
            Create skill
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" hint={touched && error ? <span className="text-critical-ink">{error}</span> : "Lowercase letters, numbers and hyphens, like release-notes."}>
          <input
            autoFocus
            className={cx(inputClass, "font-mono text-[13px]")}
            value={name}
            maxLength={SKILL_LIMITS.maxNameLength}
            spellCheck={false}
            placeholder="release-notes"
            onChange={(e) => {
              setName(e.target.value.toLowerCase().replace(/\s+/g, "-"));
              setTouched(true);
            }}
          />
        </Field>
        <Field
          label="Description"
          hint={
            <span className="flex justify-between gap-3">
              <span>What it does and when an agent should use it. You can change it later.</span>
              <span className="tabular shrink-0">
                {description.length} / {SKILL_LIMITS.maxDescriptionLength}
              </span>
            </span>
          }
        >
          <textarea
            className={cx(inputClass, "h-auto min-h-[72px] py-2 leading-snug")}
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value.replace(/[\r\n]+/g, " "))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder="Writes release notes from merged pull requests. Use when asked for a changelog or release notes."
          />
        </Field>
      </form>
    </Modal>
  );
}
