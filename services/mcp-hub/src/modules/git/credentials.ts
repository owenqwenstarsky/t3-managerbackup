import { createSign } from "node:crypto";
import type { GitHost, GiteaServer } from "./config.js";

/** Per-module cache: dropping a module drops its credentials and branch metadata. */
export class GitCredentials {
  private tokens = new Map<string, { token: string; until: number }>();
  private pending = new Map<string, Promise<string>>();
  private branches = new Map<string, { branch: string | undefined; until: number }>();

  async authorization(host: GitHost): Promise<string> {
    const auth = host.auth;
    const token = auth.kind === "token" ? auth.token : await this.appToken(auth);
    const username = auth.kind === "token" ? auth.username ?? "x-access-token" : "x-access-token";
    return `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`;
  }

  private async appToken(auth: Extract<GitHost["auth"], { kind: "github-app" }>): Promise<string> {
    const key = JSON.stringify(auth);
    const cached = this.tokens.get(key);
    if (cached && cached.until > Date.now()) return cached.token;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const mint = async () => {
      const now = Date.now();
      const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({ iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 540, iss: auth.appId })).toString("base64url");
      const unsigned = `${header}.${payload}`;
      const signature = createSign("RSA-SHA256").update(unsigned).sign(auth.privateKey, "base64url");
      const response = await fetch(`${(auth.apiUrl ?? "https://api.github.com").replace(/\/+$/, "")}/app/installations/${auth.installationId}/access_tokens`, {
        method: "POST", headers: { Authorization: `Bearer ${unsigned}.${signature}`, Accept: "application/vnd.github+json", "User-Agent": "t3m-mcp-hub" },
        signal: AbortSignal.timeout(15_000), redirect: "error",
      });
      if (!response.ok) throw new Error("GitHub App token request failed");
      const data = await response.json() as { token?: unknown; expires_at?: unknown };
      const expiry = typeof data.expires_at === "string" ? Date.parse(data.expires_at) : NaN;
      if (typeof data.token !== "string" || !data.token || !Number.isFinite(expiry) || expiry <= now) throw new Error("invalid GitHub App token response");
      this.tokens.set(key, { token: data.token, until: Math.min(now + 50 * 60_000, expiry - 10 * 60_000) });
      return data.token;
    };
    const promise = mint();
    this.pending.set(key, promise);
    try { return await promise; } finally { this.pending.delete(key); }
  }

  async defaultBranch(server: GiteaServer, owner: string, repo: string): Promise<string | undefined> {
    const key = `${server.url}\0${server.token}\0${owner}/${repo}`;
    const cached = this.branches.get(key);
    if (cached && cached.until > Date.now()) return cached.branch;
    let branch: string | undefined;
    try {
      const response = await fetch(`${server.url}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        headers: { Authorization: `token ${server.token}` }, signal: AbortSignal.timeout(10_000), redirect: "error",
      });
      if (response.ok) {
        const data = await response.json() as { default_branch?: unknown };
        if (typeof data.default_branch === "string" && data.default_branch) branch = data.default_branch;
      }
    } catch { /* Failed lookups leave master/main protected. */ }
    this.branches.set(key, { branch, until: Date.now() + 5 * 60_000 });
    return branch;
  }
}
