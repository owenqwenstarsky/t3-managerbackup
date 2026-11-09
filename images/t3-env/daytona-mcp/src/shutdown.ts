/** Cleanup when the agent session ends: delete what this session created, then exit. */
import type { Manager } from "./manager.js";

export interface ShutdownDeps {
  stdin: NodeJS.EventEmitter;
  proc: Pick<NodeJS.Process, "on" | "exit">;
  manager: Pick<Manager, "cleanup">;
  log?: (msg: string) => void;
  closeServer?: () => Promise<void>;
}

/** Wires up cleanup-on-exit. Returns the shutdown function (idempotent). */
export function installShutdown(deps: ShutdownDeps): (reason: string) => Promise<void> {
  let done: Promise<void> | undefined;
  const log = deps.log ?? ((m: string) => process.stderr.write(`[t3m-daytona] ${m}\n`));
  const shutdown = (reason: string) => {
    done ??= (async () => {
      const deleted = await deps.manager.cleanup().catch(() => [] as string[]);
      if (deleted.length) log(`${reason}: deleted ${deleted.length} sandbox(es): ${deleted.join(", ")}`);
      await deps.closeServer?.().catch(() => undefined);
      deps.proc.exit(0);
    })();
    return done;
  };
  deps.stdin.on("end", () => void shutdown("stdin closed"));
  deps.stdin.on("close", () => void shutdown("stdin closed"));
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) deps.proc.on(sig, () => void shutdown(sig));
  return shutdown;
}
