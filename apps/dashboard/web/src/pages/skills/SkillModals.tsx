/** The Skills page's dialogs: new skill, new file, rename, move and naming an upload. Loaded lazily. */
import { useState, type ReactNode } from "react";
import { SKILL_FILE, SKILL_LIMITS, isMarkdownPath, normalizeSkillPath, validateSkillName } from "../../../../server/skills";
import type { SkillSummary } from "../../../../server/shared/types";
import { useConfirm } from "../../components/feedback";
import { Button, Field, Modal, cx, inputClass } from "../../components/ui";
import { api } from "../../lib/api";
import { skillUrl, type ModalState, type SkillsReply, type UploadFile } from "./shared";

export default function SkillModals({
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
  onUpload: (files: UploadFile[], name: string) => Promise<void>;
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
