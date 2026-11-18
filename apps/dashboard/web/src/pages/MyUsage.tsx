import { useQuery } from "@tanstack/react-query";
import { Gauge, Infinity as InfinityIcon } from "lucide-react";
import type { UserUsage } from "../../../server/shared/types";
import { errorMessage } from "../components/feedback";
import { Card, EmptyState, Notice, PageHeader, Skeleton, UpdatedAt } from "../components/ui";
import { UsageBar, untilText } from "../components/UsageBars";
import { api } from "../lib/api";
import { useDocumentTitle } from "../lib/hooks";
import { useMe } from "../lib/session";

/** Your plan: the 5-hour session and weekly limits, as a percentage and a reset time. */
export function MyUsagePage() {
  useDocumentTitle("My usage");
  const me = useMe();
  const q = useQuery({ queryKey: ["me-usage"], queryFn: () => api<UserUsage>("/me/usage"), refetchInterval: 15_000 });
  const u = q.data;
  const blockedUntil = u?.limited ? Math.max(...[u.fiveHour, u.weekly].filter((w) => w.limited && w.resetsAt).map((w) => w.resetsAt!)) : undefined;
  return (
    <div className="space-y-5 max-w-3xl">
      <PageHeader
        title="My usage"
        description="How much of your limits you've used. Each window starts with your first request and resets after 5 hours or 7 days."
        meta={q.dataUpdatedAt > 0 && <UpdatedAt at={q.dataUpdatedAt} fetching={q.isFetching} />}
      />
      {q.error && <Notice tone="critical">{errorMessage(q.error)}</Notice>}
      {q.isLoading ? (
        <Card className="p-5 space-y-6">
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </Card>
      ) : u?.unlimited ? (
        <EmptyState icon={<InfinityIcon className="size-6" />} title="No usage limits">
          {me.role === "admin" ? "Admins aren't limited unless you give yourself an override on the Users page." : "Your account has no limits. Use it as you need."}
        </EmptyState>
      ) : u ? (
        <>
          {u.limited && (
            <Notice tone="critical" title="You've reached your limit">
              Requests from your environments are paused{blockedUntil && Number.isFinite(blockedUntil) ? ` for ${untilText(blockedUntil)}` : ""}, until the window resets. An admin can reset it sooner.
            </Notice>
          )}
          <Card className="p-5">
            <div className="flex items-center gap-2 mb-5">
              <Gauge className="size-4 text-ink-3" />
              <h2 className="text-[15px] font-semibold">Plan usage limits</h2>
            </div>
            <div className="space-y-6">
              <UsageBar w={u.fiveHour} money={me.role === "admin"} />
              <UsageBar w={u.weekly} money={me.role === "admin"} />
            </div>
          </Card>
          {u.envs.length > 0 && (
            <Card className="p-5">
              <h2 className="text-[15px] font-semibold">By environment</h2>
              <p className="text-[13px] text-ink-3 mt-0.5 mb-4">Share of your usage in this weekly window.</p>
              <ul className="space-y-3">
                {u.envs.map((e) => (
                  <li key={e.env}>
                    <div className="flex items-baseline justify-between text-[13px]">
                      <span className="font-mono text-xs text-ink">{e.env}</span>
                      <span className="tabular text-ink-3">{Math.round(e.share * 100)}%</span>
                    </div>
                    <div className="mt-1 h-1.5 rounded-full bg-surface-3 overflow-hidden">
                      <div className="h-full rounded-full bg-accent" style={{ width: `${e.share * 100}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <p className="text-xs text-ink-3">Usage is counted a few seconds after each request finishes. A request that's already running when you reach a limit is allowed to finish.</p>
        </>
      ) : null}
    </div>
  );
}
