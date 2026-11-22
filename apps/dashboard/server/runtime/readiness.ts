export type ReadinessCheck = () => boolean | string | Promise<boolean | string>;
export class Readiness {
  private shuttingDown = false;
  private readonly checks = new Map<string, ReadinessCheck>();
  addReadinessCheck(name: string, fn: ReadinessCheck): () => void {
    this.checks.set(name, fn);
    return () => { this.checks.delete(name); };
  }
  shutdown(): void { this.shuttingDown = true; }
  async status(): Promise<{ ready: boolean; reasons: string[] }> {
    const reasons = this.shuttingDown ? ["shutting down"] : [];
    await Promise.all([...this.checks].map(async ([name, fn]) => {
      try { const value = await fn(); if (value !== true) reasons.push(typeof value === "string" ? `${name}: ${value}` : name); }
      catch { reasons.push(name); }
    }));
    return { ready: reasons.length === 0, reasons };
  }
}
export function cachedCheck(fn: ReadinessCheck, ttlMs = 10_000): ReadinessCheck {
  let expires = 0;
  let cached: Promise<boolean | string> | undefined;
  return () => {
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + ttlMs;
      cached = Promise.resolve().then(fn).catch(() => false);
    }
    return cached;
  };
}
