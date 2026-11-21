/**
 * Gitea lookups for board links: an issue or PR URL → its title and state,
 * using the token saved for that server in Settings → Gitea CLI. This is the
 * dashboard's own server code, so it talks to Gitea's REST API directly.
 */
import type { GiteaServer } from "./gitea.js";
import type { LinkKind, LinkState } from "./shared/boards.js";

export interface ParsedGiteaLink {
  /** The configured server the URL belongs to (undefined: none matches). */
  server?: GiteaServer;
  /** e.g. https://git.example.com */
  base: string;
  owner: string;
  repo: string;
  kind: Exclude<LinkKind, "thread">;
  number: number;
  /** Canonical URL: <base>/<owner>/<repo>/(pulls|issues)/<n>. */
  url: string;
}

const LINK_PATH = /^\/([^/]+)\/([^/]+)\/(pulls|pull|issues)\/(\d{1,9})\/?$/;

/** Parses a Gitea (or GitHub-shaped) issue or PR URL. */
export function parseGiteaLink(raw: string, servers: GiteaServer[]): ParsedGiteaLink | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const href = `${u.protocol}//${u.host}${u.pathname}`.replace(/\/$/, "");
  // The longest matching server URL wins (servers may live under a base path).
  const server = [...servers].sort((a, b) => b.url.length - a.url.length).find((s) => href.toLowerCase().startsWith(`${s.url.toLowerCase()}/`));
  const base = server?.url ?? `${u.protocol}//${u.host}`;
  const rest = href.slice(base.length);
  const m = LINK_PATH.exec(rest);
  if (!m) return null;
  const kind = m[3] === "issues" ? "issue" : "pull_request";
  const number = Number(m[4]);
  return { server, base, owner: m[1], repo: m[2], kind, number, url: `${base}/${m[1]}/${m[2]}/${kind === "issue" ? "issues" : "pulls"}/${number}` };
}

export interface GiteaLinkInfo {
  title: string;
  state: LinkState;
  /** The URL said "issues" but it is a PR (Gitea serves both under /issues). */
  kind: Exclude<LinkKind, "thread">;
}

export type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Reads an issue or PR's title and state. Throws with a short reason when it can't. */
export async function fetchGiteaLink(link: ParsedGiteaLink, fetcher: Fetcher = fetch): Promise<GiteaLinkInfo> {
  if (!link.server) throw new Error("No Gitea server with a token is set up for this address (Settings → Gitea CLI)");
  const api = `${link.server.url}/api/v1/repos/${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}/issues/${link.number}`;
  const res = await fetcher(api, {
    headers: { Authorization: `token ${link.server.token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) throw new Error("Gitea says it doesn't exist (or the token can't see it)");
  if (!res.ok) throw new Error(`Gitea answered ${res.status}`);
  const body = (await res.json()) as { title?: unknown; state?: unknown; pull_request?: { merged?: unknown } | null };
  const isPr = !!body.pull_request;
  const merged = isPr && body.pull_request?.merged === true;
  const state: LinkState = merged ? "merged" : body.state === "closed" ? "closed" : body.state === "open" ? "open" : "unknown";
  return { title: typeof body.title === "string" ? body.title.slice(0, 300) : "", state, kind: isPr ? "pull_request" : "issue" };
}

export interface GiteaPull {
  state: "open" | "closed" | "merged";
  title: string;
  headSha: string;
  headRef: string;
  baseRef: string;
  /** The base repository's HTTPS clone URL. */
  cloneUrl: string;
  /** The head branch lives in the base repository, so the bot can push to it (not a fork PR). */
  sameRepo: boolean;
}

function apiBase(link: ParsedGiteaLink): string {
  if (!link.server) throw new Error("No Gitea server with a token is set up for this address (Settings → Gitea CLI)");
  return `${link.server.url}/api/v1/repos/${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}`;
}

async function giteaGet(link: ParsedGiteaLink, path: string, fetcher: Fetcher): Promise<unknown> {
  const res = await fetcher(`${apiBase(link)}${path}`, {
    headers: { Authorization: `token ${link.server!.token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) throw Object.assign(new Error("Gitea says it doesn't exist (or the token can't see it)"), { status: 404 });
  if (!res.ok) throw Object.assign(new Error(`Gitea answered ${res.status}`), { status: res.status });
  return res.json();
}

const SHA = /^[0-9a-f]{40,64}$/;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Reads a pull request: its state, head and base. Throws with a short reason when it can't. */
export async function fetchGiteaPull(link: ParsedGiteaLink, fetcher: Fetcher = fetch): Promise<GiteaPull> {
  if (link.kind !== "pull_request") throw new Error("That link isn't a pull request");
  const body = (await giteaGet(link, `/pulls/${link.number}`, fetcher)) as {
    state?: unknown;
    merged?: unknown;
    title?: unknown;
    head?: { ref?: unknown; sha?: unknown; repo?: { id?: unknown } | null } | null;
    base?: { ref?: unknown; repo?: { id?: unknown; clone_url?: unknown } | null } | null;
  };
  const headSha = str(body.head?.sha).toLowerCase();
  if (!SHA.test(headSha)) throw new Error("Gitea's answer has no head commit for this pull request");
  const baseId = body.base?.repo?.id;
  const headId = body.head?.repo?.id;
  return {
    state: body.merged === true ? "merged" : body.state === "closed" ? "closed" : "open",
    title: str(body.title).slice(0, 300),
    headSha,
    headRef: str(body.head?.ref),
    baseRef: str(body.base?.ref),
    cloneUrl: str(body.base?.repo?.clone_url) || `${link.base}/${link.owner}/${link.repo}.git`,
    sameRepo: baseId !== undefined && baseId !== null && baseId === headId,
  };
}

export interface GiteaCommit {
  sha: string;
  message: string;
  parents: string[];
}

/** At most this many commits come back from a compare. */
export const MAX_COMPARE_COMMITS = 250;

/** The commits on `head` that `base` doesn't have (oldest first). Throws when Gitea can't compare them (e.g. `base` is gone). */
export async function fetchGiteaCompare(link: ParsedGiteaLink, base: string, head: string, fetcher: Fetcher = fetch): Promise<GiteaCommit[]> {
  if (!SHA.test(base) || !SHA.test(head)) throw new Error("Compare needs two commit ids");
  const body = (await giteaGet(link, `/compare/${base}...${head}`, fetcher)) as { commits?: unknown };
  const list = Array.isArray(body.commits) ? body.commits : [];
  return list.slice(0, MAX_COMPARE_COMMITS).map((c) => {
    const x = c as { sha?: unknown; commit?: { message?: unknown } | null; parents?: { sha?: unknown }[] | null };
    return { sha: str(x.sha), message: str(x.commit?.message), parents: (x.parents ?? []).map((p) => str(p?.sha)).filter(Boolean) };
  });
}

/**
 * Normalizes a card's repository to "host/owner/name" (lowercase) for matching
 * against a project's git remote. Accepts "owner/name" (on the default Gitea
 * server), a web URL, an https clone URL or an ssh remote.
 */
export function repoKey(raw: string, defaultServer?: string): string | null {
  const s = raw.trim().replace(/\.git$/i, "").replace(/\/$/, "");
  if (!s) return null;
  let host: string | undefined;
  let path: string;
  const ssh = /^(?:ssh:\/\/)?[^@/\s]+@([^:/\s]+)(?::\d+)?[:/](.+)$/.exec(s);
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      host = u.host;
      path = u.pathname;
    } catch {
      return null;
    }
  } else if (ssh) {
    host = ssh[1];
    path = ssh[2];
  } else {
    if (defaultServer) {
      try {
        host = new URL(defaultServer).host;
      } catch {
        // leave the host out
      }
    }
    path = s;
  }
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const ownerName = parts.slice(-2).join("/");
  return `${host ? `${host}/` : ""}${ownerName}`.toLowerCase();
}

/** True when a card's repo and a git remote name the same repository (host optional on either side). */
export function sameRepo(cardRepo: string, remote: string, defaultServer?: string): boolean {
  const a = repoKey(cardRepo, defaultServer);
  const b = repoKey(remote);
  if (!a || !b) return false;
  if (a === b) return true;
  const tail = (k: string) => k.split("/").slice(-2).join("/");
  const hasHost = (k: string) => k.split("/").length > 2;
  return (!hasHost(a) || !hasHost(b)) && tail(a) === tail(b);
}

export interface GiteaCiStatus {
  /** Gitea's combined state of the commit's statuses; "none" when there are none. */
  state: "pending" | "success" | "failure" | "error" | "none";
  failed: { context: string; description: string; url: string }[];
}

/** A commit's CI result (the combined status of its checks). */
export async function fetchGiteaStatus(link: ParsedGiteaLink, sha: string, fetcher: Fetcher = fetch): Promise<GiteaCiStatus> {
  const body = (await giteaGet(link, `/commits/${encodeURIComponent(sha)}/status`, fetcher)) as {
    state?: unknown;
    statuses?: { status?: unknown; state?: unknown; context?: unknown; description?: unknown; target_url?: unknown }[] | null;
  };
  const statuses = Array.isArray(body.statuses) ? body.statuses : [];
  if (!statuses.length) return { state: "none", failed: [] };
  const s = str(body.state);
  const state = s === "success" || s === "failure" || s === "error" || s === "pending" ? s : "pending";
  const failed = statuses
    .filter((x) => ["failure", "error"].includes(str(x.status) || str(x.state)))
    .map((x) => ({ context: str(x.context).slice(0, 200), description: str(x.description).slice(0, 300), url: str(x.target_url).slice(0, 500) }));
  return { state, failed };
}

export type GiteaReviewEvent = "APPROVED" | "REQUEST_CHANGES" | "COMMENT";

/** Posts a pull request review as the token's user. */
export async function postGiteaReview(
  link: ParsedGiteaLink,
  review: { event: GiteaReviewEvent; body: string; commitId?: string },
  poster: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }> = fetch,
): Promise<void> {
  if (link.kind !== "pull_request") throw new Error("That link isn't a pull request");
  const res = await poster(`${apiBase(link)}/pulls/${link.number}/reviews`, {
    method: "POST",
    headers: { Authorization: `token ${link.server!.token}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ event: review.event, body: review.body, ...(review.commitId ? { commit_id: review.commitId } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Gitea answered ${res.status} to the review`);
}
