import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { BoardDetail, BoardItem, BoardItemDetail } from "@t3m/boards-core";
import { BoardsError, type BoardsClient } from "../src/client";
import { applySnapshot, applyItem, boardKey, conflictItem, itemKey, patchItem } from "../src/data";

const card = (overrides: Partial<BoardItem> = {}): BoardItem => ({
  id: "card", boardId: "board", ref: "TM-15", number: 15, title: "Shared boards", statusId: "todo", assigneeId: null,
  priority: "none", labels: [], repo: null, rank: "M", custom: {}, version: 2, contentVersion: 1, createdBy: "user",
  createdAt: "2026-11-21T00:00:00Z", updatedAt: "2026-11-21T00:00:00Z", closedAt: null,
  plan: { state: "none", version: 0, updatedAt: null, stale: false }, links: [], warnings: [], ...overrides,
});
function fixture() {
  const qc = new QueryClient();
  const before = card();
  qc.setQueryData(boardKey("TM"), { items: [before, card({ id: "other" })] } as BoardDetail);
  qc.setQueryData(itemKey(before.id), { ...before, body: "Description", activity: [], deps: { blockedBy: [], blocks: [] }, review: null, planMd: null } satisfies BoardItemDetail);
  return { qc, before };
}
const client = (request: BoardsClient["request"]): BoardsClient => ({ scope: "test", viewer: { id: "user", username: "user", displayName: "User", role: "user" }, capabilities: { canWrite: true, canAdmin: false, refine: true, inbox: true }, request, subscribe: () => () => {} });

describe("shared board cache and version conflicts", () => {
  it("does not replace newer mutation results with older replayed events", () => {
    const { qc, before } = fixture();
    applyItem(qc, "TM", card({ version: 4, title: "New title" }));
    applyItem(qc, "TM", before);
    expect(qc.getQueryData<BoardDetail>(boardKey("TM"))?.items.find((i) => i.id === "card")?.title).toBe("New title");
    expect(qc.getQueryData<BoardItemDetail>(itemKey("card"))?.title).toBe("New title");
  });
  it("moves optimistically and rolls back only that card's touched fields on failure", async () => {
    const { qc, before } = fixture();
    let reject!: (error: Error) => void;
    const transport = client(() => new Promise((_, no) => { reject = no; }));
    const moving = patchItem(transport, qc, "TM", before, { statusId: "doing" }, { statusId: "doing", rank: "x" });
    expect(qc.getQueryData<BoardDetail>(boardKey("TM"))?.items[0]?.statusId).toBe("doing");
    applyItem(qc, "TM", card({ id: "other", title: "Someone else's edit", version: 3 }));
    reject(new Error("Network unavailable"));
    await expect(moving).rejects.toThrow("Network unavailable");
    const items = qc.getQueryData<BoardDetail>(boardKey("TM"))!.items;
    expect(items.find((i) => i.id === "card")?.statusId).toBe("todo");
    expect(items.find((i) => i.id === "other")?.title).toBe("Someone else's edit");
  });
  it("uses the current card carried by a 409 and preserves the content version in the request", async () => {
    const { qc, before } = fixture();
    const current = card({ version: 5, contentVersion: 3, title: "Other person's title" });
    const error = new BoardsError("Someone else changed TM-15", 409, "conflict", { item: current });
    const request = vi.fn().mockRejectedValue(error);
    await expect(patchItem(client(request), qc, "TM", before, { title: "My draft", contentVersion: 1 }, { title: "My draft" })).rejects.toBe(error);
    expect(request).toHaveBeenCalledWith("/boards/items/card", { method: "PATCH", body: { title: "My draft", contentVersion: 1 } });
    expect(qc.getQueryData<BoardDetail>(boardKey("TM"))?.items.find((i) => i.id === "card")).toEqual(current);
    expect(qc.getQueryData<BoardItemDetail>(itemKey("card"))?.contentVersion).toBe(3);
    expect(conflictItem(error)).toEqual(current);
  });
  it("leaves a newer streamed card in place when an optimistic write fails", async () => {
    const { qc, before } = fixture();
    let reject!: (error: Error) => void;
    const moving = patchItem(client(() => new Promise((_, no) => { reject = no; })), qc, "TM", before, { statusId: "doing" }, { statusId: "doing" });
    applyItem(qc, "TM", card({ version: 6, statusId: "done" }));
    reject(new Error("No connection"));
    await expect(moving).rejects.toThrow();
    expect(qc.getQueryData<BoardDetail>(boardKey("TM"))?.items.find((i) => i.id === "card")?.statusId).toBe("done");
  });
  it("keeps newer cards during a poll and refreshes missing cards without discarding their detail", () => {
    const { qc, before } = fixture();
    applyItem(qc, "TM", card({ version: 5, title: "Newer mutation" }));
    const snapshot = { ...qc.getQueryData<BoardDetail>(boardKey("TM"))!, items: [before] };
    applySnapshot(qc, "TM", snapshot);
    expect(qc.getQueryData<BoardDetail>(boardKey("TM"))?.items[0]?.title).toBe("Newer mutation");
    applySnapshot(qc, "TM", { ...snapshot, items: [] });
    expect(qc.getQueryState(itemKey("card"))?.isInvalidated).toBe(true);
    expect(qc.getQueryData<BoardItemDetail>(itemKey("card"))?.body).toBe("Description");
  });
  it("refreshes activity when a poll finds a newer card", () => {
    const { qc } = fixture();
    applySnapshot(qc, "TM", { ...qc.getQueryData<BoardDetail>(boardKey("TM"))!, items: [card({ version: 3 })] });
    expect(qc.getQueryState(itemKey("card"))?.isInvalidated).toBe(true);
  });

});
