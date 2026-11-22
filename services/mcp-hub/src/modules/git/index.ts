import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { forward, requestUrl } from "../../gateway/http.js";
import { defineModule, type ApiContext, type HubModule } from "../types.js";
import { applyGitScope, gitConfigSchema, repoAllowed, type GitConfig } from "./config.js";
import { GitCredentials } from "./credentials.js";
import { decodedBody, readJsonBody, receiveCommands, refusedPush, RequestError, type PushRef } from "./receive.js";

type Context = ApiContext<GitConfig>;

function text(req: IncomingMessage, res: ServerResponse, status: number, message: string): void {
  req.resume();
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(`${message}\n`);
}

function upstreamHeaders(req: IncomingMessage, authorization: string): OutgoingHttpHeaders {
  // Credentials, cookies and routing override headers from environments never pass through.
  const out: OutgoingHttpHeaders = { authorization };
  for (const header of ["content-type", "content-encoding", "content-length", "accept", "accept-encoding", "git-protocol", "user-agent", "if-none-match", "if-modified-since"]) {
    if (req.headers[header] !== undefined) out[header] = req.headers[header];
  }
  return out;
}

function pathParts(pathname: string): string[] { return pathname.split("/").filter(Boolean).map(decodeURIComponent); }

function brokerTarget(base: string, url: URL, prefix: "git" | "gitea"): URL {
  const target = new URL(base);
  const remainder = url.pathname.replace(new RegExp(`^/${prefix}/[^/]+`), "");
  if (!remainder.startsWith("/")) throw new RequestError(400, "invalid broker path");
  // Set the pathname separately: encoded host/ID spellings must never change the origin.
  target.pathname = target.pathname.replace(/\/$/, "") + remainder;
  target.search = url.search;
  return target;
}

export function createGitModule(): HubModule<GitConfig> {
  const credentials = new GitCredentials();
  async function protectedBranches(ctx: Context, origin: string, owner: string, repo: string): Promise<Set<string>> {
    const branches = new Set(["master", "main", ...ctx.config.protectedBranches]);
    const gitea = ctx.config.gitea.find((server) => new URL(server.url).host === new URL(origin).host);
    if (gitea) {
      const branch = await credentials.defaultBranch(gitea, owner, repo);
      if (branch) branches.add(branch);
    }
    return branches;
  }

  async function git(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
    let refs: PushRef[] = [];
    let target: string | undefined;
    let pushRecorded = false;
    let source: Readable | undefined;
    const pushAudit = (result: "ok" | "blocked" | "error") => {
      pushRecorded = true;
      ctx.audit({ action: "git.push", target, outcome: result === "ok" ? "ok" : "error", detail: { refs: refs.map((ref) => ({ ...ref, result })) } });
    };
    const deny = (status: number, message: string) => {
      ctx.audit({ action: "git.denied", target, outcome: "error", detail: { status }, error: message });
      text(req, res, status, message);
    };
    try {
      const url = requestUrl(req);
      const parts = pathParts(url.pathname);
      const host = parts[1];
      const configured = ctx.config.hosts.find((entry) => entry.host === host);
      if (!configured) return deny(404, "unknown Git host");
      const info = parts.at(-2) === "info" && parts.at(-1) === "refs";
      const suffix = parts.at(-1);
      const suffixLength = info ? 2 : 1;
      const owner = parts.at(-suffixLength - 2);
      const repo = parts.at(-suffixLength - 1)?.replace(/\.git$/i, "");
      if (parts.length < suffixLength + 4 || !owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return deny(404, "invalid Git repository path");
      const repository = `${owner}/${repo}`.toLowerCase();
      target = `${host}/${repository}`;
      if (!repoAllowed(ctx.config, repository)) return deny(403, "repository not allowed by T3 Manager");
      if (info ? req.method !== "GET" || !["git-upload-pack", "git-receive-pack"].includes(url.searchParams.get("service") ?? "") : req.method !== "POST" || !["git-upload-pack", "git-receive-pack"].includes(suffix ?? "")) {
        return deny(405, "unsupported Git smart-HTTP request");
      }
      const headers = upstreamHeaders(req, await credentials.authorization(configured));
      source = req;
      if (!info && suffix === "git-receive-pack") {
        source = decodedBody(req);
        const parsed = await receiveCommands(source);
        refs = parsed.refs;
        const protectedRefs = new Set([...(await protectedBranches(ctx, `${configured.scheme}://${configured.host}`, owner, repo))].map((branch) => `refs/heads/${branch}`));
        if (refs.some(({ ref }) => protectedRefs.has(ref))) {
          source.resume();
          pushAudit("blocked");
          ctx.audit({ action: "git.denied", target, outcome: "error", error: "protected branch", detail: { refs: refs.map(({ ref }) => ref) } });
          res.writeHead(200, { "Content-Type": "application/x-git-receive-pack-result", "Cache-Control": "no-cache" });
          res.end(refusedPush(refs, protectedRefs, parsed.capabilities.has("side-band-64k")));
          return;
        }
        source = parsed.body;
        delete headers["content-encoding"];
        delete headers["content-length"];
      }
      const status = await forward(req, res, brokerTarget(`${configured.scheme}://${configured.host}`, url, "git"), headers, source);
      if (refs.length) pushAudit(status >= 200 && status < 300 ? "ok" : "error");
    } catch (error) {
      source?.resume();
      if (refs.length && !pushRecorded) pushAudit("error");
      if (!res.headersSent) text(req, res, error instanceof RequestError ? error.status : 502, error instanceof RequestError ? error.message : "Git upstream unavailable");
      else res.destroy();
    }
  }

  async function gitea(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    let apiPath = "";
    let source: Readable | undefined;
    let recorded = false;
    const audit = (status: number) => {
      if (recorded || method === "GET") return;
      recorded = true;
      ctx.audit({ action: `gitea.${method}`, target: apiPath, outcome: status < 400 ? "ok" : "error", detail: { status } });
    };
    const deny = (status: number, reason: string) => {
      audit(status);
      ctx.audit({ action: "gitea.denied", target: apiPath, outcome: "error", error: reason, detail: { status } });
      text(req, res, status, reason);
    };
    try {
      const url = requestUrl(req);
      const parts = pathParts(url.pathname);
      const server = ctx.config.gitea.find((entry) => entry.id === parts[1]);
      apiPath = `/${parts.slice(4).join("/")}`;
      if (!server || parts[2] !== "api" || parts[3] !== "v1") return deny(404, "unknown Gitea API");
      const lower = apiPath.toLowerCase();
      if (/^\/admin(?:\/|$)/.test(lower) || /^\/users\/[^/]+\/tokens(?:\/|$)/.test(lower) || /^\/user\/(?:keys|gpg_keys)(?:\/|$)/.test(lower)) return deny(403, "Gitea operation not available from environments");
      const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(apiPath);
      const headers = upstreamHeaders(req, `token ${server.token}`);
      source = req;
      if (repoMatch) {
        const owner = repoMatch[1]!;
        const repo = repoMatch[2]!;
        const tail = (repoMatch[3] ?? "").toLowerCase();
        if (!repoAllowed(ctx.config, `${owner}/${repo}`.toLowerCase())) return deny(403, "repository not allowed by T3 Manager");
        if (/^\/(?:branch_protections|keys|hooks|collaborators)(?:\/|$)/.test(tail) ||
          (method === "POST" && /^\/pulls\/\d+\/merge\/?$/.test(tail)) ||
          // Editing the repository itself can change its default branch (and so which branch is protected), archive it or change who sees it.
          ((method === "DELETE" || method === "PATCH") && (!tail || tail === "/")) ||
          (method === "POST" && /^\/transfer\/?$/.test(tail))) return deny(403, "Gitea operation not available from environments");
        const protectedSetFor = async () => {
          const defaultBranch = await credentials.defaultBranch(server, owner, repo);
          return { defaultBranch, set: new Set(["master", "main", ...ctx.config.protectedBranches, ...(defaultBranch ? [defaultBranch] : [])]) };
        };
        // Deleting or renaming a protected branch is as bad as pushing to it.
        const branchMatch = /^\/branches\/([^/]+)\/?$/.exec(repoMatch[3] ?? "");
        if (branchMatch && (method === "DELETE" || method === "PATCH") && (await protectedSetFor()).set.has(branchMatch[1]!)) {
          return deny(403, "blocked by T3 Manager: protected branches cannot be deleted or renamed");
        }
        // Every API endpoint that commits to a branch named in its JSON body (contents, diffpatch, merge-upstream).
        if ((["PUT", "POST", "DELETE"].includes(method) && /^\/contents(?:\/|$)/.test(tail)) || (method === "POST" && /^\/(?:diffpatch|merge-upstream)\/?$/.test(tail))) {
          source = decodedBody(req);
          const bytes = await readJsonBody(source);
          let body: { branch?: unknown; new_branch?: unknown };
          try {
            body = JSON.parse(bytes.toString("utf8")) as { branch?: unknown; new_branch?: unknown };
            if (!body || typeof body !== "object" || Array.isArray(body) || (body.branch !== undefined && typeof body.branch !== "string") || (body.new_branch !== undefined && typeof body.new_branch !== "string")) throw new Error();
          } catch { throw new RequestError(400, "invalid JSON body"); }
          const { defaultBranch, set: protectedSet } = await protectedSetFor();
          // Gitea commits to new_branch (created from branch) when it is set.
          const branch = (body.new_branch as string | undefined) || (body.branch as string | undefined) || defaultBranch;
          if (!branch || protectedSet.has(branch)) return deny(403, "blocked by T3 Manager: write to a branch and open a pull request");
          source = Readable.from([bytes]);
          delete headers["content-encoding"];
          headers["content-length"] = bytes.length;
        }
      }
      audit(await forward(req, res, brokerTarget(server.url, url, "gitea"), headers, source));
    } catch (error) {
      source?.resume();
      const status = error instanceof RequestError ? error.status : 502;
      audit(status);
      if (!res.headersSent) text(req, res, status, error instanceof RequestError ? error.message : "Gitea upstream unavailable");
      else res.destroy();
    }
  }

  return defineModule({
    id: "git", title: "Git", configSchema: gitConfigSchema, applyScope: applyGitScope,
    agentRaw: [
      { prefix: "/git", handle: (ctx, req, res) => git(ctx, req, res) },
      { prefix: "/gitea", handle: (ctx, req, res) => gitea(ctx, req, res) },
    ],
  });
}
