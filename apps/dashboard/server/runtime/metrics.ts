import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import type { WorkerStats } from "./supervisor.js";

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const quote = (value: string) => JSON.stringify(value).replace(/\\r/g, "");
export class Metrics {
  private readonly requests = new Map<string, { labels: string; sum: number; count: number; buckets: number[] }>();
  constructor(private readonly source: {
    workers?(): WorkerStats[];
    meterLag?(): number;
    containers?(): Record<string, number>;
    sse?(): number;
  } = {}) {}
  observe(method: string, route: string, status: number, seconds: number): void {
    const labels = `method=${quote(method)},route=${quote(route)},status=${quote(String(status))}`;
    let h = this.requests.get(labels);
    if (!h) { h = { labels, sum: 0, count: 0, buckets: BUCKETS.map(() => 0) }; this.requests.set(labels, h); }
    h.sum += seconds; h.count++;
    BUCKETS.forEach((b, i) => { if (seconds <= b) h.buckets[i]++; });
  }
  middleware(): MiddlewareHandler {
    return async (c, next) => {
      const start = performance.now();
      await next();
      // Hono supplies the registered pattern, so IDs and arbitrary 404 URLs never become labels.
      const route = routePath(c) || "unmatched";
      this.observe(c.req.method, route, c.res.status, (performance.now() - start) / 1000);
    };
  }
  render(): string {
    const lines = ["# TYPE t3m_http_request_duration_seconds histogram"];
    for (const h of this.requests.values()) {
      BUCKETS.forEach((b, i) => lines.push(`t3m_http_request_duration_seconds_bucket{${h.labels},le="${b}"} ${h.buckets[i]}`));
      lines.push(`t3m_http_request_duration_seconds_bucket{${h.labels},le="+Inf"} ${h.count}`,
        `t3m_http_request_duration_seconds_sum{${h.labels}} ${h.sum}`,
        `t3m_http_request_duration_seconds_count{${h.labels}} ${h.count}`);
    }
    for (const w of this.source.workers?.() ?? []) {
      const l = `{worker=${quote(w.name)}}`;
      lines.push(`t3m_worker_runs_total${l} ${w.runs}`, `t3m_worker_errors_total${l} ${w.errors}`,
        `t3m_worker_last_success_seconds${l} ${(w.lastOk ?? 0) / 1000}`, `t3m_worker_running${l} ${Number(w.running)}`);
    }
    lines.push(`t3m_meter_lag_seconds ${this.source.meterLag?.() ?? 0}`, `t3m_sse_connections ${this.source.sse?.() ?? 0}`);
    for (const [state, n] of Object.entries(this.source.containers?.() ?? {})) lines.push(`t3m_containers{state=${quote(state)}} ${n}`);
    return lines.join("\n") + "\n";
  }
}
