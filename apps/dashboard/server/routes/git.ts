import { createPrivateKey } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth.js";
import { envs, HttpError } from "../envs.js";
import { normalizeGitHost, validateGitToken, validateGitUsername, validRepoGlobs, type GitCredential } from "../git.js";
import { audit } from "../users.js";
import { db } from "../db.js";
import { settings } from "../settings.js";
import { allow, defineRoutes } from "../http/policy.js";
import type { AppRuntime } from "../runtime/context.js";

export function validateGithubApp(input: { appId: string; installationId: string; privateKey: string; apiUrl?: string }): string | null {
  if (!/^\d+$/.test(input.appId) || !/^\d+$/.test(input.installationId)) return "App and installation IDs must be numbers";
  if (input.privateKey.length > 32768 || !/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(input.privateKey)) return "Enter a PEM private key";
  try { if (createPrivateKey(input.privateKey).asymmetricKeyType !== "rsa") return "The app needs an RSA private key"; }
  catch { return "The PEM private key is invalid"; }
  if (input.apiUrl) {
    try {
      const u = new URL(input.apiUrl);
      if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return "API URL must be HTTPS without credentials, query or fragment";
    } catch { return "Invalid API URL"; }
  }
  return null;
}

const credentialSchema = z.object({
  host: z.string().optional(), kind: z.enum(["token", "github-app"]).optional(),
  token: z.string().optional(), username: z.string().optional(), allowHttp: z.boolean().optional(),
  appId: z.string().optional(), installationId: z.string().optional(), privateKey: z.string().optional(), apiUrl: z.string().optional(),
});

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, syncGit, checkOrThrow } = deps;
  const gitReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncGit() });
  const r = defineRoutes(api);
  const globs = z.array(z.string()).refine(validRepoGlobs, "Use lowercase owner/repo, owner/* or * repository patterns");
  const accessSchema = z.object({ defaultAllow: globs, users: z.record(z.uuid(), globs) });
  r.get("/git/access", allow("admin"), (c) => c.json(settings.raw.gitAccess));
  r.put("/git/access", allow("admin"), async (c) => {
    const input = await body(c, accessSchema);
    const match = c.req.header("If-Match");
    if (match !== undefined && !/^\d+$/.test(match)) throw new HttpError(400, "If-Match must be a settings version");
    await settings.update("gitAccess", { gitAccess: input }, { actor: c.get("user").id, ...(match === undefined ? {} : { expectVersion: Number(match) }) });
    let hubError: string | undefined;
    try { await envs.pushHubState(); } catch (error) { hubError = (error as Error).message; }
    return c.json({ ...settings.raw.gitAccess, ...(hubError ? { hubError } : {}) });
  });

  function credential(input: z.infer<typeof credentialSchema>, host: string, existing?: GitCredential): GitCredential {
    const kind = input.kind ?? existing?.kind ?? "token";
    const base = { host, allowHttp: input.allowHttp ?? existing?.allowHttp ?? false, updatedAt: Date.now() };
    if (kind === "github-app") {
      const old = existing?.kind === "github-app" ? existing : undefined;
      const app = { appId: input.appId ?? old?.appId ?? "", installationId: input.installationId ?? old?.installationId ?? "", privateKey: input.privateKey?.trim() || old?.privateKey || "", apiUrl: input.apiUrl === undefined ? old?.apiUrl : input.apiUrl.trim() || undefined };
      checkOrThrow(validateGithubApp(app));
      return { ...base, kind, ...app };
    }
    const old = existing?.kind !== "github-app" ? existing : undefined;
    const token = input.token?.trim() || old?.token || "";
    const username = input.username === undefined ? old?.username : input.username.trim() || undefined;
    checkOrThrow(validateGitToken(token)); checkOrThrow(validateGitUsername(username ?? ""));
    return { ...base, kind, token, username };
  }

  r.post("/git/credentials", allow("admin"), async (c) => {
    const input = await body(c, credentialSchema.extend({ host: z.string() }));
    const parsed = normalizeGitHost(input.host);
    if ("error" in parsed) throw new HttpError(400, parsed.error);
    if (settings.raw.gitCredentials.some((g) => g.host === parsed.host)) throw new HttpError(409, `${parsed.host} already has a credential. Change it instead.`);
    const saved = credential({ ...input, allowHttp: input.allowHttp ?? parsed.scheme === "http" }, parsed.host);
    await settings.update({ gitCredentials: [...settings.raw.gitCredentials, saved] });
    await audit(db(), c.get("user").id, "git.credential.set", parsed.host, null);
    return gitReply(c);
  });
  r.put("/git/credentials/:host", allow("admin"), async (c) => {
    const host = c.req.param("host").toLowerCase();
    const input = await body(c, credentialSchema.omit({ host: true }));
    const existing = settings.raw.gitCredentials.find((g) => g.host === host);
    if (!existing) throw new HttpError(404, `No credential is set for ${host}`);
    const saved = credential(input, host, existing);
    await settings.update({ gitCredentials: settings.raw.gitCredentials.map((g) => g.host === host ? saved : g) });
    await audit(db(), c.get("user").id, "git.credential.set", host, null);
    return gitReply(c);
  });
  r.delete("/git/credentials/:host", allow("admin"), async (c) => {
    const host = c.req.param("host").toLowerCase();
    if (!settings.raw.gitCredentials.some((g) => g.host === host)) throw new HttpError(404, `No credential is set for ${host}`);
    await settings.update({ gitCredentials: settings.raw.gitCredentials.filter((g) => g.host !== host) });
    await audit(db(), c.get("user").id, "git.credential.remove", host, null);
    return gitReply(c);
  });
  const authorTemplate = z.string().trim().min(1).max(200).refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "No line breaks");
  r.put("/git/author", allow("admin"), async (c) => {
    const input = await body(c, z.object({ enabled: z.boolean(), name: authorTemplate, email: authorTemplate.refine((v) => !/[<>\s]/.test(v), "No spaces or angle brackets") }));
    await settings.update({ gitAuthor: input }); return gitReply(c);
  });
  r.post("/git/sync", allow("admin"), gitReply);
}
