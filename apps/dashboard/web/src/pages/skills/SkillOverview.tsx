/** What the right pane shows when no skill is open. */
import { AlertTriangle, Sparkles } from "lucide-react";
import { formatBytes } from "../../../../server/skills";
import type { SkillSummary } from "../../../../server/shared/types";
import { Card, Notice, RelativeTime } from "../../components/ui";

export function Overview({ skills, onSelect }: { skills: SkillSummary[]; onSelect: (s: string) => void }) {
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
