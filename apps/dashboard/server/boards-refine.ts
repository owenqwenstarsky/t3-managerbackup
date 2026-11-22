import { allow, defineRoutes } from "./http/policy.js";
/**
 * Refine a card's description with the small model (smallmodel.ts): mounted into
 * /api/boards and the desktop API. It only answers with the refined text; the
 * person compares it with the current one and saves it through the normal
 * versioned card edit, so nothing changes without them.
 */
import type { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "./auth.js";
import { cleanRefined, REFINE_SYSTEM, refinePrompt } from "./boardprompts.js";
import type { BoardRoutes, BoardStore } from "./boards.js";
import { HttpError } from "./httperror.js";
import { BOARD_LIMITS } from "./shared/boards.js";
import type { SmallModel } from "./smallmodel.js";

/** What the refine route answers. */
export interface RefineResult {
  body: string;
  /** The model that wrote it. */
  model: string;
}

const refineSchema = z.object({
  /** A draft being edited; without it, the card's saved description. */
  body: z.string().max(BOARD_LIMITS.body).optional(),
});

/** `small` is read per request, so the routes can be mounted before it's set up. */
export function refineRoutes(small: () => SmallModel): BoardRoutes {
  return (api: Hono<AuthEnv>, store: BoardStore) => {
    defineRoutes(api).post("/items/:id/refine", allow("user"), async (c) => {
      const raw = await c.req.json().catch(() => ({}));
      const parsed = refineSchema.safeParse(raw ?? {});
      if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
      const item = await store.getItem(c.req.param("id"));
      const text = (parsed.data.body ?? item.body).trim();
      if (!text) throw new HttpError(400, "There's no description to refine yet");
      const { text: answer, model } = await small().complete({
        userId: c.get("user").id,
        system: REFINE_SYSTEM,
        user: refinePrompt({ ref: item.ref, title: item.title, body: text }),
        // Room for a description a bit longer than the original, within the card limit.
        maxTokens: Math.min(16_000, Math.max(1024, Math.ceil(text.length / 2))),
        signal: c.req.raw.signal,
      });
      const body = cleanRefined(answer).slice(0, BOARD_LIMITS.body);
      if (!body) throw new HttpError(502, `The small model (${model}) gave an empty answer. Try again.`);
      return c.json({ body, model } satisfies RefineResult);
    });
  };
}
