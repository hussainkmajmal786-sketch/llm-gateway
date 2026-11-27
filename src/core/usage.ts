import type { TokenUsage } from "./types.js";

/** USD per 1M tokens. */
export interface ModelPrice {
  input: number;
  output: number;
}

/**
 * Default list prices (USD per 1M tokens). Override or extend with PRICING_JSON.
 * Local and Workers AI free-tier models default to 0.
 */
export const DEFAULT_PRICING: Record<string, ModelPrice> = {
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-fable-5-2": { input: 8, output: 40 },
};

export class PriceTable {
  private readonly prices: Map<string, ModelPrice>;

  constructor(prices: Record<string, ModelPrice> = DEFAULT_PRICING) {
    this.prices = new Map(Object.entries(prices));
  }

  /** Look up `provider/model` first, then `model`, then any dated variant (`model-20260101`). */
  priceFor(provider: string, model: string): ModelPrice | undefined {
    return (
      this.prices.get(`${provider}/${model}`) ?? this.prices.get(model) ?? this.prices.get(model.replace(/-\d{8}$/, ""))
    );
  }

  costUsd(provider: string, model: string, usage: TokenUsage): number {
    const price = this.priceFor(provider, model);
    if (!price) return 0;
    const cost = (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;
    return Math.round(cost * 1e8) / 1e8;
  }
}

export interface UsageEvent {
  ts: string;
  requestId: string;
  keyId: string;
  alias: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  cached: boolean;
  stream: boolean;
  attempts: number;
}

/** Hook for persisting usage elsewhere (the Day 5 cost meter plugs in here). */
export interface UsageSink {
  record(event: UsageEvent): void | Promise<void>;
}

export interface UsageTotals {
  requests: number;
  cachedRequests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

const emptyTotals = (): UsageTotals => ({
  requests: 0,
  cachedRequests: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
});

/** In-memory counters since start-up, broken down by key and by provider/model. */
export class UsageMeter implements UsageSink {
  private readonly total = emptyTotals();
  private readonly byKey = new Map<string, UsageTotals>();
  private readonly byModel = new Map<string, UsageTotals>();
  private readonly startedAt = new Date().toISOString();

  record(event: UsageEvent): void {
    for (const totals of [
      this.total,
      getOrCreate(this.byKey, event.keyId),
      getOrCreate(this.byModel, `${event.provider}/${event.model}`),
    ]) {
      totals.requests += 1;
      if (event.cached) totals.cachedRequests += 1;
      totals.inputTokens += event.inputTokens;
      totals.outputTokens += event.outputTokens;
      totals.costUsd = Math.round((totals.costUsd + event.costUsd) * 1e8) / 1e8;
    }
  }

  snapshot(): {
    since: string;
    total: UsageTotals;
    byKey: Record<string, UsageTotals>;
    byModel: Record<string, UsageTotals>;
  } {
    return {
      since: this.startedAt,
      total: { ...this.total },
      byKey: Object.fromEntries([...this.byKey].map(([k, v]) => [k, { ...v }])),
      byModel: Object.fromEntries([...this.byModel].map(([k, v]) => [k, { ...v }])),
    };
  }
}

function getOrCreate(map: Map<string, UsageTotals>, key: string): UsageTotals {
  let totals = map.get(key);
  if (!totals) {
    totals = emptyTotals();
    map.set(key, totals);
  }
  return totals;
}
