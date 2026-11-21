import { Hono, type Context } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { HttpError } from "../envs.js";
import { normalizeGitHost, validateGitToken, validateGitUsername } from "../git.js";
import { audit } from "../users.js";
import { db } from "../db.js";
import { settings } from "../settings.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, syncGit, checkOrThrow } = deps;
  const gitReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncGit() });

  const authorTemplate = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "No line breaks");

  const r = defineRoutes(api);
  r.post("/git/credentials", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({ host: z.string(), token: z.string(), username: z.string().optional(), allowHttp: z.boolean().optional() }),
    );
    const parsed = normalizeGitHost(input.host);
    if ("error" in parsed) throw new HttpError(400, parsed.error);
    const token = input.token.trim();
    const username = input.username?.trim() ?? "";
    checkOrThrow(validateGitToken(token));
    checkOrThrow(validateGitUsername(username));
    if (settings.raw.gitCredentials.some((g) => g.host === parsed.host)) {
      throw new HttpError(409, `${parsed.host} already has a token. Change it instead.`);
    }
    await settings.update({
      gitCredentials: [
        ...settings.raw.gitCredentials,
        {
          host: parsed.host,
          token,
          username: username || undefined,
          // An http:// address means the server only speaks plain HTTP.
          allowHttp: input.allowHttp ?? parsed.scheme === "http",
          updatedAt: Date.now(),
        },
      ],
    });
    await audit(db(),c.get("user").id,"git.credential.set",parsed.host,null);
    return gitReply(c);
  });

  r.put("/git/credentials/:host", allow("admin"), async (c) => {
    const host = c.req.param("host").toLowerCase();
    // username: omitted keeps the current one, "" goes back to the default for the host.
    // token: omitted keeps the current one (to change only the username or HTTP setting).
    const input = await body(
      c,
      z.object({ token: z.string().optional(), username: z.string().optional(), allowHttp: z.boolean().optional() }),
    );
    const existing = settings.raw.gitCredentials.find((g) => g.host === host);
    if (!existing) throw new HttpError(404, `No token is set for ${host}`);
    const token = input.token?.trim() || existing.token;
    checkOrThrow(validateGitToken(token));
    const username = input.username === undefined ? existing.username : input.username.trim() || undefined;
    checkOrThrow(validateGitUsername(username ?? ""));
    await settings.update({
      gitCredentials: settings.raw.gitCredentials.map((g) =>
        g.host === host ? { host, token, username, allowHttp: input.allowHttp ?? g.allowHttp, updatedAt: Date.now() } : g,
      ),
    });
    await audit(db(),c.get("user").id,"git.credential.set",host,null);
    return gitReply(c);
  });

  r.delete("/git/credentials/:host", allow("admin"), async (c) => {
    const host = c.req.param("host").toLowerCase();
    if (!settings.raw.gitCredentials.some((g) => g.host === host)) throw new HttpError(404, `No token is set for ${host}`);
    await settings.update({ gitCredentials: settings.raw.gitCredentials.filter((g) => g.host !== host) });
    await audit(db(),c.get("user").id,"git.credential.remove",host,null);
    return gitReply(c);
  });

  r.put("/git/author", allow("admin"), async (c) => {
    const input = await body(
      c,
      z.object({ enabled: z.boolean(), name: authorTemplate, email: authorTemplate.refine((v) => !/[<>\s]/.test(v), "No spaces or angle brackets") }),
    );
    await settings.update({ gitAuthor: input });
    return gitReply(c);
  });

  r.post("/git/sync", allow("admin"), gitReply);

}
