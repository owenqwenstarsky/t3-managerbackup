export interface WorkerStats {
  name: string;
  runs: number;
  errors: number;
  lastOk?: number;
  lastError?: string;
  lastRunOk?: boolean;
  durationMs: number;
  running: boolean;
}

/** Owns timers and work in flight. Shutdown aborts scheduling before draining work. */
export class RuntimeSupervisor {
  private readonly controller = new AbortController();
  private readonly workers = new Map<string, WorkerStats>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly stops = new Set<() => void | Promise<void>>();
  private stopping?: Promise<void>;
  get signal(): AbortSignal { return this.controller.signal; }
  stats(): WorkerStats[] { return [...this.workers.values()].map((s) => ({ ...s })); }

  track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => undefined);
    return promise;
  }

  async run(name: string, run: (signal: AbortSignal) => unknown | Promise<unknown>): Promise<void> {
    if (this.signal.aborted) return;
    let stat = this.workers.get(name);
    if (!stat) { stat = { name, runs: 0, errors: 0, durationMs: 0, running: false }; this.workers.set(name, stat); }
    if (stat.running) return;
    stat.running = true;
    stat.runs++;
    const started = Date.now();
    const work = (async () => {
      try { await run(this.signal); stat.lastOk = Date.now(); stat.lastRunOk = true; }
      catch (error) { stat.lastRunOk = false; stat.errors++; stat.lastError = error instanceof Error ? error.message : String(error); console.warn(`[${name}] ${stat.lastError}`); }
      finally { stat.durationMs = Date.now() - started; stat.running = false; }
    })();
    await this.track(work);
  }

  loop(opts: { name: string; everyMs: number; initialDelayMs?: number; run(signal: AbortSignal): unknown | Promise<unknown> }): () => void {
    if (this.signal.aborted) return () => undefined;
    if (!(opts.everyMs > 0)) throw new Error("Loop interval must be positive");
    this.workers.set(opts.name, { name: opts.name, runs: 0, errors: 0, durationMs: 0, running: false });
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (ms: number) => {
      timer = setTimeout(() => {
        if (stopped || this.signal.aborted) return;
        void this.run(opts.name, opts.run).finally(() => { if (!stopped && !this.signal.aborted) schedule(opts.everyMs); });
      }, ms);
      timer.unref?.();
    };
    const stop = () => { stopped = true; clearTimeout(timer); this.stops.delete(stop); };
    this.stops.add(stop);
    schedule(opts.initialDelayMs ?? opts.everyMs);
    return stop;
  }

  timeout(opts: { name: string; delayMs: number; run(signal: AbortSignal): unknown | Promise<unknown> }): () => void {
    if (this.signal.aborted) return () => undefined;
    const timer = setTimeout(() => { this.stops.delete(stop); if (!this.signal.aborted) void this.run(opts.name, opts.run); }, opts.delayMs);
    timer.unref?.();
    const stop = () => { clearTimeout(timer); this.stops.delete(stop); };
    this.stops.add(stop);
    return stop;
  }

  service(opts: { name: string; start(): unknown | Promise<unknown>; stop(): void | Promise<void> }): void {
    if (this.signal.aborted) return;
    this.stops.add(opts.stop);
    void this.run(opts.name, opts.start);
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  stop(): Promise<void> {
    return this.stopping ??= (async () => {
      this.controller.abort();
      const stopped = await Promise.allSettled([...this.stops].reverse().map((stop) => Promise.resolve().then(stop)));
      await this.drain();
      const failed = stopped.find((r) => r.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })();
  }
}
