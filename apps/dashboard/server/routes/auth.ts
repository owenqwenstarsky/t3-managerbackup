import { Hono, type Context } from "hono";
import { z } from "zod";
import { clearSessionCookie, currentUser, csrfCheck, clientIp, sessionToken, setSessionCookie, type AuthEnv } from "../auth.js";
import { db, dbState } from "../db.js";
import { needsSetup, setupKind, setupVerified } from "../setup.js";
import { audit, directory, selfUser, sessions, users } from "../users.js";
import { HttpError } from "../envs.js";
import { type SessionInfo } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(app: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, throttle, BUSY, signInBodyLimit, sessionInfoFor } = deps;
  async function sessionInfo(c: Context): Promise<SessionInfo> {
    const db = dbState();
    if (db.state === "connecting") return { state: "db-unavailable", error: "Still connecting to the database…" };
    if (db.state === "unavailable") return { state: "db-unavailable", error: db.error };
    await directory.ensureLoaded();
    // An admin may have been created from the command line (cli.ts reset-admin).
    if (needsSetup()) await refreshDirectorySoon();
    if (needsSetup()) return { state: "setup", kind: setupKind(), verified: setupVerified(c) };
    const user = await currentUser(c);
    if (!user) return { state: "signed-out" };
    return { state: "signed-in", user: selfUser(user.row, directory.envsOf(user.id)) };
  }

  let lastDirectoryRefresh = 0;

  async function refreshDirectorySoon(): Promise<void> {
    if (Date.now() - lastDirectoryRefresh < 5000) return;
    lastDirectoryRefresh = Date.now();
    await directory.refresh().catch(() => undefined);
  }

  const r = defineRoutes(app);
  r.get("/api/session", allow("public"), async (c) => c.json(await sessionInfo(c)));

  r.post("/api/login", allow("public"), signInBodyLimit, async (c) => {
    const csrf = csrfCheck(c);
    if (csrf) return csrf;
    if (dbState().state !== "ready") throw new HttpError(503, "The database isn't available yet");
    await directory.ensureLoaded();
    if (needsSetup()) throw new HttpError(409, "Finish setting up T3 Manager first");
    const { username, password } = await body(c, z.object({ username: z.string().max(100), password: z.string().max(500) }));
    const keys = { user: username.trim().toLowerCase(), ip: clientIp(c) };
    const wait = throttle.wait(keys);
    if (wait > 0) {
      c.header("Retry-After", String(Math.ceil(wait / 1000)));
      return c.json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)} s.` }, 429);
    }
    if (!throttle.begin(keys)) return c.json({ error: BUSY }, 429);
    try {
      const user = await users.authenticate(username, password);
      if (!user) {
        throttle.fail(keys);
        await audit(db(), null, "auth.login_failed", null, { username: keys.user, ip: keys.ip });
        await new Promise((r) => setTimeout(r, 600));
        return c.json({ error: "Wrong username or password" }, 401);
      }
      throttle.succeed(keys);
      const { token } = await sessions.create(user.id, c.req.header("user-agent"), user.password_hash);
      await audit(db(), user.id, "auth.login", user.id, { username: user.username, ip: keys.ip });
      setSessionCookie(c, token);
      return c.json(await sessionInfoFor(user.id));
    } finally {
      throttle.end(keys);
    }
  });

  r.post("/api/logout", allow("public"), async (c) => {
    const csrf = csrfCheck(c);
    if (csrf) return csrf;
    const token = sessionToken(c);
    if (token) {
      if (dbState().state !== "ready") throw new HttpError(503, "The database isn't available yet");
      await sessions.remove(token).catch(() => { throw new HttpError(503, "Could not revoke the session. Try signing out again"); });
    }
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

}
