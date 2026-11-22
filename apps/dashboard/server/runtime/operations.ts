/** Environment mutations must finish before the database connection is closed. */
export class OperationTracker {
  private readonly pending = new Set<Promise<unknown>>();
  private draining = false;
  track<T>(run: () => Promise<T>): Promise<T> {
    if (this.draining) return Promise.reject(Object.assign(new Error("Server is shutting down"), { status: 503 }));
    const promise = Promise.resolve().then(run);
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => undefined);
    return promise;
  }
  async drain(): Promise<void> {
    this.draining = true;
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
  get size(): number { return this.pending.size; }
}
export const envOperations = new OperationTracker();
