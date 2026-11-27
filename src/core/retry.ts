import { ProviderError } from "./errors.js";

export interface RetryPolicy {
  /** Extra attempts after the first, per target. */
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxRetries: 2, baseDelayMs: 250, maxDelayMs: 4000 };

/**
 * Full-jitter exponential backoff. A server's Retry-After wins when it is
 * longer, capped at maxDelayMs so one provider can't stall the chain.
 */
export function backoffDelay(
  attempt: number,
  policy: RetryPolicy,
  error: unknown,
  random: () => number = Math.random,
): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  const jittered = Math.floor(random() * exp);
  const retryAfter = error instanceof ProviderError ? error.retryAfterMs : undefined;
  const wanted = retryAfter === undefined ? jittered : Math.max(jittered, retryAfter);
  return Math.min(wanted, policy.maxDelayMs);
}

export function isRetryable(error: unknown): boolean {
  return error instanceof ProviderError && error.retryable;
}

/** Sleep that rejects early when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    if (ms <= 0) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
