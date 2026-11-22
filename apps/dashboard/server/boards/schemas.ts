import { z } from "zod";
import { HttpError } from "../httperror.js";
import { BOARD_LIMITS, DEFAULT_AUTOMATION, PRIORITIES, STATUS_CATEGORIES, isBoardKey } from "../shared/boards.js";
import { COLORS } from "./rows.js";

// --- input schemas --------------------------------------------------------------

export const color = z.enum(COLORS);
export const uniqueNames = (names: string[]) => new Set(names.map((n) => n.trim().toLowerCase())).size === names.length;
export const title = z.string().trim().min(1, "Give it a title").max(BOARD_LIMITS.title);
export const labels = z
  .array(z.string().trim().min(1).max(BOARD_LIMITS.label))
  .max(BOARD_LIMITS.labels)
  .transform((l) => [...new Set(l)]);
export const repo = z
  .string()
  .trim()
  .max(300)
  .transform((s) => s || null)
  .nullable();
export const customValue = z.union([z.string().max(BOARD_LIMITS.textValue), z.number().finite(), z.null()]);

export const boardCreateSchema = z.object({
  key: z.string().trim().transform((s) => s.toUpperCase()).refine(isBoardKey, "The key is 2–10 capitals and digits, starting with a letter"),
  title: title,
  description: z.string().max(2000).optional(),
});
/** A thread's model (ThreadModel). Provider and model ids reach T3 Code, so they stay plain. */
export const threadModelSchema = z.object({
  provider: z.string().trim().min(1, "Pick a provider").max(200).regex(/^[A-Za-z0-9._:/@-]+$/, "The provider id has characters it can't have"),
  model: z.string().trim().min(1, "Pick a model").max(200).regex(/^[A-Za-z0-9._:/@\[\]+-]+$/, "The model id has characters it can't have"),
  effort: z.string().trim().max(40).regex(/^[a-z0-9_-]*$/, "Unknown effort level").default(""),
  fastMode: z.boolean().default(false),
});
export const threadModelsSchema = z.object({
  plan: threadModelSchema.nullable().optional(),
  implement: threadModelSchema.nullable().optional(),
});

export const boardPatchSchema = z.object({
  title: title.optional(),
  description: z.string().max(2000).optional(),
  automation: z.object(Object.fromEntries(Object.keys(DEFAULT_AUTOMATION).map((k) => [k, z.boolean().optional()]))).optional(),
  /** New cards start with this repository; empty clears it. */
  defaultRepo: repo.optional(),
  /** Also set the (new) default repository on the board's cards that have none. */
  fillEmptyRepos: z.boolean().optional(),
  /** Default models for the board's threads; a side left out keeps its value, null clears it. */
  threadModels: threadModelsSchema.optional(),
});
export const statusesSchema = z.object({
  statuses: z
    .array(z.object({ id: z.uuid().optional(), name: z.string().trim().min(1).max(60), color, category: z.enum(STATUS_CATEGORIES) }))
    .min(1, "A board needs at least one status")
    .max(BOARD_LIMITS.statuses)
    .refine((list) => uniqueNames(list.map((s) => s.name)), "Two statuses have the same name; agents and filters pick statuses by name"),
  /** Where cards in a removed status go, by the removed status's id. Default: the first kept status of the same category. */
  moveTo: z.record(z.string(), z.uuid()).optional(),
});
export const fieldsSchema = z.object({
  fields: z
    .array(
      z.object({
        id: z.uuid().optional(),
        name: z.string().trim().min(1).max(60),
        kind: z.enum(["text", "number", "select", "date"]),
        options: z
          .array(z.object({ id: z.string().min(1).max(40).optional(), name: z.string().trim().min(1).max(60), color }))
          .max(BOARD_LIMITS.options)
          .optional()
          .refine((o) => !o || uniqueNames(o.map((x) => x.name)), "Two options of a field have the same name"),
      }),
    )
    .max(BOARD_LIMITS.fields)
    .refine((list) => uniqueNames(list.map((f) => f.name)), "Two fields have the same name; agents set fields by name"),
});
export const itemCreateSchema = z.object({
  title,
  body: z.string().max(BOARD_LIMITS.body).optional(),
  statusId: z.uuid().optional(),
  assigneeId: z.uuid().nullable().optional(),
  priority: z.enum(PRIORITIES).optional(),
  labels: labels.optional(),
  repo: repo.optional(),
  custom: z.record(z.string(), customValue).optional(),
  /** Put it at the top of its column instead of the bottom. */
  top: z.boolean().optional(),
});
export const itemPatchSchema = z.object({
  contentVersion: z.number().int().nonnegative().optional(),
  version: z.number().int().positive().optional(),
  title: title.optional(),
  body: z.string().max(BOARD_LIMITS.body).optional(),
  statusId: z.uuid().optional(),
  assigneeId: z.uuid().nullable().optional(),
  priority: z.enum(PRIORITIES).optional(),
  labels: labels.optional(),
  repo: repo.optional(),
  custom: z.record(z.string(), customValue).optional(),
  move: z.object({ afterId: z.uuid().nullable().optional(), beforeId: z.uuid().nullable().optional() }).optional(),
});
export const commentSchema = z.object({ body: z.string().trim().min(1, "Write something").max(BOARD_LIMITS.comment) });
export const linkSchema = z.object({ url: z.string().trim().min(1).max(500) });

export function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => i.message).join("; "));
  return r.data;
}

