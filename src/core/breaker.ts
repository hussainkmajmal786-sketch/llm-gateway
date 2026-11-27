export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerOptions {
  /** Consecutive unhealthy failures that open the circuit. */
  failureThreshold: number;
  /** How long the circuit stays open before one trial call is let through. */
  cooldownMs: number;
}

export const DEFAULT_BREAKER: BreakerOptions = { failureThreshold: 5, cooldownMs: 30_000 };

/**
 * Per-provider circuit breaker. While open, the router skips the provider and
 * goes straight to the next fallback instead of waiting on a dead upstream.
 */
export class CircuitBreaker {
  private state: BreakerState = "closed";
  private failures = 0;
  private openedAt = 0;
  private trialInFlight = false;

  constructor(
    private readonly opts: BreakerOptions = DEFAULT_BREAKER,
    private readonly now: () => number = Date.now,
  ) {}

  /** True if a call may go through now. Moves open → half_open after the cooldown. */
  allow(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open") {
      if (this.now() - this.openedAt < this.opts.cooldownMs) return false;
      this.state = "half_open";
      this.trialInFlight = false;
    }
    if (this.trialInFlight) return false;
    this.trialInFlight = true;
    return true;
  }

  onSuccess(): void {
    this.state = "closed";
    this.failures = 0;
    this.trialInFlight = false;
  }

  onFailure(): void {
    this.trialInFlight = false;
    if (this.state === "half_open") {
      this.trip();
      return;
    }
    this.failures += 1;
    if (this.failures >= this.opts.failureThreshold) this.trip();
  }

  /** A failure that says nothing about provider health (e.g. a 400): releases a trial slot only. */
  onNeutral(): void {
    this.trialInFlight = false;
  }

  snapshot(): { state: BreakerState; failures: number } {
    // Report half_open once the cooldown has passed, without consuming the trial.
    if (this.state === "open" && this.now() - this.openedAt >= this.opts.cooldownMs) {
      return { state: "half_open", failures: this.failures };
    }
    return { state: this.state, failures: this.failures };
  }

  private trip(): void {
    this.state = "open";
    this.openedAt = this.now();
  }
}
