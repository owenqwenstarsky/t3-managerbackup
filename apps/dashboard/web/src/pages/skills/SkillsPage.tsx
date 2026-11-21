/** Skills: the global skills every environment gets, with a file tree and an editor. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderUp, Plus, RefreshCw, Sparkles, Upload, X } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { SKILL_FILE, SKILL_LIMITS, formatBytes, normalizeSkillPath, parseFrontmatter, slugifySkillName } from "../../../../server/skills";
import type { AgentSyncResult } from "../../../../server/shared/types";
import { errorMessage, useConfirm, useToast } from "../../components/feedback";
import { AgentSyncNotice } from "../../components/SyncNotice";
import { Button, EmptyState, Menu, Notice, PageHeader, Skeleton, Spinner, cx } from "../../components/ui";
import { ApiError, api, qs } from "../../lib/api";
import { useDocumentTitle, useHashParams, useUnsavedChangesGuard } from "../../lib/hooks";
import { MAX_UPLOAD_BYTES, download, droppedFiles, skillUrl, toBase64, type Actions, type ModalState, type SkillsReply, type SkillsState, type UploadFile } from "./shared";
import { SkillTree } from "./SkillTree";
import { Overview } from "./SkillOverview";

// Loaded on first use: the editor pulls in CodeMirror, and the dialogs and the git card aren't needed to browse.
const FileEditor = lazy(() => import("./SkillFileEditor"));
const SkillModals = lazy(() => import("./SkillModals"));
const SkillsGitCard = lazy(() => import("../../components/SkillsGit").then((m) => ({ default: m.SkillsGitCard })));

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
    async (files: UploadFile[], into?: { skill: string; dir?: string }, fallbackName?: string) => {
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
      {q.data.git && (
        <Suspense fallback={<Skeleton className="h-16 rounded-[14px]" />}>
          <SkillsGitCard git={q.data.git} onState={(r) => qc.setQueryData<SkillsState>(["skills"], r as SkillsState)} />
        </Suspense>
      )}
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
              <Suspense fallback={<Skeleton className="h-96 rounded-[14px]" />}>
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
              </Suspense>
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
      {modal && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
    </div>
  );
}
