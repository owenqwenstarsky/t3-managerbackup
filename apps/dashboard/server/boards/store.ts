import { randomUUID } from "node:crypto";
import { z } from "zod";
import { decide, type AutoEvent } from "../boardauto.js";
import { fetchGiteaLink, parseGiteaLink } from "../boardgitea.js";
import { type Queryable } from "../db.js";
import { HttpError } from "../httperror.js";
import { BOARD_LIMITS, DEFAULT_AUTOMATION, itemRef, rankBetween, reviewBotFor, threadModelsOf, type Activity, type ActivityKind, type BoardDetail, type BoardField, type BoardItem, type BoardItemDetail, type BoardSummary, type CustomValue, type ItemPatch, type LinkState, type PlanState, type StatusCategory, type ThreadModels } from "../shared/boards.js";
import { audit } from "../users.js";
import { BoardDeps, ActorInput, DEFAULT_STATUSES, BoardRow, StatusRow, FieldRow, ItemRow, LinkRow, ReviewRow, toReview, ActivityRow, RANK_ORDER, iso, CONTENT_COLUMNS, ITEM_COLUMNS, toStatus, toField, toItem, openBlockers, depsOf, automationOf } from "./rows.js";
import { boardCreateSchema, boardPatchSchema, statusesSchema, fieldsSchema, itemCreateSchema } from "./schemas.js";

// --- the store ---------------------------------------------------------------------

/** Plan states that belong to the card's current thread, which a new or removed thread takes with it. */
export const THREAD_PLAN_STATES = new Set<PlanState>(["planning", "ready", "revising"]);
/** Clears a plan that lived in a thread that is no longer the card's. */
export const RESET_PLAN = { plan_state: "none", plan_md: null, plan_version: 0, plan_source_id: null, plan_body_hash: null } as const;

export class ConflictError extends HttpError {
  constructor(readonly item: BoardItem) {
    super(409, `Someone else changed ${item.ref}'s title, description, repository or fields since you read it. Read the card again and make your change on top of theirs.`);
  }
}

/** Validates custom field values against the board's fields; unknown fields are dropped. */
export function cleanCustom(fields: (Pick<BoardField, "id" | "kind" | "options"> & { name?: string })[], input: Record<string, CustomValue>): Record<string, CustomValue> {
  const out: Record<string, CustomValue> = {};
  for (const [id, v] of Object.entries(input)) {
    const f = fields.find((x) => x.id === id);
    if (!f) continue;
    if (v === null || v === "") {
      out[id] = null;
      continue;
    }
    if (f.kind === "number") {
      const n = typeof v === "number" ? v : Number(v);
      if (!Number.isFinite(n)) throw new HttpError(400, `${f.name ?? "This field"} takes a number`);
      out[id] = n;
    } else if (f.kind === "select") {
      if (!f.options.some((o) => o.id === v)) throw new HttpError(400, `Pick one of ${f.name ?? "the field"}'s options: ${f.options.map((o) => o.name).join(", ")}`);
      out[id] = String(v);
    } else if (f.kind === "date") {
      if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new HttpError(400, `${f.name ?? "This field"} takes a date like 2026-12-31`);
      out[id] = v;
    } else {
      out[id] = String(v).slice(0, BOARD_LIMITS.textValue);
    }
  }
  return out;
}

export interface ItemChange {
  set: Partial<Record<string, unknown>>;
  activity: { kind: ActivityKind; data: Record<string, unknown> }[];
}

export function createBoardStore(deps: BoardDeps) {
  const q0 = () => deps.db();

  function actorCols(a: ActorInput): [string, string | null, string | null, string | null] {
    if (a.kind === "user") return ["user", a.userId, null, null];
    if (a.kind === "agent") return ["agent", a.userId, a.env, a.threadId ?? null];
    return ["system", null, null, null];
  }

  async function addActivity(q: Queryable, itemId: string, actor: ActorInput, kind: ActivityKind, data: Record<string, unknown>, at: number): Promise<void> {
    const [ak, uid, env, thread] = actorCols(actor);
    await q.query(
      "INSERT INTO board_activity (id, item_id, actor_kind, actor_user_id, actor_env, actor_thread_id, kind, data, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [randomUUID(), itemId, ak, uid, env, thread, kind, JSON.stringify(data), at],
    );
  }

  async function boardByKey(q: Queryable, key: string, lock = false): Promise<BoardRow> {
    const [b] = await q.query<BoardRow>(`SELECT * FROM boards WHERE key = $1${lock ? " FOR UPDATE" : ""}`, [key.toUpperCase()]);
    if (!b) throw new HttpError(404, `No board ${key}`);
    return b;
  }

  async function statusesOf(q: Queryable, boardId: string): Promise<StatusRow[]> {
    return q.query<StatusRow>("SELECT * FROM board_statuses WHERE board_id = $1 ORDER BY position", [boardId]);
  }
  async function fieldsOf(q: Queryable, boardId: string): Promise<FieldRow[]> {
    return q.query<FieldRow>("SELECT * FROM board_fields WHERE board_id = $1 ORDER BY position", [boardId]);
  }

  async function linksFor(q: Queryable, itemIds: string[]): Promise<Map<string, LinkRow[]>> {
    const out = new Map<string, LinkRow[]>();
    if (!itemIds.length) return out;
    for (const l of await q.query<LinkRow>("SELECT * FROM board_item_links WHERE item_id = ANY($1::uuid[])", [itemIds])) {
      const list = out.get(l.item_id) ?? [];
      list.push(l);
      out.set(l.item_id, list);
    }
    return out;
  }

  async function itemRow(q: Queryable, id: string, lock = false): Promise<ItemRow> {
    if (!z.uuid().safeParse(id).success) throw new HttpError(404, "No such card");
    const [r] = await q.query<ItemRow>(
      `SELECT ${ITEM_COLUMNS}, i.body, i.plan_md FROM board_items i JOIN boards b ON b.id = i.board_id WHERE i.id = $1${lock ? " FOR UPDATE OF i" : ""}`,
      [id],
    );
    if (!r) throw new HttpError(404, "No such card");
    return r;
  }

  async function itemById(q: Queryable, id: string): Promise<BoardItem> {
    const r = await itemRow(q, id);
    return toItem(r, (await linksFor(q, [id])).get(id) ?? []);
  }

  function publishItem(item: BoardItem): void {
    deps.streams.publish(item.boardId, { type: "item", item });
  }

  /** The rank for a card placed between two neighbours in a column (or at an end). */
  async function rankFor(q: Queryable, boardId: string, statusId: string, selfId: string | null, move: ItemPatch["move"] | "top" | "bottom"): Promise<string> {
    // Ranks of one board are handed out one transaction at a time, so two cards dropped into the same
    // slot at once don't get the same rank (the moving card's row lock doesn't cover its neighbours).
    await q.query("SELECT pg_advisory_xact_lock(hashtext('t3m-board-rank:' || $1::text))", [boardId]);
    const column = (
      await q.query<{ id: string; rank: string }>(`SELECT id, rank FROM board_items i WHERE i.board_id = $1 AND i.status_id = $2 ORDER BY ${RANK_ORDER}`, [boardId, statusId])
    ).filter((r) => r.id !== selfId);
    const between = (lo: string | null, hi: string | null) => {
      if (lo !== null && hi !== null && lo >= hi) return rankBetween(lo, null);
      return rankBetween(lo, hi);
    };
    if (move === "top") return between(null, column[0]?.rank ?? null);
    if (move === "bottom" || !move) return between(column.at(-1)?.rank ?? null, null);
    const ai = move.afterId ? column.findIndex((r) => r.id === move.afterId) : -1;
    const bi = move.beforeId ? column.findIndex((r) => r.id === move.beforeId) : -1;
    if (ai >= 0) return between(column[ai].rank, column[ai + 1]?.rank ?? null);
    if (bi >= 0) return between(column[bi - 1]?.rank ?? null, column[bi].rank);
    if (move.afterId === null && move.beforeId === undefined) return between(null, column[0]?.rank ?? null);
    return between(column.at(-1)?.rank ?? null, null);
  }

  /**
   * Applies one change to a locked card: bumps the version, writes activity,
   * and returns the new card (publish it after the transaction commits).
   */
  async function commitItem(q: Queryable, row: ItemRow, actor: ActorInput, change: ItemChange): Promise<BoardItem> {
    const now = deps.now();
    const content = CONTENT_COLUMNS.some((c) => c in change.set);
    const set: Record<string, unknown> = { ...change.set, version: row.version + 1, ...(content ? { content_version: (row.content_version ?? 0) + 1 } : {}), updated_at: now };
    const cols = Object.keys(set);
    await q.query(
      `UPDATE board_items SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE id = $1`,
      [row.id, ...cols.map((c) => {
        const v = set[c];
        return c === "custom" ? JSON.stringify(v) : v;
      })],
    );
    for (const a of change.activity) await addActivity(q, row.id, actor, a.kind, a.data, now);
    return itemById(q, row.id);
  }

  /** Tells `deps.onItemChange` (card watches) about a committed change. Never throws. */
  function changed(item: BoardItem, actor: ActorInput, activity: ItemChange["activity"]): void {
    if (!deps.onItemChange || !activity.length) return;
    try {
      deps.onItemChange(item, actor, activity);
    } catch (e) {
      console.error("[boards] card watch hook failed:", e);
    }
  }

  /** Runs `fn` on a locked card inside a transaction, then publishes the result. */
  async function withItem(id: string, actor: ActorInput, fn: (q: Queryable, row: ItemRow) => Promise<ItemChange | null>): Promise<BoardItem> {
    let activity: ItemChange["activity"] = [];
    const item = await q0().tx(async (q) => {
      const row = await itemRow(q, id, true);
      const change = await fn(q, row);
      if (!change) return itemById(q, id);
      activity = change.activity;
      return commitItem(q, row, actor, change);
    });
    publishItem(item);
    changed(item, actor, activity);
    return item;
  }

  async function seedStatuses(q: Queryable, boardId: string): Promise<void> {
    for (const [i, s] of DEFAULT_STATUSES.entries()) {
      await q.query("INSERT INTO board_statuses (id, board_id, name, color, category, position) VALUES ($1,$2,$3,$4,$5,$6)", [randomUUID(), boardId, s.name, s.color, s.category, i]);
    }
  }

  function userName(id: string | null): string {
    if (!id) return "Someone";
    return deps.directory.user(id)?.displayName ?? "Removed user";
  }

  function botName(): string {
    return deps.reviewBot?.().name.trim() || "Review bot";
  }

  /** `reviewers`: "<env>\n<threadId>" of the card's review-bot threads. */
  function toActivity(r: ActivityRow, reviewers: Set<string> = new Set()): Activity {
    const reviewer = r.actor_kind === "agent" && reviewers.has(`${r.actor_env}\n${r.actor_thread_id}`);
    return {
      id: r.id,
      kind: r.kind,
      actor: {
        kind: r.actor_kind,
        userId: r.actor_user_id,
        name: r.actor_kind === "system" ? "Automation" : reviewer ? botName() : userName(r.actor_user_id),
        env: r.actor_env,
        threadId: r.actor_thread_id,
        ...(reviewer ? { role: "reviewer" as const } : {}),
      },
      data: r.data ?? {},
      at: iso(r.at),
    };
  }

  const store = {
    addActivity,
    commitItem,
    withItem,
    itemRow,
    itemById,
    linksFor,
    publishItem,
    rankFor,
    statusesOf,

    async list(): Promise<BoardSummary[]> {
      const rows = await q0().query<BoardRow & { item_count: number; open_count: number }>(
        `SELECT b.*, count(i.id)::int AS item_count, count(i.id) FILTER (WHERE s.category <> 'done')::int AS open_count
         FROM boards b LEFT JOIN board_items i ON i.board_id = b.id LEFT JOIN board_statuses s ON s.id = i.status_id
         GROUP BY b.id ORDER BY b.title`,
      );
      return rows.map((b) => ({ id: b.id, key: b.key, title: b.title, description: b.description, itemCount: Number(b.item_count), openCount: Number(b.open_count), defaultRepo: b.default_repo ?? null, threadModels: threadModelsOf(b.thread_models), createdAt: iso(b.created_at) }));
    },

    async get(key: string): Promise<BoardDetail> {
      const q = q0();
      const b = await boardByKey(q, key);
      const seq = deps.streams.seq(b.id);
      const [statuses, fields, items] = await Promise.all([
        statusesOf(q, b.id),
        fieldsOf(q, b.id),
        q.query<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM board_items i JOIN boards b ON b.id = i.board_id WHERE i.board_id = $1 AND i.archived_at IS NULL ORDER BY ${RANK_ORDER}`, [b.id]),
      ]);
      const links = await linksFor(q, items.map((i) => i.id));
      const blockers = await openBlockers(q, items.map((i) => i.id));
      await deps.directory.ensureLoaded();
      return {
        id: b.id,
        key: b.key,
        title: b.title,
        description: b.description,
        defaultRepo: b.default_repo ?? null,
        threadModels: threadModelsOf(b.thread_models),
        automation: automationOf(b),
        statuses: statuses.map(toStatus),
        fields: fields.map(toField),
        items: items.map((i) => ({ ...toItem(i, links.get(i.id) ?? []), ...(blockers.has(i.id) ? { blockedBy: blockers.get(i.id) } : {}) })),
        archiveAfterDays: b.archive_after_days ?? null,
        users: deps.directory
          .users()
          .filter((u) => !u.disabled)
          .sort((a, b) => a.displayName.localeCompare(b.displayName))
          .map((u) => ({ id: u.id, username: u.username, displayName: u.displayName })),
        reviewBot: reviewBotFor(deps.reviewBot?.(), b.key),
        refine: !!deps.smallModel?.(),
        seq,
      };
    },

    async boardIdOf(key: string): Promise<string> {
      return (await boardByKey(q0(), key)).id;
    },

    /** The board's default models for its cards' threads. */
    async boardThreadModels(key: string): Promise<ThreadModels> {
      return threadModelsOf((await boardByKey(q0(), key)).thread_models);
    },

    async create(input: z.infer<typeof boardCreateSchema>, actor: string): Promise<BoardSummary> {
      const now = deps.now();
      const id = randomUUID();
      await q0().tx(async (q) => {
        await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`board:${input.key}`]);
        const [taken] = await q.query("SELECT 1 FROM boards WHERE key = $1", [input.key]);
        if (taken) throw new HttpError(409, `There is already a board with the key ${input.key}`);
        await q.query(
          "INSERT INTO boards (id, key, title, description, automation, created_by, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)",
          [id, input.key, input.title, input.description ?? "", JSON.stringify(DEFAULT_AUTOMATION), actor, now],
        );
        await seedStatuses(q, id);
        await audit(q, actor, "board.create", id, { key: input.key });
      });
      return { id, key: input.key, title: input.title, description: input.description ?? "", itemCount: 0, openCount: 0, defaultRepo: null, threadModels: threadModelsOf(null), createdAt: iso(now) };
    },

    /**
     * Changes a board's settings. With `fillEmptyRepos`, also sets its default repository on
     * every card that has none, one card at a time like a person's edit (activity, watches).
     * Returns how many cards were filled.
     */
    async update(key: string, input: z.infer<typeof boardPatchSchema>, actor: string): Promise<{ filled: number }> {
      const { id, defaultRepo } = await q0().tx(async (q) => {
        const b = await boardByKey(q, key, true);
        const automation = input.automation ? { ...automationOf(b), ...input.automation } : automationOf(b);
        const defaultRepo = input.defaultRepo === undefined ? b.default_repo : input.defaultRepo;
        const models = threadModelsOf(b.thread_models);
        if (input.threadModels?.plan !== undefined) models.plan = input.threadModels.plan;
        if (input.threadModels?.implement !== undefined) models.implement = input.threadModels.implement;
        await q.query("UPDATE boards SET title = $2, description = $3, automation = $4, default_repo = $5, thread_models = $6, updated_at = $7 WHERE id = $1", [
          b.id, input.title ?? b.title, input.description ?? b.description, JSON.stringify(automation), defaultRepo, JSON.stringify(models), deps.now(),
        ]);
        await audit(q, actor, "board.update", b.id, input);
        return { id: b.id, defaultRepo };
      });
      deps.streams.publish(id, { type: "board" });
      let filled = 0;
      if (input.fillEmptyRepos && defaultRepo) {
        const empty = await q0().query<{ id: string; content_version: number }>(
          "SELECT id, content_version FROM board_items WHERE board_id = $1 AND repo IS NULL ORDER BY number",
          [id],
        );
        for (const r of empty) {
          try {
            await store.updateItem(r.id, { contentVersion: r.content_version ?? 0, repo: defaultRepo }, { kind: "user", userId: actor });
            filled++;
          } catch (e) {
            // Someone edited or deleted the card meanwhile: leave it to them.
            if (!(e instanceof ConflictError) && !(e instanceof HttpError && e.status === 404)) throw e;
          }
        }
      }
      return { filled };
    },

    async remove(key: string, actor: string): Promise<void> {
      const id = await q0().tx(async (q) => {
        const b = await boardByKey(q, key, true);
        await q.query("DELETE FROM boards WHERE id = $1", [b.id]);
        await audit(q, actor, "board.delete", b.id, { key: b.key, title: b.title });
        return b.id;
      });
      deps.streams.publish(id, { type: "board" });
    },

    /** Replaces the board's statuses (order = position). Cards in removed statuses move. */
    async setStatuses(key: string, input: z.infer<typeof statusesSchema>, actor: string): Promise<void> {
      const movedCards: { id: string; from: string; to: string }[] = [];
      const id = await q0().tx(async (q) => {
        const b = await boardByKey(q, key, true);
        const current = await statusesOf(q, b.id);
        const keepIds = new Set(input.statuses.flatMap((s) => (s.id ? [s.id] : [])));
        for (const s of input.statuses) if (s.id && !current.some((c) => c.id === s.id)) throw new HttpError(400, "Unknown status");
        const kept: { id: string; category: StatusCategory }[] = [];
        for (const [i, s] of input.statuses.entries()) {
          if (s.id) {
            await q.query("UPDATE board_statuses SET name = $2, color = $3, category = $4, position = $5 WHERE id = $1", [s.id, s.name, s.color, s.category, i]);
            kept.push({ id: s.id, category: s.category });
          } else {
            const nid = randomUUID();
            await q.query("INSERT INTO board_statuses (id, board_id, name, color, category, position) VALUES ($1,$2,$3,$4,$5,$6)", [nid, b.id, s.name, s.color, s.category, i]);
            kept.push({ id: nid, category: s.category });
          }
        }
        for (const gone of current.filter((c) => !keepIds.has(c.id))) {
          const explicit = input.moveTo?.[gone.id];
          const target = (explicit && kept.find((k) => k.id === explicit)) || kept.find((k) => k.category === gone.category) || kept[0];
          const now = deps.now();
          const targetName = input.statuses[kept.indexOf(target)]?.name ?? "";
          const moved = await q.query<{ id: string }>(
            `UPDATE board_items SET status_id = $2, version = version + 1, updated_at = $3,
               closed_at = CASE WHEN $4 = 'done' THEN COALESCE(closed_at, $3) ELSE NULL END
             WHERE status_id = $1 RETURNING id`,
            [gone.id, target.id, now, target.category],
          );
          for (const m of moved) {
            await addActivity(q, m.id, { kind: "user", userId: actor }, "status_change", { from: gone.name, to: targetName, reason: "status removed" }, now);
            movedCards.push({ id: m.id, from: gone.name, to: targetName });
          }
          await q.query("DELETE FROM board_statuses WHERE id = $1", [gone.id]);
        }
        // A status whose category changed to or from done opens or closes its cards.
        for (const k of kept) {
          await q.query(
            `UPDATE board_items SET closed_at = CASE WHEN $2 = 'done' THEN COALESCE(closed_at, $3) ELSE NULL END
             WHERE status_id = $1 AND (closed_at IS NULL) = ($2 = 'done')`,
            [k.id, k.category, deps.now()],
          );
        }
        await audit(q, actor, "board.statuses", b.id, { count: input.statuses.length });
        return b.id;
      });
      deps.streams.publish(id, { type: "board" });
      // Cards moved out of a removed status: their watching threads hear about it like any move.
      for (const m of movedCards) {
        const item = await itemById(q0(), m.id).catch(() => null);
        if (item) changed(item, { kind: "user", userId: actor }, [{ kind: "status_change", data: { from: m.from, to: m.to, reason: "status removed" } }]);
      }
    },

    /** Replaces the board's custom fields. Values of removed fields and options are dropped from cards. */
    async setFields(key: string, input: z.infer<typeof fieldsSchema>, actor: string): Promise<void> {
      const id = await q0().tx(async (q) => {
        const b = await boardByKey(q, key, true);
        const current = await fieldsOf(q, b.id);
        const keepIds = new Set(input.fields.flatMap((f) => (f.id ? [f.id] : [])));
        for (const [i, f] of input.fields.entries()) {
          const prev = f.id ? current.find((c) => c.id === f.id) : undefined;
          if (f.id && !prev) throw new HttpError(400, "Unknown field");
          if (prev && prev.kind !== f.kind) throw new HttpError(400, `A field's type can't change (${prev.name}); add a new field instead`);
          const options = f.kind === "select" ? (f.options ?? []).map((o) => ({ id: o.id ?? randomUUID().slice(0, 8), name: o.name, color: o.color })) : [];
          if (prev) {
            await q.query("UPDATE board_fields SET name = $2, options = $3, position = $4 WHERE id = $1", [prev.id, f.name, JSON.stringify(options), i]);
            const removed = prev.options.filter((o) => !options.some((n) => n.id === o.id)).map((o) => o.id);
            if (removed.length) {
              await q.query("UPDATE board_items SET custom = custom - $2 WHERE board_id = $1 AND custom->>$2 = ANY($3::text[])", [b.id, prev.id, removed]);
            }
          } else {
            await q.query("INSERT INTO board_fields (id, board_id, name, kind, options, position) VALUES ($1,$2,$3,$4,$5,$6)", [randomUUID(), b.id, f.name, f.kind, JSON.stringify(options), i]);
          }
        }
        for (const gone of current.filter((c) => !keepIds.has(c.id))) {
          await q.query("UPDATE board_items SET custom = custom - $2 WHERE board_id = $1", [b.id, gone.id]);
          await q.query("DELETE FROM board_fields WHERE id = $1", [gone.id]);
        }
        await audit(q, actor, "board.fields", b.id, { count: input.fields.length });
        return b.id;
      });
      deps.streams.publish(id, { type: "board" });
    },

    async createItem(key: string, input: z.infer<typeof itemCreateSchema>, actor: ActorInput): Promise<BoardItem> {
      const item = await q0().tx(async (q) => {
        const b = await boardByKey(q, key, true);
        const statuses = await statusesOf(q, b.id);
        const status = input.statusId ? statuses.find((s) => s.id === input.statusId) : statuses[0];
        if (!status) throw new HttpError(400, "Unknown status");
        if (input.assigneeId && !deps.directory.user(input.assigneeId)) throw new HttpError(400, "Unknown assignee");
        const custom = cleanCustom((await fieldsOf(q, b.id)).map(toField), input.custom ?? {});
        const number = b.item_seq + 1;
        await q.query("UPDATE boards SET item_seq = $2 WHERE id = $1", [b.id, number]);
        const id = randomUUID();
        const now = deps.now();
        const rank = await rankFor(q, b.id, status.id, null, input.top ? "top" : "bottom");
        await q.query(
          `INSERT INTO board_items (id, board_id, number, title, body, status_id, assignee_user_id, priority, labels, repo, rank, custom, created_by, created_at, updated_at, closed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14,$15)`,
          [id, b.id, number, input.title, input.body ?? "", status.id, input.assigneeId ?? null, input.priority ?? "none", input.labels ?? [], input.repo === undefined ? (b.default_repo ?? null) : input.repo,
            rank, JSON.stringify(custom), actor.kind === "system" ? null : actor.userId, now, status.category === "done" ? now : null],
        );
        await addActivity(q, id, actor, "created", {}, now);
        return itemById(q, id);
      });
      publishItem(item);
      changed(item, actor, [{ kind: "created", data: {} }]);
      return item;
    },

    async getItem(id: string): Promise<BoardItemDetail> {
      const q = q0();
      const r = await itemRow(q, id);
      const links = (await linksFor(q, [id])).get(id) ?? [];
      const activity = await q.query<ActivityRow>(
        "SELECT * FROM (SELECT * FROM board_activity WHERE item_id = $1 ORDER BY seq DESC LIMIT 500) a ORDER BY seq",
        [id],
      );
      const [rev] = await q.query<ReviewRow>("SELECT * FROM board_reviews WHERE item_id = $1 ORDER BY updated_at DESC LIMIT 1", [id]);
      await deps.directory.ensureLoaded();
      const reviewers = new Set(links.filter((l) => l.kind === "thread" && l.role === "reviewer").map((l) => `${l.env}\n${l.thread_id}`));
      return {
        ...toItem(r, links),
        body: r.body ?? "",
        planMd: r.plan_md ?? null,
        activity: activity.map((a) => toActivity(a, reviewers)),
        review: rev ? toReview(rev, botName()) : null,
        deps: await depsOf(q, id),
      };
    },

    /** Edits a card. Content edits need the card's current `version`; moves don't. */
    async updateItem(id: string, patch: ItemPatch, actor: ActorInput): Promise<BoardItem> {
      return withItem(id, actor, async (q, row) => {
        const content = patch.title !== undefined || patch.body !== undefined || patch.custom !== undefined || patch.repo !== undefined;
        if (content && patch.version === undefined && patch.contentVersion === undefined) throw new HttpError(400, "Send the card's contentVersion with content edits");
        // contentVersion only moves on content edits, so comments, moves and automation never conflict.
        const stale =
          patch.contentVersion !== undefined ? patch.contentVersion !== (row.content_version ?? 0) : patch.version !== undefined && patch.version !== row.version;
        if (stale) throw new ConflictError(toItem(row, (await linksFor(q, [id])).get(id) ?? []));
        const set: Record<string, unknown> = {};
        const activity: ItemChange["activity"] = [];
        const field = (name: string, from: unknown, to: unknown) => activity.push({ kind: "field_change", data: { field: name, from, to } });
        if (patch.title !== undefined && patch.title !== row.title) {
          set.title = patch.title;
          field("title", row.title, patch.title);
        }
        if (patch.body !== undefined && patch.body !== row.body) {
          set.body = patch.body;
          field("description", null, null);
        }
        if (patch.priority !== undefined && patch.priority !== row.priority) {
          set.priority = patch.priority;
          field("priority", row.priority, patch.priority);
        }
        if (patch.assigneeId !== undefined && patch.assigneeId !== row.assignee_user_id) {
          if (patch.assigneeId && !deps.directory.user(patch.assigneeId)) throw new HttpError(400, "Unknown assignee");
          set.assignee_user_id = patch.assigneeId;
          field("assignee", row.assignee_user_id ? userName(row.assignee_user_id) : null, patch.assigneeId ? userName(patch.assigneeId) : null);
        }
        if (patch.labels !== undefined && JSON.stringify(patch.labels) !== JSON.stringify(row.labels)) {
          set.labels = patch.labels;
          field("labels", row.labels, patch.labels);
        }
        if (patch.repo !== undefined && patch.repo !== row.repo) {
          set.repo = patch.repo;
          field("repo", row.repo, patch.repo);
        }
        if (patch.custom !== undefined) {
          const fields = (await fieldsOf(q, row.board_id)).map(toField);
          const clean = cleanCustom(fields, patch.custom);
          const next = { ...row.custom, ...clean };
          for (const k of Object.keys(next)) if (next[k] === null) delete next[k];
          for (const [k, v] of Object.entries(clean)) {
            if ((row.custom[k] ?? null) !== v) field(fields.find((f) => f.id === k)?.name ?? "field", row.custom[k] ?? null, v);
          }
          set.custom = next;
        }
        const statuses = await statusesOf(q, row.board_id);
        const targetStatus = patch.statusId ?? row.status_id;
        const to = statuses.find((s) => s.id === targetStatus);
        if (!to) throw new HttpError(400, "Unknown status");
        if (patch.statusId !== undefined && patch.statusId !== row.status_id) {
          const from = statuses.find((s) => s.id === row.status_id);
          set.status_id = to.id;
          set.closed_at = to.category === "done" ? (row.closed_at ?? deps.now()) : null;
          // A person's move holds automation off for a while; an agent's doesn't, or its own early
          // status edit would swallow the PR-opened / merged moves that follow.
          if (actor.kind === "user") set.manual_move_at = deps.now();
          activity.push({ kind: "status_change", data: { from: from?.name ?? null, to: to.name } });
          if (!patch.move) set.rank = await rankFor(q, row.board_id, to.id, row.id, "top");
        }
        if (patch.move) set.rank = await rankFor(q, row.board_id, to.id, row.id, patch.move);
        if (!Object.keys(set).length) return null;
        return { set, activity };
      });
    },

    /** Moves a card to the first status of a category (automation). Returns null when nothing moved. */
    async moveToCategory(q: Queryable, row: ItemRow, category: StatusCategory, reason: string): Promise<ItemChange | null> {
      const statuses = await statusesOf(q, row.board_id);
      const current = statuses.find((s) => s.id === row.status_id);
      if (current?.category === category) return null;
      const to = statuses.find((s) => s.category === category);
      if (!to) return null;
      return {
        set: {
          status_id: to.id,
          closed_at: category === "done" ? (row.closed_at ?? deps.now()) : null,
          rank: await rankFor(q, row.board_id, to.id, row.id, "top"),
        },
        activity: [{ kind: "status_change", data: { from: current?.name ?? null, to: to.name, reason } }],
      };
    },

    /** Applies the board's automation rules to an event on a card (as the system). */
    async automate(id: string, event: AutoEvent): Promise<BoardItem> {
      return withItem(id, { kind: "system" }, async (q, row) => {
        const [b] = await q.query<Pick<BoardRow, "automation">>("SELECT automation FROM boards WHERE id = $1", [row.board_id]);
        const statuses = await statusesOf(q, row.board_id);
        const category = statuses.find((s) => s.id === row.status_id)?.category ?? "todo";
        const m = decide(event, automationOf(b), { category, manualMoveAt: row.manual_move_at === null ? null : Number(row.manual_move_at), now: deps.now() });
        return m ? store.moveToCategory(q, row, m.to, m.reason) : null;
      });
    },

    async deleteItem(id: string, user: { id: string; role: string }): Promise<void> {
      const boardId = await q0().tx(async (q) => {
        const r = await itemRow(q, id, true);
        if (user.role !== "admin" && r.created_by !== user.id) throw new HttpError(403, "Only the card's creator or an admin can delete it");
        await q.query("DELETE FROM board_items WHERE id = $1", [id]);
        await audit(q, user.id, "board.item.delete", id, { ref: itemRef(r.board_key, r.number), title: r.title });
        return r.board_id;
      });
      deps.streams.publish(boardId, { type: "item.deleted", id });
    },

    async comment(id: string, body: string, actor: ActorInput): Promise<BoardItem> {
      return withItem(id, actor, async () => ({ set: {}, activity: [{ kind: "comment", data: { body } }] }));
    },

    /** Links a Gitea issue or PR by URL, reading its title and state when a token for the server is saved. */
    async addLink(id: string, url: string, actor: ActorInput): Promise<BoardItem> {
      const parsed = parseGiteaLink(url, deps.giteaServers());
      if (!parsed) throw new HttpError(400, "Paste a Gitea issue or pull request address, like https://gitea.example.com/owner/repo/pulls/12");
      let info: { title: string; state: LinkState; kind: "issue" | "pull_request" } = { title: "", state: "unknown", kind: parsed.kind };
      let lookupError: string | undefined;
      try {
        info = await fetchGiteaLink(parsed, deps.fetcher);
      } catch (e) {
        lookupError = (e as Error).message;
      }
      const canonical = info.kind === parsed.kind ? parsed.url : parsed.url.replace(/\/(issues|pulls)\/(\d+)$/, `/${info.kind === "issue" ? "issues" : "pulls"}/$2`);
      let added = false;
      const item = await withItem(id, actor, async (q, row) => {
        const [exists] = await q.query("SELECT 1 FROM board_item_links WHERE item_id = $1 AND url = $2 AND kind <> 'thread'", [row.id, canonical]);
        if (exists) return null;
        added = true;
        const now = deps.now();
        await q.query(
          "INSERT INTO board_item_links (id, item_id, kind, url, title, state, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)",
          [randomUUID(), row.id, info.kind, canonical, info.title || `${parsed.owner}/${parsed.repo}#${parsed.number}`, info.state, now],
        );
        return { set: {}, activity: [{ kind: "link", data: { action: "added", kind: info.kind, url: canonical, title: info.title, ...(lookupError ? { lookupError } : {}) } }] };
      });
      // Re-linking a PR that's already there changes nothing, so it doesn't re-run automation either.
      if (added && info.kind === "pull_request" && (info.state === "open" || info.state === "merged" || info.state === "closed")) return store.automate(id, { kind: "pr", state: info.state });
      return item;
    },

    /**
     * Makes a thread in `env` the card's one thread, watching it (Add to board, an agent's
     * board_item_create / board_item_watch). A thread already on this card just starts
     * watching again. Returns whether a new link was made.
     */
    async attachThread(id: string, env: string, threadId: string, title: string, actor: ActorInput): Promise<{ item: BoardItem; linked: boolean }> {
      let linked = false;
      try {
        const item = await withItem(id, actor, async (q, row) => {
          const [other] = await q.query<{ item_id: string; ref: string; id: string; is_primary: boolean; watching: boolean }>(
            `SELECT l.id, l.item_id, l.is_primary, l.watching, b.key || '-' || i.number AS ref FROM board_item_links l JOIN board_items i ON i.id = l.item_id JOIN boards b ON b.id = i.board_id
             WHERE l.kind = 'thread' AND l.env = $1 AND l.thread_id = $2`,
            [env, threadId],
          );
          if (other && other.item_id !== row.id) throw new HttpError(409, `This thread is already on ${other.ref}. One thread works on one card.`);
          if (other) {
            if (!other.is_primary) throw new HttpError(409, `This thread was ${itemRef(row.board_key, row.number)}'s thread before; the card has another thread now.`);
            if (!other.watching) await q.query("UPDATE board_item_links SET watching = true, updated_at = $2 WHERE id = $1", [other.id, deps.now()]);
            return null;
          }
          const [active] = await q.query<{ id: string }>(
            "SELECT id FROM board_item_links WHERE item_id = $1 AND is_primary AND state NOT IN ('settled', 'archived', 'deleted')",
            [row.id],
          );
          if (active) throw new HttpError(409, `${itemRef(row.board_key, row.number)} already has a thread. One card has one thread.`);
          const now = deps.now();
          await q.query("UPDATE board_item_links SET is_primary = false, watching = false WHERE item_id = $1 AND is_primary", [row.id]);
          await q.query(
            "INSERT INTO board_item_links (id, item_id, kind, is_primary, watching, env, thread_id, title, state, mode, created_at, updated_at) VALUES ($1,$2,'thread',true,true,$3,$4,$5,'idle','default',$6,$6)",
            [randomUUID(), row.id, env, threadId, title.slice(0, 500) || "Thread", now],
          );
          linked = true;
          // A plan in progress or waiting for Implement lives in the old thread; this one starts without it.
          const set = THREAD_PLAN_STATES.has(row.plan_state) ? RESET_PLAN : {};
          return { set, activity: [{ kind: "link", data: { action: "added", kind: "thread", title, threadId } }] };
        });
        return { item, linked };
      } catch (e) {
        // Two links for one thread at once: the unique index wins.
        if ((e as { code?: string }).code === "23505") throw new HttpError(409, "This thread was just linked to a card. Read it again.");
        throw e;
      }
    },

    /** Turns a thread's watch of its card on or off. */
    async setWatching(id: string, env: string, threadId: string, watching: boolean, actor: ActorInput): Promise<BoardItem> {
      return withItem(id, actor, async (q, row) => {
        const [l] = await q.query<{ id: string; is_primary: boolean }>("SELECT id, is_primary FROM board_item_links WHERE item_id = $1 AND kind = 'thread' AND env = $2 AND thread_id = $3", [row.id, env, threadId]);
        if (!l) throw new HttpError(404, `This thread isn't on ${itemRef(row.board_key, row.number)}.`);
        if (watching && !l.is_primary) throw new HttpError(409, `This thread is no longer ${itemRef(row.board_key, row.number)}'s thread, so it can't watch it.`);
        await q.query("UPDATE board_item_links SET watching = $2, updated_at = $3 WHERE id = $1", [l.id, watching, deps.now()]);
        return null;
      });
    },

    /** Takes a thread off its card. A plan that lived in it goes with it. */
    async detachThread(id: string, env: string, threadId: string, actor: ActorInput): Promise<BoardItem> {
      return withItem(id, actor, async (q, row) => {
        const [l] = await q.query<LinkRow>("DELETE FROM board_item_links WHERE item_id = $1 AND kind = 'thread' AND env = $2 AND thread_id = $3 RETURNING *", [row.id, env, threadId]);
        if (!l) throw new HttpError(404, `This thread isn't on ${itemRef(row.board_key, row.number)}.`);
        const set = l.is_primary && THREAD_PLAN_STATES.has(row.plan_state) ? RESET_PLAN : {};
        return { set, activity: [{ kind: "link", data: { action: "removed", kind: "thread", title: l.title, threadId } }] };
      });
    },

    /** Tells a thread a person just linked a card to it (deps.onThreadLinked). Never throws. */
    async notifyLinked(id: string, env: string, threadId: string, userId: string, created: boolean): Promise<void> {
      if (!deps.onThreadLinked) return;
      try {
        const q = q0();
        const r = await itemRow(q, id);
        const [b] = await q.query<{ title: string }>("SELECT title FROM boards WHERE id = $1", [r.board_id]);
        const status = (await statusesOf(q, r.board_id)).find((s) => s.id === r.status_id);
        await deps.directory.ensureLoaded();
        deps.onThreadLinked(env, threadId, {
          who: userName(userId),
          ref: itemRef(r.board_key, r.number),
          title: r.title,
          board: b?.title ?? r.board_key,
          status: status?.name ?? "",
          created,
          review: reviewBotFor(deps.reviewBot?.(), r.board_key),
        });
      } catch (e) {
        console.error("[boards] couldn't tell a thread about its card:", e);
      }
    },

    async removeLink(id: string, linkId: string, actor: ActorInput): Promise<BoardItem> {
      return withItem(id, actor, async (q, row) => {
        if (!z.uuid().safeParse(linkId).success) throw new HttpError(404, "No such link");
        const [l] = await q.query<LinkRow>("DELETE FROM board_item_links WHERE id = $1 AND item_id = $2 RETURNING *", [linkId, row.id]);
        if (!l) throw new HttpError(404, "No such link");
        // A plan in progress or waiting for Implement lived in that thread; the next one starts without it.
        const set = l.kind === "thread" && l.is_primary && THREAD_PLAN_STATES.has(row.plan_state) ? RESET_PLAN : {};
        return { set, activity: [{ kind: "link", data: { action: "removed", kind: l.kind, url: l.url, title: l.title, threadId: l.thread_id } }] };
      });
    },
  };
  return store;
}

export type BoardStore = ReturnType<typeof createBoardStore>;

