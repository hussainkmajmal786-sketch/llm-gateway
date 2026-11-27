import { type BreakerOptions, type BreakerState, CircuitBreaker, DEFAULT_BREAKER } from "./breaker.js";
import { emptyResponseError, GatewayError, ProviderError, timeoutError } from "./errors.js";
import { type Logger, silentLogger } from "./logger.js";
import { backoffDelay, DEFAULT_RETRY, sleep as defaultSleep, type RetryPolicy } from "./retry.js";
import type {
  AttemptOutcome,
  AttemptRecord,
  ChatMessage,
  ChatRequest,
  ChatResult,
  Provider,
  Routes,
  RouteTarget,
  StreamEvent,
} from "./types.js";

/** Request body as the router sees it: everything but the per-target model id. */
export type RoutedRequest = Omit<ChatRequest, "model"> & { messages: ChatMessage[] };

export interface RouterOptions {
  providers: Iterable<Provider>;
  routes: Routes;
  retry?: RetryPolicy;
  /** Time limit for one provider call (non-streaming) or for the gap between stream chunks. */
  attemptTimeoutMs?: number;
  /** Time limit for the whole fallback chain, retries and backoff included. */
  totalTimeoutMs?: number;
  breaker?: BreakerOptions;
  logger?: Logger;
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface ChatOutcome {
  result: ChatResult;
  target: RouteTarget;
  attempts: AttemptRecord[];
}

export interface StreamOutcome {
  target: RouteTarget;
  attempts: AttemptRecord[];
  /** Yields the whole stream, starting with the chunks already read to pick the provider. */
  events: AsyncGenerator<StreamEvent>;
}

export interface CallOptions {
  requestId: string;
  /** Aborted when the client disconnects. */
  signal?: AbortSignal;
}

class AttemptTimeout extends Error {
  constructor(readonly ms: number) {
    super(`attempt timed out after ${ms} ms`);
  }
}
class DeadlineExceeded extends Error {
  constructor(readonly ms: number) {
    super(`request exceeded ${ms} ms`);
  }
}

/**
 * Routes a request along a fallback chain: each target is tried with retries
 * and backoff, unhealthy targets are skipped by a circuit breaker, and the
 * first success wins.
 */
export class Router {
  private readonly providers = new Map<string, Provider>();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly routes: Routes;
  private readonly retry: RetryPolicy;
  private readonly attemptTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly logger: Logger;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(opts: RouterOptions) {
    this.now = opts.now ?? Date.now;
    for (const p of opts.providers) {
      this.providers.set(p.id, p);
      this.breakers.set(p.id, new CircuitBreaker(opts.breaker ?? DEFAULT_BREAKER, this.now));
    }
    this.routes = opts.routes;
    this.retry = opts.retry ?? DEFAULT_RETRY;
    this.attemptTimeoutMs = opts.attemptTimeoutMs ?? 30_000;
    this.totalTimeoutMs = opts.totalTimeoutMs ?? 90_000;
    this.logger = opts.logger ?? silentLogger;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
  }

  /** The aliases clients can pass as `model`. */
  aliases(): string[] {
    return Object.keys(this.routes);
  }

  providerIds(): string[] {
    return [...this.providers.keys()];
  }

  breakerStates(): Record<string, { state: BreakerState; failures: number }> {
    return Object.fromEntries([...this.breakers].map(([id, b]) => [id, b.snapshot()]));
  }

  /**
   * Turn a client's `model` into a fallback chain. Accepts a configured alias,
   * or `provider/model` to pin one provider (no fallback).
   */
  resolve(alias: string): RouteTarget[] {
    const route = this.routes[alias];
    if (route && route.length > 0) return route;
    const slash = alias.indexOf("/");
    if (slash > 0) {
      const provider = alias.slice(0, slash);
      const model = alias.slice(slash + 1);
      if (this.providers.has(provider) && model.length > 0) return [{ provider, model }];
    }
    throw new GatewayError({
      status: 404,
      type: "invalid_request_error",
      code: "model_not_found",
      param: "model",
      message: `Unknown model '${alias}'. Use one of: ${[...this.aliases(), ...this.providerIds().map((p) => `${p}/<model>`)].join(", ")}.`,
    });
  }

  async chat(alias: string, req: RoutedRequest, opts: CallOptions): Promise<ChatOutcome> {
    const targets = this.resolve(alias);
    const deadline = this.startDeadline(opts.signal);
    const attempts: AttemptRecord[] = [];
    try {
      for (const target of targets) {
        const provider = this.providers.get(target.provider);
        const breaker = this.breakers.get(target.provider);
        if (!provider || !breaker) continue;

        for (let attempt = 0; attempt <= this.retry.maxRetries; attempt++) {
          if (!breaker.allow()) {
            attempts.push(this.record(target, attempt, "skipped_circuit_open", 0));
            break;
          }
          const started = this.now();
          const ctl = this.attemptController(deadline.signal);
          try {
            const result = await raceAbort(
              provider.chat({ ...req, model: target.model }, { signal: ctl.signal, requestId: opts.requestId }),
              ctl.signal,
            );
            if (isEmptyResult(result)) throw emptyResponseError(provider.id);
            breaker.onSuccess();
            attempts.push(this.record(target, attempt, "ok", this.now() - started));
            return { result, target, attempts };
          } catch (raw) {
            const error = this.classify(raw, ctl.signal, provider.id, deadline.signal);
            this.onFailure(error, breaker, target, attempt, started, attempts, opts.requestId);
            if (!error.retryable || attempt === this.retry.maxRetries) break;
            await this.sleep(backoffDelay(attempt, this.retry, error, this.random), deadline.signal).catch((e) => {
              throw this.classifyAbort(e, deadline.signal) ?? e;
            });
          } finally {
            ctl.dispose();
          }
        }
      }
      throw allFailed(attempts);
    } catch (e) {
      throw this.classifyAbort(e, deadline.signal) ?? e;
    } finally {
      deadline.dispose();
    }
  }

  /**
   * Streaming variant. Falls back to the next target only until the first
   * non-empty chunk arrives; after that the stream is committed to one provider.
   */
  async stream(alias: string, req: RoutedRequest, opts: CallOptions): Promise<StreamOutcome> {
    const targets = this.resolve(alias);
    const deadline = this.startDeadline(opts.signal);
    const attempts: AttemptRecord[] = [];
    try {
      for (const target of targets) {
        const provider = this.providers.get(target.provider);
        const breaker = this.breakers.get(target.provider);
        if (!provider || !breaker) continue;

        for (let attempt = 0; attempt <= this.retry.maxRetries; attempt++) {
          if (!breaker.allow()) {
            attempts.push(this.record(target, attempt, "skipped_circuit_open", 0));
            break;
          }
          const started = this.now();
          const ctl = this.attemptController(deadline.signal);
          let iterator: AsyncIterator<StreamEvent> | undefined;
          try {
            iterator = provider
              .stream({ ...req, model: target.model }, { signal: ctl.signal, requestId: opts.requestId })
              [Symbol.asyncIterator]();
            const buffered: StreamEvent[] = [];
            // Read until we see real text (commit) or the stream ends (empty → fall back).
            while (true) {
              const next = await raceAbort(iterator.next(), ctl.signal);
              if (next.done) throw emptyResponseError(provider.id);
              buffered.push(next.value);
              if (next.value.type === "delta" && next.value.text.length > 0) break;
              if (next.value.type === "done") throw emptyResponseError(provider.id);
            }
            breaker.onSuccess();
            attempts.push(this.record(target, attempt, "ok", this.now() - started));
            const events = this.continueStream(iterator, buffered, ctl, deadline, provider.id, breaker);
            return { target, attempts, events };
          } catch (raw) {
            ctl.dispose();
            await iterator?.return?.(undefined).catch(() => {});
            const error = this.classify(raw, ctl.signal, provider.id, deadline.signal);
            this.onFailure(error, breaker, target, attempt, started, attempts, opts.requestId);
            if (!error.retryable || attempt === this.retry.maxRetries) break;
            await this.sleep(backoffDelay(attempt, this.retry, error, this.random), deadline.signal).catch((e) => {
              throw this.classifyAbort(e, deadline.signal) ?? e;
            });
          }
        }
      }
      throw allFailed(attempts);
    } catch (e) {
      deadline.dispose();
      throw this.classifyAbort(e, deadline.signal) ?? e;
    }
  }

  private async *continueStream(
    iterator: AsyncIterator<StreamEvent>,
    buffered: StreamEvent[],
    ctl: AttemptControl,
    deadline: Deadline,
    providerId: string,
    breaker: CircuitBreaker,
  ): AsyncGenerator<StreamEvent> {
    try {
      for (const event of buffered) yield event;
      while (true) {
        ctl.reset(); // idle timeout applies per chunk
        let next: IteratorResult<StreamEvent>;
        try {
          next = await raceAbort(iterator.next(), ctl.signal);
        } catch (raw) {
          const error = this.classify(raw, ctl.signal, providerId, deadline.signal);
          if (error.unhealthy) breaker.onFailure();
          throw this.classifyAbort(raw, deadline.signal) ?? error;
        }
        if (next.done) return;
        yield next.value;
        if (next.value.type === "done") return;
      }
    } finally {
      ctl.dispose();
      deadline.dispose();
      await iterator.return?.(undefined).catch(() => {});
    }
  }

  private onFailure(
    error: ProviderError,
    breaker: CircuitBreaker,
    target: RouteTarget,
    attempt: number,
    started: number,
    attempts: AttemptRecord[],
    requestId: string,
  ): void {
    if (error.unhealthy) breaker.onFailure();
    else breaker.onNeutral();
    const outcome: AttemptOutcome =
      error.code === "upstream_timeout" ? "timeout" : error.code === "upstream_empty_response" ? "empty" : "error";
    const record = this.record(target, attempt, outcome, this.now() - started, error);
    attempts.push(record);
    this.logger.warn("provider attempt failed", { requestId, ...record, retryable: error.retryable });
  }

  private record(
    target: RouteTarget,
    attempt: number,
    outcome: AttemptOutcome,
    latencyMs: number,
    error?: ProviderError,
  ): AttemptRecord {
    return {
      provider: target.provider,
      model: target.model,
      attempt: attempt + 1,
      outcome,
      latencyMs,
      ...(error?.status === undefined ? {} : { status: error.status }),
      ...(error ? { errorCode: error.code, message: error.message } : {}),
    };
  }

  /** Map anything a provider threw (or our own abort) to a ProviderError. */
  private classify(raw: unknown, attemptSignal: AbortSignal, providerId: string, deadline: AbortSignal): ProviderError {
    if (deadline.aborted) throw this.classifyAbort(deadline.reason, deadline) ?? raw;
    if (attemptSignal.aborted && attemptSignal.reason instanceof AttemptTimeout) {
      return timeoutError(providerId, attemptSignal.reason.ms);
    }
    if (raw instanceof ProviderError) return raw;
    return new ProviderError({
      provider: providerId,
      code: "provider_error",
      message: `${providerId} failed: ${raw instanceof Error ? raw.message : String(raw)}`,
      retryable: false,
      unhealthy: true,
      cause: raw,
    });
  }

  /** Request-level aborts (deadline or client disconnect) become a GatewayError. */
  private classifyAbort(raw: unknown, deadline: AbortSignal): GatewayError | undefined {
    if (raw instanceof GatewayError) return raw;
    if (!deadline.aborted) return undefined;
    const reason = deadline.reason;
    if (reason instanceof DeadlineExceeded) {
      return new GatewayError({
        status: 504,
        type: "server_error",
        code: "gateway_timeout",
        message: `No provider answered within ${reason.ms} ms.`,
      });
    }
    return new GatewayError({
      status: 499,
      type: "invalid_request_error",
      code: "client_closed_request",
      message: "The client closed the request.",
    });
  }

  private startDeadline(clientSignal?: AbortSignal): Deadline {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new DeadlineExceeded(this.totalTimeoutMs)), this.totalTimeoutMs);
    const onClient = () => ctl.abort(clientSignal?.reason ?? new Error("client aborted"));
    if (clientSignal?.aborted) onClient();
    else clientSignal?.addEventListener("abort", onClient, { once: true });
    return {
      signal: ctl.signal,
      dispose: () => {
        clearTimeout(timer);
        clientSignal?.removeEventListener("abort", onClient);
      },
    };
  }

  private attemptController(parent: AbortSignal): AttemptControl {
    const ctl = new AbortController();
    const ms = this.attemptTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(new AttemptTimeout(ms)), ms);
    };
    const onParent = () => ctl.abort(parent.reason);
    if (parent.aborted) onParent();
    else parent.addEventListener("abort", onParent, { once: true });
    arm();
    return {
      signal: ctl.signal,
      reset: arm,
      dispose: () => {
        if (timer !== undefined) clearTimeout(timer);
        parent.removeEventListener("abort", onParent);
      },
    };
  }
}

interface Deadline {
  signal: AbortSignal;
  dispose(): void;
}
interface AttemptControl {
  signal: AbortSignal;
  reset(): void;
  dispose(): void;
}

function isEmptyResult(result: ChatResult): boolean {
  return result.content.trim() === "" && result.finishReason === "stop";
}

/** Resolve or reject with `promise`, but reject as soon as `signal` aborts (for providers that ignore it). */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

function allFailed(attempts: AttemptRecord[]): GatewayError {
  const failures = attempts.filter((a) => a.outcome !== "ok");
  const tried = failures.filter((a) => a.outcome !== "skipped_circuit_open");
  const summary = failures
    .map(
      (a) =>
        `${a.provider}/${a.model}#${a.attempt}: ${a.outcome === "skipped_circuit_open" ? "circuit open" : (a.errorCode ?? a.outcome)}`,
    )
    .join("; ");

  if (tried.length === 0) {
    return new GatewayError({
      status: 503,
      type: "server_error",
      code: "all_providers_unavailable",
      message: `Every provider for this model is temporarily disabled after repeated failures. ${summary}`,
      headers: { "retry-after": "30" },
      attempts,
    });
  }
  if (tried.every((a) => a.errorCode === "upstream_bad_request")) {
    const last = tried[tried.length - 1];
    return new GatewayError({
      status: 400,
      type: "invalid_request_error",
      code: "upstream_bad_request",
      message: last?.message ?? "Every provider rejected the request.",
      attempts,
    });
  }
  return new GatewayError({
    status: 502,
    type: "server_error",
    code: "all_providers_failed",
    message: `All providers failed. ${summary}`,
    attempts,
  });
}
