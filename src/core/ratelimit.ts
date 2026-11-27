export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Milliseconds until one more request is allowed (0 when allowed). */
  retryAfterMs: number;
}

/**
 * Token bucket per key: `rpm` requests per minute with bursts up to `burst`.
 * In-memory, so on Workers it limits per isolate; use Durable Objects or the
 * Workers Rate Limiting binding for a global limit.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private readonly refillPerMs: number;

  constructor(
    private readonly rpm: number,
    private readonly burst: number = rpm,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 10_000,
  ) {
    this.refillPerMs = rpm / 60_000;
  }

  take(key: string): RateLimitDecision {
    if (this.rpm <= 0) return { allowed: true, limit: 0, remaining: 0, retryAfterMs: 0 };
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) this.evictOne();
      bucket = { tokens: this.burst, updatedAt: now };
      this.buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(this.burst, bucket.tokens + (now - bucket.updatedAt) * this.refillPerMs);
    bucket.updatedAt = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, limit: this.rpm, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    }
    const retryAfterMs = Math.ceil((1 - bucket.tokens) / this.refillPerMs);
    return { allowed: false, limit: this.rpm, remaining: 0, retryAfterMs };
  }

  private evictOne(): void {
    const first = this.buckets.keys().next().value;
    if (first !== undefined) this.buckets.delete(first);
  }
}
