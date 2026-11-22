import { Hono, type Context } from "hono";
import { z } from "zod";
import { type AuthEnv } from "../auth.js";
import { envs } from "../envs.js";
import { MAX_AGENT_INSTRUCTIONS, validateInstructions } from "../agents.js";
import { settings } from "../settings.js";
import { type AgentSyncResult } from "../shared/types.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, deps: AppRuntime) {
  const { body, checkOrThrow } = deps;
  async function syncAgents(): Promise<AgentSyncResult> {
    try {
      return await envs.syncAgents();
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      const why = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "Docker isn't reachable" : err.message;
      return { synced: 0, applied: [], unchecked: [], outdated: [], failed: [], error: `Saved, but environments weren't updated: ${why}. They'll be updated when the dashboard next starts with Docker available.` };
    }
  }

  const agentsReply = async (c: Context) => c.json({ settings: settings.public(), sync: await syncAgents() });

  const r = defineRoutes(api);
  r.put("/agents/instructions", allow("admin"), async (c) => {
    const input = await body(c, z.object({ instructions: z.string().max(MAX_AGENT_INSTRUCTIONS) }));
    checkOrThrow(validateInstructions(input.instructions));
    await settings.update({ agentInstructions: input.instructions.replace(/\r\n?/g, "\n") });
    return agentsReply(c);
  });

  r.post("/agents/sync", allow("admin"), agentsReply);

}
