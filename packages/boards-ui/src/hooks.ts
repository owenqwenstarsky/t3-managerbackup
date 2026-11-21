import { useBoardsKit } from "./context";
import { useEffect, useState } from "react";

/** Sets the browser tab title while the calling page is shown. */
export function useDocumentTitle(title: string) {
  const kit = useBoardsKit();
  useEffect(() => kit.setDocumentTitle?.(title), [kit.setDocumentTitle, title]);
}

/** Current time, refreshed on an interval. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export type { RouteUpdate as HashParamsUpdate } from "./kit";
export function useHashParams() { return useBoardsKit().useBoardRoute(); }

// --- unsaved-changes guard for in-app navigation ----------------------------------

const blockers = new Map<symbol, string>();

/** While `when` is true, leaving the page (reload, close, or in-app nav) asks first. */
export function useUnsavedChangesGuard(when: boolean, message = "You have unsaved changes. Leave without saving?") {
  useBoardsKit().useUnsavedChangesGuard(when, message);
  useEffect(() => {
    if (!when) return;
    const key = Symbol("blocker");
    blockers.set(key, message);
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => {
      blockers.delete(key);
      window.removeEventListener("beforeunload", warn);
    };
  }, [when, message]);
}

/** The message of the first active unsaved-changes guard, if any. */
export function pendingNavigationBlock(): string | undefined {
  return blockers.values().next().value;
}

/**
 * Asks before closing something (a panel, a modal, a board) while an unsaved-changes
 * guard is active. Resolves true when there's nothing to lose or the user agreed.
 */
export async function confirmDiscard(confirm: (o: { title: string; body?: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>): Promise<boolean> {
  const block = pendingNavigationBlock();
  if (!block) return true;
  return confirm({ title: "Discard unsaved changes?", body: block, confirmLabel: "Discard", danger: true });
}
