import type { RuntimeSupervisor } from "./supervisor.js";

export interface HttpServer {
  close(callback: (error?: Error) => void): unknown;
  closeIdleConnections?(): void;
}
export class StreamClosers {
  private readonly closers = new Set<() => void>();
  private closed = false;
  get size(): number { return this.closers.size; }
  register(close: () => void): () => void {
    if (this.closed) { close(); return () => undefined; }
    this.closers.add(close);
    return () => { this.closers.delete(close); };
  }
  close(): void { this.closed = true; for (const close of [...this.closers]) close(); this.closers.clear(); }
}
export const sseClosers = new StreamClosers();

export function createShutdown(deps: {
  unready(): void;
  servers: HttpServer[];
  closeStreams(): void;
  releaseLocks(): void;
  supervisor: Pick<RuntimeSupervisor, "stop"> & Partial<Pick<RuntimeSupervisor, "drain">>;
  drainOperations(): Promise<void>;
  closeDb(): Promise<void>;
  exit(code: number): void;
  timeoutMs?: number;
}): () => Promise<void> {
  let shutdown: Promise<void> | undefined;
  return () => shutdown ??= (async () => {
    const timeout = setTimeout(() => deps.exit(1), deps.timeoutMs ?? 30_000);
    try {
      deps.unready();
      // Start closing both listeners before draining SSE, whose sockets keep close() pending.
      const closed = deps.servers.map((server) => new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeIdleConnections?.();
      }));
      deps.closeStreams();
      deps.releaseLocks();
      await Promise.all([deps.supervisor.stop(), deps.drainOperations(), ...closed]);
      // An accepted HTTP handler may have tracked final work while the listeners were draining.
      await deps.supervisor.drain?.();
      await deps.closeDb();
      clearTimeout(timeout);
      deps.exit(0);
    } catch (error) {
      console.error("Shutdown failed:", error);
      clearTimeout(timeout);
      deps.exit(1);
    }
  })();
}
