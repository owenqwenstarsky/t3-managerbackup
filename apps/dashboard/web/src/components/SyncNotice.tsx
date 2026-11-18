import type { AgentSyncResult } from "../../../server/shared/types";
import { Notice } from "./ui";

export const plural = (n: number, word: string) => `${n} environment${n === 1 ? "" : "s"}${word}`;

/** Where saved instructions went: rewritten now, on next start, or not at all. */
export function AgentSyncNotice({ sync, what = "them" }: { sync: AgentSyncResult; what?: string }) {
  if (sync.error) return <Notice tone="warning">{sync.error}</Notice>;
  return (
    <div className="space-y-2">
      {sync.failed.length > 0 && (
        <Notice tone="warning" title={`${plural(sync.failed.length, "")} weren't updated`}>
          <ul className="mt-1 space-y-0.5 text-xs">
            {sync.failed.map((f) => (
              <li key={f.env}>
                <span className="font-medium">{f.env}</span>: {f.error}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {sync.outdated.length > 0 && (
        <Notice tone="warning" title="Some environments run an image that can't apply these yet">
          {sync.outdated.join(", ")}. Rebuild the image with <code className="font-mono text-xs">docker compose build t3-env-image</code>, then update
          these environments from the Environments page.
        </Notice>
      )}
      <p className="text-xs text-ink-3">
        {sync.applied.length > 0 && <>Applied in {sync.applied.join(", ")}: agents use {what} from their next conversation. </>}
        {sync.unchecked.length > 0 && <>Stopped, so they get {what} on their next start: {sync.unchecked.join(", ")}. </>}
        {sync.synced === 0 && `No environments yet. New environments get ${what} when they're created.`}
      </p>
    </div>
  );
}
