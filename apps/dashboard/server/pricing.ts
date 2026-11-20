import type { CostedMetrics, Metrics, PriceRule } from "./shared/types.js";

/** Google Gemini list prices; see DEFAULT_PRICING. */
export const GEMINI_PRICING: PriceRule[] = [
  { match: "gemini-4-carbon*", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  { match: "gemini-4-argon*", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  { match: "gemini-4-neon*", input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3 },
  { match: "gemini-4-hydrogen*", input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  { match: "gemini-3.8-flash*", input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
  { match: "gemini-3.6-flash*", input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
  { match: "gemini-3.5-flash-lite*", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  { match: "gemini-3.1-flash-lite*", input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.25 },
  { match: "gemini-3.1-flash-image*", input: 0.5, output: 3, cacheRead: 0.5, cacheWrite: 0.5 },
  { match: "gemini-3.1-pro*", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  { match: "gemini-3-pro-image*", input: 2, output: 12, cacheRead: 2, cacheWrite: 2 },
  { match: "gemini-3-flash*", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5 },
  { match: "gemini-2.5-pro*", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  { match: "gemini-2.5-flash-lite*", input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  { match: "gemini-2.5-flash*", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
];

/**
 * Default price table (USD per million tokens) at API list prices. Subscription
 * accounts are not billed per token: these numbers estimate API-equivalent
 * value. Everything is editable in Settings. First match wins, so specific
 * globs come before broader ones.
 *
 * Anthropic: list prices cached 2026-11-18. Cache read/write follow the
 * published per-model rates or the standard 0.1x / 1.25x of input.
 *
 * OpenAI: standard-tier list prices from developers.openai.com/api/docs/pricing,
 * cached 2026-11-18. Rates are the short-context tier (<=272K input tokens);
 * longer prompts cost more and are underestimated here. cacheWrite is the
 * 30-minute write rate; models without a write charge bill writes as input.
 * Models with no cached-input rate (the -pro models) bill cache reads as input.
 * gpt-5.6-sol is on promotional pricing until 2026-11-30. Models with no
 * published price (gpt-oss, codex-auto-review, gpt-6-chat-thinking) stay
 * unpriced.
 *
 * Google: paid-tier Standard list prices from aistudio.google.com/docs/pricing,
 * cached 2026-11-20 (served through Google Antigravity accounts). Rates are the
 * short-context tier (<=200K input tokens) where a model has two. Gemini has
 * no cache write charge (storage is billed per hour), so writes bill as input.
 * Introductory rates are used while they last: gemini-4-carbon and -argon
 * double from 2026-12-01, gemini-3.8-flash and -3.6-flash double from
 * 2027-01-01. Image models are priced at their text output rate, so generated
 * images are underestimated. Antigravity's own Claude names (claude-opus-5-5-high
 * and so on) match the Anthropic rules above.
 */
export const DEFAULT_PRICING: PriceRule[] = [
  { match: "claude-fable-5-2*", input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  { match: "claude-mythos-5-2*", input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  { match: "claude-fable-5-1*", input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  { match: "claude-mythos-5-1*", input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  { match: "claude-fable-5*", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  { match: "claude-mythos*", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  { match: "claude-opus-5-5*", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  { match: "claude-opus-5*", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: "claude-opus-4-1*", input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: "claude-opus-4-2025*", input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: "claude-opus-4*", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: "claude-sonnet-5-5*", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: "claude-sonnet-5*", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  { match: "claude-sonnet-4*", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: "claude-haiku-5*", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  { match: "claude-haiku-4*", input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },

  { match: "gpt-6.2-astra*", input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  { match: "gpt-6.2-sol*", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: "gpt-6-astra*", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  { match: "gpt-6-sol*", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  { match: "gpt-6-luna*", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  { match: "gpt-6.1-sol*", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: "gpt-6.1-terra*", input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  { match: "gpt-5.6-sol*", input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  { match: "gpt-5.6-terra*", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  { match: "gpt-5.6-luna*", input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  { match: "gpt-5.5-pro*", input: 30, output: 180, cacheRead: 30, cacheWrite: 30 },
  { match: "gpt-5.5*", input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5 },
  { match: "gpt-5.4-pro*", input: 30, output: 180, cacheRead: 30, cacheWrite: 30 },
  { match: "gpt-5.4-mini*", input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0.75 },
  { match: "gpt-5.4-nano*", input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0.2 },
  { match: "gpt-5.4*", input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 },
  { match: "gpt-5.3-codex*", input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 },
  { match: "gpt-5.2-pro*", input: 21, output: 168, cacheRead: 21, cacheWrite: 21 },
  { match: "gpt-5.2*", input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 },
  { match: "gpt-5.1*", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  { match: "gpt-5-pro*", input: 15, output: 120, cacheRead: 15, cacheWrite: 15 },
  { match: "gpt-5-mini*", input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  { match: "gpt-5-nano*", input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },
  { match: "gpt-5", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  { match: "gpt-5-20*", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },

  // Also merged once into installs that saved their own table (PRICING_MERGES).
  ...GEMINI_PRICING,
];

/**
 * Default rules added after release. An install that saved its own price table
 * never sees new defaults, so each batch is merged into it once (by id).
 */
export const PRICING_MERGES: { id: string; rules: PriceRule[] }[] = [{ id: "gemini-2026-11", rules: GEMINI_PRICING }];

/**
 * Adds the batches not applied yet to a saved table. A rule is skipped when the
 * table already prices what it covers (an admin's own "gemini-*" rule, or a
 * catch-all), so their choices win. With no saved table the defaults already
 * include every batch.
 */
export function mergePricingDefaults(
  stored: PriceRule[] | undefined,
  applied: readonly string[] | undefined,
): { pricing: PriceRule[]; applied: string[] } {
  const all = PRICING_MERGES.map((m) => m.id);
  if (!stored) return { pricing: DEFAULT_PRICING, applied: all };
  const done = new Set(applied ?? []);
  const pricing = [...stored];
  for (const merge of PRICING_MERGES) {
    if (done.has(merge.id)) continue;
    const pricer = new Pricer(pricing);
    for (const rule of merge.rules) {
      const probe = rule.match.trim().toLowerCase().replace(/[*?]/g, "");
      if (!pricer.ruleFor(probe)) pricing.push({ ...rule });
    }
    done.add(merge.id);
  }
  return { pricing, applied: [...done] };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .trim()
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export class Pricer {
  private readonly rules: { rule: PriceRule; re: RegExp }[];
  private readonly cache = new Map<string, PriceRule | null>();

  constructor(rules: PriceRule[]) {
    this.rules = rules.filter((r) => r.match.trim() !== "").map((rule) => ({ rule, re: globToRegExp(rule.match) }));
  }

  /** Finds the price rule for a model; "provider/model" prefixes are ignored. */
  ruleFor(model: string): PriceRule | null {
    const key = model.toLowerCase();
    if (this.cache.has(key)) return this.cache.get(key)!;
    const bare = key.includes("/") ? key.slice(key.lastIndexOf("/") + 1) : key;
    const hit = this.rules.find(({ re }) => re.test(key) || re.test(bare))?.rule ?? null;
    this.cache.set(key, hit);
    return hit;
  }

  /** Cost of a metrics bucket for one model, or null if the model is unpriced. */
  cost(model: string, m: Pick<Metrics, "input" | "output" | "cache_read" | "cache_creation">): number | null {
    const r = this.ruleFor(model);
    if (!r) return null;
    return (m.input * r.input + m.output * r.output + m.cache_read * r.cacheRead + m.cache_creation * r.cacheWrite) / 1e6;
  }
}

export function emptyMetrics(): CostedMetrics {
  return {
    requests: 0,
    failures: 0,
    error_rate: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_creation: 0,
    total: 0,
    cache_hit_rate: 0,
    streams: 0,
    avg_latency_ms: 0,
    p50_latency_ms: 0,
    p95_latency_ms: 0,
    max_latency_ms: 0,
    avg_ttft_ms: 0,
    cost: null,
    unpriced_tokens: 0,
  };
}

/** Adds metrics with cost into an accumulator. Latency fields are request-weighted. */
export function addMetrics(acc: CostedMetrics, m: Metrics, cost: number | null): void {
  const prevReq = acc.requests;
  const req = prevReq + m.requests;
  const weighted = (a: number, b: number) => (req > 0 ? Math.round((a * prevReq + b * m.requests) / req) : 0);
  acc.avg_latency_ms = weighted(acc.avg_latency_ms, m.avg_latency_ms);
  acc.avg_ttft_ms = weighted(acc.avg_ttft_ms, m.avg_ttft_ms);
  // Percentiles cannot be merged exactly; the request-weighted mean is a fair estimate.
  acc.p50_latency_ms = weighted(acc.p50_latency_ms, m.p50_latency_ms);
  acc.p95_latency_ms = Math.max(acc.p95_latency_ms, m.p95_latency_ms);
  acc.max_latency_ms = Math.max(acc.max_latency_ms, m.max_latency_ms);
  acc.requests = req;
  acc.failures += m.failures;
  acc.input += m.input;
  acc.output += m.output;
  acc.reasoning += m.reasoning;
  acc.cache_read += m.cache_read;
  acc.cache_creation += m.cache_creation;
  acc.total += m.total;
  acc.streams += m.streams;
  acc.error_rate = acc.requests > 0 ? acc.failures / acc.requests : 0;
  const denom = acc.input + acc.cache_read;
  acc.cache_hit_rate = denom > 0 ? acc.cache_read / denom : 0;
  if (cost === null) {
    acc.unpriced_tokens += m.total;
  } else {
    acc.cost = (acc.cost ?? 0) + cost;
  }
}

/** Metrics plus cost for a single-model bucket. */
export function withCost(m: Metrics, pricer: Pricer, model: string): CostedMetrics {
  const acc = emptyMetrics();
  addMetrics(acc, m, pricer.cost(model, m));
  // Keep the exact single-bucket percentiles.
  acc.p50_latency_ms = m.p50_latency_ms;
  acc.p95_latency_ms = m.p95_latency_ms;
  return acc;
}
