import { useBoardsClient, useBoardsKit } from "./context";
/**
 * What's waiting for you across boards: plans ready to approve, reviews that
 * stopped for a person, your open cards (blocked ones say so), and comments
 * that mention you.
 */

import { AtSign, Bot, Inbox as InboxIcon, NotebookPen } from "lucide-react";
import type { ReactNode } from "react";
import { errorMessage } from "./feedback";
import { Card, EmptyState, Notice, PageHeader, Skeleton } from "./ui";

import { useFormat } from "./format";
import { useDocumentTitle } from "./hooks";

import type { InboxCard } from "@t3m/boards-core";
import { useInbox } from "./data";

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
  const kit = useBoardsKit();
  const { ago } = useFormat();
  return (
    <li className="py-2">
      <a onClick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); kit.openCard(c.ref.slice(0, c.ref.lastIndexOf("-")), c.id); } }} href={kit.cardHref(c.ref.slice(0, c.ref.lastIndexOf("-")), c.id)} className="flex items-center gap-3 text-[13px] hover:underline">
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
  const { inbox } = useBoardsClient().capabilities;
  const kit = useBoardsKit();
  const { ago } = useFormat();
  useDocumentTitle("Inbox");
  const q = useInbox(30_000);
  const d = q.data;
  if (!inbox) return <Notice>Sign in to T3 Manager in the desktop app to see your inbox.</Notice>;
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
                  <a onClick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); kit.openCard(m.ref.slice(0, m.ref.lastIndexOf("-")), m.id); } }} href={kit.cardHref(m.ref.slice(0, m.ref.lastIndexOf("-")), m.id)} className="hover:underline">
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
