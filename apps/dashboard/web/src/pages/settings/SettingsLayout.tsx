/**
 * The Settings page: a list of sections and the one that's open. Each section is its own
 * sub-page (`#/settings/<id>`) whose code loads on first visit, so only the open section
 * mounts and fetches.
 */
import { Bot, Boxes, Calculator, Gauge, GitBranch, History, KeyRound, Lock, Network, Server, SquareTerminal, Wand, Wrench, type LucideIcon } from "lucide-react";
import { Suspense, lazy, useEffect, useState, type ComponentType, type LazyExoticComponent } from "react";
import { useConfirm } from "../../components/feedback";
import { PageHeader, Select, cx } from "../../components/ui";
import { pendingNavigationBlock, useDocumentTitle } from "../../lib/hooks";
import { parseRoute, sectionHash } from "../../lib/nav";
import { SectionSkeleton } from "./shared";

interface Section {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Starts loading the section's code; also used to warm it on hover. */
  load: () => Promise<{ default: ComponentType }>;
}

// The ids are the old `?section=` values, so links from before sub-pages still land right.
const SECTIONS: readonly Section[] = [
  { id: "tailnet", label: "Tailnet", icon: Network, load: () => import("./Tailnet") },
  { id: "tools", label: "Environment tools", icon: Wrench, load: () => import("./Image") },
  { id: "resources", label: "Environment resources", icon: Gauge, load: () => import("./Resources") },
  { id: "git", label: "Git", icon: GitBranch, load: () => import("./Git") },
  { id: "gitea", label: "Gitea CLI", icon: SquareTerminal, load: () => import("./Gitea") },
  { id: "agents", label: "Agent instructions", icon: Bot, load: () => import("./Instructions") },
  { id: "small-model", label: "Small model", icon: Wand, load: () => import("./SmallModel") },
  { id: "locks", label: "Locked settings", icon: Lock, load: () => import("./Locks") },
  { id: "sandbox", label: "Cloud sandboxes", icon: Boxes, load: () => import("./Sandbox") },
  { id: "ptero", label: "Pterodactyl", icon: Server, load: () => import("./Ptero") },
  { id: "activity", label: "Agent activity", icon: History, load: () => import("./AgentActivity") },
  { id: "api", label: "Developer API", icon: KeyRound, load: () => import("./DeveloperApi") },
  { id: "pricing", label: "Pricing", icon: Calculator, load: () => import("./Pricing") },
];

const PAGES: Record<string, LazyExoticComponent<ComponentType>> = Object.fromEntries(SECTIONS.map((s) => [s.id, lazy(s.load)]));

/** The open section: from the hash, or the first one when it names none (or one that doesn't exist). */
function readSection(): Section {
  const id = parseRoute(window.location.hash).section;
  return SECTIONS.find((s) => s.id === id) ?? SECTIONS[0];
}

function useSection(): Section {
  const [section, setSection] = useState(readSection);
  useEffect(() => {
    const sync = () => setSection(readSection());
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);
  return section;
}

export function SettingsPage() {
  useDocumentTitle("Settings");
  const confirm = useConfirm();
  const active = useSection();
  const Page = PAGES[active.id];

  /** Opens a section, asking first when the open one has unsaved changes (it unmounts). */
  const open = async (id: string) => {
    if (id === active.id) return;
    const block = pendingNavigationBlock();
    if (block && !(await confirm({ title: "Leave this section?", body: block, confirmLabel: "Leave without saving", danger: true }))) return;
    window.location.hash = sectionHash("settings", id);
    window.scrollTo({ top: 0 });
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="Stored in the dashboard's database. Secrets are encrypted and never shown again after saving." />
      <div className="lg:grid lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-8">
        <nav aria-label="Settings sections" className="mb-4 lg:sticky lg:top-6 lg:mb-0 lg:self-start">
          <Select
            label="Settings section"
            className="w-full lg:hidden"
            value={active.id}
            onChange={(id) => void open(id)}
            options={SECTIONS.map((s) => ({ value: s.id, label: s.label }))}
          />
          <ul className="hidden space-y-0.5 lg:block">
            {SECTIONS.map((s) => {
              const current = s.id === active.id;
              const Icon = s.icon;
              return (
                <li key={s.id}>
                  <a
                    href={sectionHash("settings", s.id)}
                    aria-current={current ? "page" : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      void open(s.id);
                    }}
                    onMouseEnter={() => void s.load()}
                    onFocus={() => void s.load()}
                    className={cx(
                      "flex h-8 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 text-[13px] font-medium transition",
                      current ? "bg-surface-2 text-ink" : "text-ink-3 hover:bg-surface-2/70 hover:text-ink",
                    )}
                  >
                    <Icon className={cx("size-4 shrink-0", current ? "text-accent" : "text-ink-3")} />
                    <span className="min-w-0 truncate">{s.label}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="max-w-5xl min-w-0">
          {/* Keyed so a section's own state never carries over to the next one. */}
          <Suspense key={active.id} fallback={<SectionSkeleton />}>
            <Page />
          </Suspense>
        </div>
      </div>
    </div>
  );
}

export default SettingsPage;
