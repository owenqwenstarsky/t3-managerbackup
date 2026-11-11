/** Shared helpers for MCP tool handlers. Tools never throw: failures come back as isError text. */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export type Describe = (e: unknown) => string;

export function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

export function fail(e: unknown, describe: Describe): CallToolResult {
  return { isError: true, content: [{ type: "text", text: describe(e) }] };
}

/** Runs a handler; a returned CallToolResult passes through, anything else becomes text. */
export async function wrap(describe: Describe, fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const value = await fn();
    if (value && typeof value === "object" && "content" in value && Array.isArray((value as CallToolResult).content)) {
      return value as CallToolResult;
    }
    return ok(value);
  } catch (e) {
    return fail(e, describe);
  }
}
