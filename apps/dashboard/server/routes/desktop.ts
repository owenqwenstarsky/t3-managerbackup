import { Hono } from "hono";
import { type AuthEnv } from "../auth.js";
import { createDesktopApi } from "../desktopauth.js";
import { desktopShareRoutes } from "../shares.js";
import { reviewRoutes } from "../boardreview.js";
import { boardExtraRoutes } from "../boards-extra.js";
import { refineRoutes } from "../boards-refine.js";
import { desktopBoardRoutes } from "../boards-ui.js";
import { desktopLockRoutes } from "../locks.js";
import { defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(app: Hono<AuthEnv>, deps: AppRuntime) {
  const { smallModel, desktopDeps, desktopAuth, boardExtraDeps, reviewRunner } = deps;
  app.route("/api/desktop", desktopAuth.tokenApi);
  // Card dependencies, archive and transcripts (boards-extra.ts), for the cookie and desktop APIs.

  app.route(
    "/api/desktop/v1",
    createDesktopApi(desktopDeps, [
      // Resolved per request: the review runner and the board extras are set up further down.
      desktopBoardRoutes(undefined, undefined, [reviewRoutes(() => reviewRunner), boardExtraRoutes(boardExtraDeps), refineRoutes(() => smallModel)]),
      desktopShareRoutes(),
      desktopLockRoutes(),
    ]),
  );
  // T3 Code reads these as a CLIProxyAPI "usage limit source"; see envlimits.ts.

}
