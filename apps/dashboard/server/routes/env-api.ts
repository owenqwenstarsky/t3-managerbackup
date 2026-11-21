import { Hono } from "hono";
import { type AuthEnv } from "../auth.js";
import { dbState } from "../db.js";
import { directory } from "../users.js";
import { usageFor } from "../limits.js";
import { createEnvLimitsApi } from "../envlimits.js";
import { createEnvSharesApi } from "../shares.js";
import { createEnvBoardsApi } from "../boards-env.js";
import { agentRoutes } from "../boards-agent.js";
import { viewRoutes } from "../boards-ui.js";
import { createEnvLocksApi } from "../locks.js";
import { proxy } from "../proxy.js";
import { settings } from "../settings.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(envApp: Hono<AuthEnv>, deps: AppRuntime) {

  envApp.route(
    "/api/env/cliproxy",
    createEnvLimitsApi({
      envKeys: () => Object.entries(settings.raw.envs).flatMap(([env, r]) => (r.proxyKey ? [{ env, key: r.proxyKey }] : [])),
      limits: () => proxy.limits(),
      accounts: () => proxy.accounts(),
      consumeResetCredit: (id) => proxy.consumeResetCredit(id),
      resetCooldown: (index) => proxy.resetCooldown(index),
      planFor: async (env) => {
        const owner = dbState().state === "ready" ? directory.ownerOf(env) : undefined;
        if (!owner) return null;
        const [u] = await usageFor([owner.id]);
        return u && !u.unlimited ? u : null;
      },
    }),
  );
  /** Runs a script as dev in an environment (the code map and review bot runners use it). */

  envApp.route("/api/env/shares", createEnvSharesApi());
  // T3 Code reports the threads linked to board cards here, its agents use the board tools, and its
  // board view reads. The environment's key never acts as its owner: people change cards from T3 Code
  // through /api/desktop/v1/boards with their own sign-in.

  envApp.route("/api/env/boards", createEnvBoardsApi({}, [agentRoutes, viewRoutes]));

  envApp.route("/api/env/locks", createEnvLocksApi());

}
