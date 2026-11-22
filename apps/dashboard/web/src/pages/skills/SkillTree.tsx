/** The skills page's file tree: every skill, its folders and files, with their actions. */
import { AlertTriangle, ChevronRight, Download, FilePlus, Filter, FolderClosed, FolderOpen, FolderUp, GitBranch, MoreHorizontal, Pencil, Search, Trash2, Upload } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { SKILL_FILE, formatBytes } from "../../../../server/skills";
import type { SkillFileInfo, SkillSummary, SkillsUsage } from "../../../../server/shared/types";
import { Card, Menu, cx, inputClass, type MenuItem } from "../../components/ui";
import { buildTree, fileIcon, type Actions, type TreeNode } from "./shared";

export function SkillTree({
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
