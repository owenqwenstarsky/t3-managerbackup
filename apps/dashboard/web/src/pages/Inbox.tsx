/**
 * What's waiting for you across boards: plans ready to approve, reviews that
 * stopped for a person, your open cards (blocked ones say so), and comments
 * that mention you.
 */
import { useQuery } from "@tanstack/react-query";
import { AtSign, Bot, Inbox as InboxIcon, NotebookPen } from "lucide-react";
import type { ReactNode } from "react";
import { errorMessage } from "../components/feedback";
import { Card, EmptyState, Notice, PageHeader, Skeleton } from "../components/ui";
import { api } from "../lib/api";
import { ago } from "../lib/format";
import { useDocumentTitle } from "../lib/hooks";

interface InboxCard {
  id: string;
  ref: string;
  title: string;
  status: string;
  why: string;
  updatedAt: string;
}
interface Inbox {
  planReady: InboxCard[];
  needsHuman: InboxCard[];
  mine: InboxCard[];
  mentions: { id: string; ref: string; title: string; excerpt: string; at: string }[];
}

/**
 * The signed-in person's inbox. The page and the sidebar badge share one query,
 * so the count next to "Inbox" always matches what the page shows.
 */
export function useInbox(refetchInterval: number) {
  return useQuery({ queryKey: ["inbox"], queryFn: () => api<Inbox>("/me/inbox"), refetchInterval });
}

/** Cards waiting on this person to act: plans to approve and reviews that stopped for a person. */
export function inboxActionCount(inbox: Inbox | undefined): number {
  return inbox ? inbox.planReady.length + inbox.needsHuman.length : 0;
}

const cardHref = (ref: string, id: string) => `#/boards?b=${encodeURIComponent(ref.slice(0, ref.lastIndexOf("-")))}&item=${encodeURIComponent(id)}`;

function Group({ title, icon, children, count }: { title: string; icon: ReactNode; children: ReactNode; count: number }) {
  if (!count) return null;
  return (
    <Card className="p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
        {icon}
        {title}
        <span className="text-xs font-normal text-ink-3">{count}</span>
      </h2>
      <ul className="divide-y divide-line">{children}</ul>
    </Card>
  );
}

function Row({ c }: { c: InboxCard }) {
  return (
    <li className="py-2">
      <a href={cardHref(c.ref, c.id)} className="flex items-center gap-3 text-[13px] hover:underline">
        <span className="font-mono text-xs text-ink-3 shrink-0">{c.ref}</span>
        <span className="min-w-0 flex-1 truncate">{c.title}</span>
        <span className="shrink-0 text-xs text-ink-3">
          {c.why} · {ago(c.updatedAt)}
        </span>
      </a>
    </li>
  );
}

export function InboxPage() {
  useDocumentTitle("Inbox");
  const q = useInbox(30_000);
  const d = q.data;
  const empty = d && !d.planReady.length && !d.needsHuman.length && !d.mine.length && !d.mentions.length;
  return (
    <div className="space-y-5">
      <PageHeader title="Inbox" description="What's waiting for you on the boards: plans to approve, reviews that need a person, your open cards, and mentions." />
      {q.isLoading ? (
        <Skeleton className="h-40" />
      ) : q.error ? (
        <Notice tone="critical">{errorMessage(q.error)}</Notice>
      ) : empty ? (
        <EmptyState icon={<InboxIcon className="size-6" />} title="Nothing waiting for you">
          Cards assigned to you, plans to approve and mentions show up here.
        </EmptyState>
      ) : (
        d && (
          <div className="grid gap-4 lg:grid-cols-2">
            <Group title="Plans to approve" icon={<NotebookPen className="size-4 text-ink-3" />} count={d.planReady.length}>
              {d.planReady.map((c) => (
                <Row key={c.id} c={c} />
              ))}
            </Group>
            <Group title="Reviews that need a person" icon={<Bot className="size-4 text-ink-3" />} count={d.needsHuman.length}>
              {d.needsHuman.map((c) => (
                <Row key={c.id} c={c} />
              ))}
            </Group>
            <Group title="Mentions" icon={<AtSign className="size-4 text-ink-3" />} count={d.mentions.length}>
              {d.mentions.map((m, i) => (
                <li key={`${m.id}-${i}`} className="py-2 text-[13px]">
                  <a href={cardHref(m.ref, m.id)} className="hover:underline">
                    <span className="font-mono text-xs text-ink-3">{m.ref}</span> {m.title}
                  </a>
                  <p className="mt-0.5 text-xs text-ink-3 line-clamp-2">
                    {m.excerpt} · {ago(m.at)}
                  </p>
                </li>
              ))}
            </Group>
            <Group title="Your open cards" icon={<InboxIcon className="size-4 text-ink-3" />} count={d.mine.length}>
              {d.mine.map((c) => (
                <Row key={c.id} c={c} />
              ))}
            </Group>
          </div>
        )
      )}
    </div>
  );
}
