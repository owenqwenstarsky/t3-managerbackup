/**
 * The Gitea sweep: about once a minute, re-reads linked pull requests and
 * issues that are still open (or never could be read) and applies changes, so a
 * PR merged outside T3 still moves its card.
 */
import { fetchGiteaLink, parseGiteaLink } from "./boardgitea.js";
import { createBoardStore, defaultBoardDeps, type BoardDeps, type BoardStore, type LinkRow } from "./boards.js";

const BATCH = 100;
/** Don't re-read a link changed this recently (the thread just reported it). */
const FRESH_MS = 45_000;

export async function sweepGitea(deps: BoardDeps, store: BoardStore = createBoardStore(deps)): Promise<{ checked: number; changed: number }> {
  const servers = deps.giteaServers();
  if (!servers.length) return { checked: 0, changed: 0 };
  const links = await deps.db().query<LinkRow>(
    `SELECT * FROM board_item_links WHERE kind IN ('pull_request', 'issue') AND state IN ('open', 'unknown') AND url IS NOT NULL AND updated_at < $1
     ORDER BY updated_at LIMIT ${BATCH}`,
    [deps.now() - FRESH_MS],
  );
  let changed = 0;
  for (const link of links) {
    const parsed = parseGiteaLink(link.url!, servers);
    const now = deps.now();
    if (!parsed?.server) {
      await deps.db().query("UPDATE board_item_links SET updated_at = $2 WHERE id = $1", [link.id, now]);
      continue;
    }
    let info;
    try {
      info = await fetchGiteaLink(parsed, deps.fetcher);
    } catch {
      // Try again on a later sweep; touch it so other links get their turn.
      await deps.db().query("UPDATE board_item_links SET updated_at = $2 WHERE id = $1", [link.id, now]);
      continue;
    }
    const title = info.title && /^[^/]+\/[^#]+#\d+$/.test(link.title) ? info.title : link.title || info.title;
    if (info.state === link.state && title === link.title) {
      await deps.db().query("UPDATE board_item_links SET updated_at = $2 WHERE id = $1", [link.id, now]);
      continue;
    }
    changed++;
    // One card deleted or failing mid-sweep mustn't stop the rest.
    try {
      await store.withItem(link.item_id, { kind: "system" }, async (q) => {
        await q.query("UPDATE board_item_links SET state = $2, title = $3, updated_at = $4 WHERE id = $1", [link.id, info.state, title, now]);
        return null;
      });
      if (link.kind === "pull_request" && info.state !== link.state && (info.state === "open" || info.state === "merged" || info.state === "closed")) {
        await store.automate(link.item_id, { kind: "pr", state: info.state });
      }
    } catch (e) {
      console.error(`[boards] Gitea sweep couldn't update ${link.url}: ${(e as Error).message}`);
    }
  }
  return { checked: links.length, changed };
}

/** Runs the sweep every minute (never two at once). */
export function startGiteaSweep(deps: BoardDeps = defaultBoardDeps, everyMs = 60_000): () => void {
  const store = createBoardStore(deps);
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweepGitea(deps, store)
      .catch((e) => console.warn(`Board Gitea sweep failed: ${(e as Error).message}`))
      .finally(() => {
        running = false;
      });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
