import { useCallback, useEffect, useState } from "react";

/** Sets the browser tab title while the calling page is shown. */
export function useDocumentTitle(title: string) {
  useEffect(() => {
    const prev = document.title;
    document.title = title ? `${title} · T3 Manager` : "T3 Manager";
    return () => {
      document.title = prev;
    };
  }, [title]);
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

// --- query params inside the hash route (#/usage?range=7d) -------------------------

const HASH_EVENT = "t3m:hashparams";

export function splitHash(hash: string): { path: string; params: URLSearchParams } {
  const h = hash.replace(/^#/, "");
  const i = h.indexOf("?");
  return { path: (i >= 0 ? h.slice(0, i) : h) || "/", params: new URLSearchParams(i >= 0 ? h.slice(i + 1) : "") };
}

export function buildHash(path: string, params: Record<string, string | number | undefined | null> | URLSearchParams = {}): string {
  const p = params instanceof URLSearchParams ? params : new URLSearchParams();
  if (!(params instanceof URLSearchParams)) {
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  }
  const q = p.toString();
  return `#${path.startsWith("/") ? path : `/${path}`}${q ? `?${q}` : ""}`;
}

/**
 * Reads and writes query params of the current hash route, so a page's view
 * (range, filters, section) survives reloads and can be shared as a link.
 * Writes replace the history entry instead of adding one per click, unless
 * `{ push: true }` is passed (for steps Back should undo, like opening a card).
 */
export type HashParamsUpdate = (patch: Record<string, string | number | undefined | null>, opts?: { push?: boolean; state?: unknown }) => void;
export function useHashParams(): [URLSearchParams, HashParamsUpdate] {
  const [params, setParams] = useState(() => splitHash(window.location.hash).params);
  useEffect(() => {
    const sync = () => setParams(splitHash(window.location.hash).params);
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    window.addEventListener(HASH_EVENT, sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
      window.removeEventListener(HASH_EVENT, sync);
    };
  }, []);
  const update = useCallback<HashParamsUpdate>((patch, opts) => {
    const { path, params: cur } = splitHash(window.location.hash);
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null || v === "") cur.delete(k);
      else cur.set(k, String(v));
    }
    const next = buildHash(path, cur);
    if (next !== window.location.hash) {
      if (opts?.push) window.history.pushState(opts.state ?? null, "", next);
      else window.history.replaceState(window.history.state, "", next);
      window.dispatchEvent(new Event(HASH_EVENT));
    }
  }, []);
  return [params, update];
}

// --- unsaved-changes guard for in-app navigation ----------------------------------

const blockers = new Map<symbol, string>();

/** While `when` is true, leaving the page (reload, close, or in-app nav) asks first. */
export function useUnsavedChangesGuard(when: boolean, message = "You have unsaved changes. Leave without saving?") {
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
