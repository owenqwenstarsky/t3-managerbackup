import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "t3m-threads-"));
const { makeThreadOps } = await import("../server/threads.js");

const thread = { threadId: "t1", projectId: "p1", title: "T", status: "idle", createdAt: "", updatedAt: "" };

describe("read with fullText", () => {
  it("stops when the environment's pages don't move forward", async () => {
    const call = vi.fn(async (_env: string, _tool: string, args: Record<string, unknown>) => {
      if (args.textOffset === undefined) {
        return { thread, items: [{ position: 1, itemId: "i1", type: "message", status: "completed", text: "abc", textTruncated: true, nextTextOffset: 3, updatedAt: "" }] };
      }
      // A misbehaving T3: always "more", never further along.
      return { thread, items: [{ position: 1, itemId: "i1", type: "message", status: "completed", text: "", textTruncated: true, nextTextOffset: 3, updatedAt: "" }] };
    });
    const ops = makeThreadOps(call as never);
    const page = await ops.read("alpha", "t1", { fullText: true });
    expect(page.items[0]).toMatchObject({ text: "abc", textTruncated: true });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("follows offsets until the text is complete", async () => {
    const parts = ["abc", "def", "gh"];
    const call = vi.fn(async (_env: string, _tool: string, args: Record<string, unknown>) => {
      const i = args.textOffset === undefined ? 0 : (args.textOffset as number) / 3;
      const last = i === parts.length - 1;
      return { thread, items: [{ position: 1, itemId: "i1", type: "message", status: "completed", text: parts[i], textTruncated: !last, nextTextOffset: last ? null : (i + 1) * 3, updatedAt: "" }] };
    });
    const page = await makeThreadOps(call as never).read("alpha", "t1", { fullText: true });
    expect(page.items[0]).toMatchObject({ text: "abcdefgh", textTruncated: false });
  });
});
