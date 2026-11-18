import type { UsageWindowView } from "../../../server/shared/types";
import { usd } from "../lib/format";
import { useNow } from "../lib/hooks";
import { cx } from "./ui";

export const WINDOW_LABEL: Record<UsageWindowView["kind"], string> = { "5h": "Current session", week: "Weekly" };
const WINDOW_HINT: Record<UsageWindowView["kind"], string> = { "5h": "5 hours from your first request", week: "7 days from your first request" };

/** "2 h 13 m", "4 d 3 h", "12 m". */
export function untilText(t: number, now = Date.now()): string {
  const m = Math.max(0, Math.round((t - now) / 60_000));
  if (m < 60) return `${m} m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ${m % 60} m`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** "Tue 14:00" for resets more than a day away. */
function resetText(t: number): string {
  if (t - Date.now() < 24 * 3600_000) return `resets in ${untilText(t)}`;
  return `resets ${new Date(t).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}

function tone(p: number): string {
  return p >= 100 ? "bg-critical" : p >= 80 ? "bg-warning" : "bg-accent";
}

/** One window: label, a bar, "42% used · resets in 2 h 13 m". `money`: also show dollars (admins). */
export function UsageBar({ w, money, compact }: { w: UsageWindowView; money?: boolean; compact?: boolean }) {
  useNow(30_000);
  const p = w.percent;
  const status =
    p === null
      ? money && w.usedMicros > 0
        ? `${usd(w.usedMicros / 1e6)} used · no limit`
        : "No limit"
      : `${Math.round(p)}% used${w.resetsAt ? ` · ${resetText(w.resetsAt)}` : w.usedMicros === 0 ? " · starts at the next request" : ""}`;
  const title = money && w.limitMicros !== null ? `${usd(w.usedMicros / 1e6)} of ${usd(w.limitMicros / 1e6)}` : undefined;
  return (
    <div title={title}>
      {!compact && (
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[13px] font-medium text-ink">{WINDOW_LABEL[w.kind]}</span>
          {money && w.limitMicros !== null && (
            <span className="text-xs text-ink-3 tabular">
              {usd(w.usedMicros / 1e6)} / {usd(w.limitMicros / 1e6)}
            </span>
          )}
        </div>
      )}
      <div
        className={cx("rounded-full bg-surface-3 overflow-hidden", compact ? "h-1.5" : "h-2.5 mt-1.5")}
        role="progressbar"
        aria-label={WINDOW_LABEL[w.kind]}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={p === null ? undefined : Math.round(p)}
        aria-valuetext={status}
      >
        {p !== null && <div className={cx("h-full rounded-full transition-[width]", tone(p))} style={{ width: `${Math.max(p, p > 0 ? 1.5 : 0)}%` }} />}
      </div>
      <div className={cx("text-ink-3 tabular", compact ? "text-[11px] mt-1" : "text-xs mt-1.5")}>{status}</div>
      {!compact && <div className="sr-only">{WINDOW_HINT[w.kind]}</div>}
    </div>
  );
}
