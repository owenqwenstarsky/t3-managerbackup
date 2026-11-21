import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { isPool } from "../workers.js";
import { REVIEW_BOT_LIMITS, REVIEW_EFFORTS } from "../reviewbot.js";
import { envs, HttpError } from "../envs.js";
import { settings } from "../settings.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, reviewRunner } = deps;
  const r = defineRoutes(api);
  r.get("/review-bot", allow("admin"), (c) => c.json({ reviewBot: settings.raw.reviewBot }));

  r.put("/review-bot", allow("admin"), async (c) => {
    const L = REVIEW_BOT_LIMITS;
    const range = ([lo, hi]: readonly [number, number]) => z.number().int().min(lo).max(hi);
    const input = await body(
      c,
      z.object({
        enabled: z.boolean().optional(),
        env: z.string().trim().max(63).optional(),
        name: z.string().trim().min(1, "Give the bot a name").max(L.name).optional(),
        model: z
          .object({
            provider: z.string().trim().min(1, "Pick a provider").max(100),
            model: z.string().trim().min(1, "Name the model").max(200),
            effort: z.enum(REVIEW_EFFORTS),
            fastMode: z.boolean(),
          })
          .optional(),
        instructions: z.string().max(L.instructions).optional(),
        boards: z.array(z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, "Board keys look like T3M")).max(L.boards).optional(),
        maxRounds: range(L.maxRounds).optional(),
        debounceSeconds: range(L.debounceSeconds).optional(),
        turnTimeoutMinutes: range(L.turnTimeoutMinutes).optional(),
        stopAfterRejections: range(L.stopAfterRejections).optional(),
        waitForCi: z.boolean().optional(),
        postPrReview: z.boolean().optional(),
        profiles: z
          .record(
            z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, "Board keys look like T3M"),
            z.object({
              instructions: z.string().max(L.instructions).optional(),
              model: z
                .object({
                  provider: z.string().trim().min(1).max(100),
                  model: z.string().trim().min(1).max(200),
                  effort: z.enum(REVIEW_EFFORTS),
                  fastMode: z.boolean(),
                })
                .optional(),
            }),
          )
          .optional(),
      }),
    );
    const cur = settings.raw.reviewBot;
    const env = input.env ?? cur.env;
    if (env && env !== cur.env && !isPool(env) && !(await envs.list()).some((e) => e.name === env)) throw new HttpError(400, `No environment named ${env}`);
    const enabled = input.enabled ?? cur.enabled;
    if (enabled && !env) throw new HttpError(400, "Pick the environment review threads run in first");
    await settings.update({
      reviewBot: {
        ...cur,
        ...input,
        enabled,
        env,
        boards: input.boards ? [...new Set(input.boards)] : cur.boards,
      },
    });
    if (enabled) reviewRunner.kick();
    return c.json({ reviewBot: settings.raw.reviewBot });
  });

}
