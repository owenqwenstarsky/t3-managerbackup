/**
 * Git remotes as one comparable key, "host/owner/name": lowercase, without
 * scheme, user, port or ".git". So https://git.example.com/BloxBlast/core.git,
 * git@git.example.com:bloxblast/core and ssh://git@git.example.com:2222/bloxblast/core
 * are all "git.example.com/bloxblast/core". The dashboard normalizes the same way.
 */

export interface RemoteKey {
  host: string;
  /** Path segments, lowercase, at least owner and name. */
  path: string[];
}

const SCP_LIKE = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/;

function cleanPath(raw: string): string[] | undefined {
  const segs = raw
    .split(/[?#]/)[0]
    ?.split("/")
    .filter((s) => s && s !== ".")
    .map((s) => s.toLowerCase());
  if (!segs || segs.some((s) => s === ".." || !/^[a-z0-9._~-]+$/.test(s))) return undefined;
  const last = segs.length - 1;
  if (last >= 0) segs[last] = (segs[last] as string).replace(/\.git$/, "");
  if (segs[last] === "") segs.pop();
  return segs.length >= 2 ? segs : undefined;
}

/** Parses a clone URL or scp-style remote; undefined if it isn't one. */
export function parseRemote(input: string): RemoteKey | undefined {
  const s = input.trim();
  if (!s) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return undefined;
    }
    if (!u.hostname) return undefined;
    const path = cleanPath(decodeURIComponent(u.pathname));
    return path ? { host: u.hostname.toLowerCase(), path } : undefined;
  }
  const scp = SCP_LIKE.exec(s);
  if (scp?.[1] && scp[2] && scp[1].includes(".")) {
    const path = cleanPath(scp[2]);
    return path ? { host: scp[1].toLowerCase(), path } : undefined;
  }
  return undefined;
}

/** "host/owner/name" for a remote, or undefined. */
export function normalizeRemote(input: string): string | undefined {
  const r = parseRemote(input);
  return r ? `${r.host}/${r.path.join("/")}` : undefined;
}

export interface RepoLike {
  id: string;
  title: string;
  remotes: string[];
}

/**
 * Finds the repo an agent means: an id, a remote (any form), "owner/name" or
 * a bare name, matched against the last path segments of each repo's
 * remotes. Ambiguous short forms match nothing and list the candidates.
 */
export function findRepo<R extends RepoLike>(repos: R[], query: string): { repo: R } | { candidates: R[] } {
  const q = query.trim();
  const lower = q.toLowerCase();
  const byId = repos.find((r) => r.id === lower);
  if (byId) return { repo: byId };
  const key = normalizeRemote(q);
  if (key) {
    const exact = repos.find((r) => r.remotes.includes(key));
    if (exact) return { repo: exact };
    // Same host and the repo's path is a suffix of the query's (or the reverse): Gitea under a base path.
    const parsed = parseRemote(q) as RemoteKey;
    const suffix = repos.filter((r) =>
      r.remotes.some((rem) => {
        const [host, ...path] = rem.split("/");
        if (host !== parsed.host) return false;
        const a = path.join("/");
        const b = parsed.path.join("/");
        return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
      }),
    );
    if (suffix.length === 1) return { repo: suffix[0] as R };
    if (suffix.length) return { candidates: suffix };
    // Another name for the same server (an internal hostname, an IP, a mirror): fall back to owner/name.
    const ownerName = parsed.path.slice(-2).join("/");
    const byName = repos.filter((r) => r.remotes.some((rem) => rem.endsWith(`/${ownerName}`)));
    if (byName.length === 1) return { repo: byName[0] as R };
    return { candidates: byName };
  }
  const segs = lower.replace(/\.git$/, "").split("/").filter(Boolean);
  if (!segs.length || segs.length > 3) return { candidates: [] };
  const want = segs.join("/");
  const matches = repos.filter((r) => r.remotes.some((rem) => rem === want || rem.endsWith(`/${want}`)) || r.title.toLowerCase() === lower);
  if (matches.length === 1) return { repo: matches[0] as R };
  return { candidates: matches };
}
