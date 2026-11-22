/** Edits one file of a skill (SKILL.md with its frontmatter, other text, or a binary preview). Loaded lazily with CodeMirror. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Download, FilePlus, MoreHorizontal, Pencil, RotateCcw, Save, Sparkles, Trash2 } from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SKILL_FILE, SKILL_LIMITS, formatBytes, isMarkdownPath, parseFrontmatter, validateSkillName, withFrontmatter } from "../../../../server/skills";
import type { SkillSummary } from "../../../../server/shared/types";
import { errorMessage, useToast } from "../../components/feedback";
import { Button, Card, Field, IconButton, Menu, Notice, RelativeTime, Segmented, Spinner, cx, inputClass } from "../../components/ui";
import { api, qs } from "../../lib/api";
import { dirOf, skillUrl, type Actions, type FileData, type SkillsReply } from "./shared";
import { BinaryView } from "./BinaryView";

// CodeMirror is large: load the editors only when a file is opened.
const MarkdownEditor = lazy(() => import("../../components/MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })));
const CodeEditor = lazy(() => import("../../components/CodeEditor").then((m) => ({ default: m.CodeEditor })));

function EditorFallback({ height }: { height: string }) {
  return (
    <div className="grid place-items-center rounded-xl border border-line" style={{ height }}>
      <Spinner />
    </div>
  );
}

export default function FileEditor({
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
