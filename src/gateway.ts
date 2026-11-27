import { type Env, type GatewayConfig, loadConfig, resolveRoutes } from "./config.js";
import { type CachedEntry, KVCache, type KVLike, MemoryCache, type ResponseCache } from "./core/cache.js";
import { GatewayError } from "./core/errors.js";
import { randomId, sha256Hex, stableStringify, timingSafeEqual } from "./core/hash.js";
import { createLogger, type Logger } from "./core/logger.js";
import { type RateLimitDecision, TokenBucketLimiter } from "./core/ratelimit.js";
import { type ChatOutcome, Router, type StreamOutcome } from "./core/router.js";
import type { NormalizedRequest } from "./core/schema.js";
import type {
  AttemptRecord,
  ChatResult,
  Provider,
  Routes,
  RouteTarget,
  StreamEvent,
  TokenUsage,
} from "./core/types.js";
import { PriceTable, type UsageEvent, UsageMeter, type UsageSink } from "./core/usage.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import type { FetchLike } from "./providers/http.js";
import { MockProvider } from "./providers/mock.js";
import { OllamaProvider } from "./providers/ollama.js";
import { OpenAICompatibleProvider } from "./providers/openai-compatible.js";
import { type AiBinding, WorkersAiProvider } from "./providers/workers-ai.js";

export interface GatewayDeps {
  env: Env;
  /** Workers AI binding, when running as a Worker. */
  ai?: AiBinding;
  /** Workers KV namespace for a shared response cache. */
  kv?: KVLike;
  fetch?: FetchLike;
  logSink?: (line: string) => void;
  /** Extra or replacement providers (tests, custom adapters). Same id replaces a built-in one. */
  providers?: Provider[];
  /** Replace routing entirely (tests). */
  routes?: Routes;
  usageSinks?: UsageSink[];
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export type CacheStatus = "hit" | "miss" | "bypass";

export interface CompletionResult {
  result: ChatResult;
  target: RouteTarget;
  attempts: number;
  cache: CacheStatus;
  costUsd: number;
}

export interface StreamResult {
  target: RouteTarget;
  attempts: number;
  events: AsyncGenerator<StreamEvent>;
}

export interface CallerContext {
  requestId: string;
  keyId: string;
  signal?: AbortSignal;
  /** Client asked to skip the cache (Cache-Control: no-cache / no-store). */
  noCache?: boolean;
}

/**
 * Everything except HTTP: providers, routing, cache, rate limits, auth, usage
 * and cost. Later tools can import this directly instead of going over HTTP.
 */
export class Gateway {
  readonly config: GatewayConfig;
  readonly logger: Logger;
  readonly router: Router;
  readonly meter = new UsageMeter();
  readonly prices: PriceTable;
  private readonly cache: ResponseCache;
  private readonly limiter: TokenBucketLimiter;
  private readonly sinks: UsageSink[];
  private readonly now: () => number;
  private readonly keyIds = new Map<string, string>();

  constructor(deps: GatewayDeps) {
    this.config = loadConfig(deps.env);
    this.now = deps.now ?? Date.now;
    this.logger = createLogger({
      level: this.config.logLevel,
      ...(deps.logSink ? { sink: deps.logSink } : {}),
      base: { service: "llm-gateway" },
    });
    this.prices = new PriceTable(this.config.pricing);
    this.cache = deps.kv ? new KVCache(deps.kv) : new MemoryCache(this.config.cache.maxEntries, this.now);
    this.limiter = new TokenBucketLimiter(this.config.rateLimit.rpm, this.config.rateLimit.burst, this.now);
    this.sinks = [this.meter, ...(deps.usageSinks ?? [])];

    const { providers, defaults } = buildProviders(this.config, deps);
    const routes = deps.routes ?? resolveRoutes(this.config, defaults);
    this.router = new Router({
      providers,
      routes,
      retry: this.config.retry,
      attemptTimeoutMs: this.config.attemptTimeoutMs,
      totalTimeoutMs: this.config.totalTimeoutMs,
      breaker: this.config.breaker,
      logger: this.logger,
      now: this.now,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.random ? { random: deps.random } : {}),
    });
    this.logger.info("gateway ready", {
      providers: this.router.providerIds(),
      routes: Object.fromEntries(Object.entries(routes).map(([k, v]) => [k, v.map((t) => `${t.provider}/${t.model}`)])),
      auth: this.config.auth.disabled ? "disabled" : "api_keys",
    });
  }

  /** Check a client's bearer token. Returns a short, non-secret key id for logs and usage. */
  async authenticate(header: string | undefined | null): Promise<string> {
    if (this.config.auth.disabled) return "anonymous";
    const token = parseBearer(header);
    if (!token) throw unauthorized("Missing API key. Send 'Authorization: Bearer <key>'.");
    let match: string | undefined;
    for (const key of this.config.auth.apiKeys) {
      // Compare against every key so timing doesn't reveal which one matched.
      if (timingSafeEqual(token, key)) match = key;
    }
    if (!match) throw unauthorized("Invalid API key.");
    return this.keyIdFor(match);
  }

  /** Admin endpoints need ADMIN_API_KEY; they're off when it isn't set. */
  authenticateAdmin(header: string | undefined | null): void {
    const admin = this.config.auth.adminKey;
    if (!admin) {
      throw new GatewayError({
        status: 404,
        type: "invalid_request_error",
        code: "not_found",
        message: "Not found. Set ADMIN_API_KEY to enable /v1/usage.",
      });
    }
    const token = parseBearer(header);
    if (!token || !timingSafeEqual(token, admin)) throw unauthorized("Invalid admin key.");
  }

  rateLimit(bucketKey: string): RateLimitDecision {
    const decision = this.limiter.take(bucketKey);
    if (!decision.allowed) {
      const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      throw new GatewayError({
        status: 429,
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: `Rate limit of ${decision.limit} requests per minute reached. Retry in ${seconds}s.`,
        headers: { "retry-after": String(seconds), ...rateLimitHeaders(decision) },
      });
    }
    return decision;
  }

  async complete(req: NormalizedRequest, caller: CallerContext): Promise<CompletionResult> {
    const started = this.now();
    const cacheKey = this.cacheable(req, caller) ? await this.cacheKey(req, caller.keyId) : undefined;

    if (cacheKey) {
      const hit = await this.cache.get(cacheKey);
      if (hit) {
        const target = { provider: hit.provider, model: hit.model };
        this.recordUsage(req, caller, target, hit.result.usage, 0, started, true, false, 0);
        return { result: hit.result, target, attempts: 0, cache: "hit", costUsd: 0 };
      }
    }

    const outcome: ChatOutcome = await this.router.chat(req.alias, toRouted(req), {
      requestId: caller.requestId,
      ...(caller.signal ? { signal: caller.signal } : {}),
    });
    const costUsd = this.prices.costUsd(outcome.target.provider, outcome.target.model, outcome.result.usage);
    const calls = providerCalls(outcome.attempts);
    this.recordUsage(req, caller, outcome.target, outcome.result.usage, costUsd, started, false, false, calls);

    if (cacheKey) {
      const entry: CachedEntry = { result: outcome.result, ...outcome.target, storedAt: this.now() };
      await this.cache.set(cacheKey, entry, this.config.cache.ttlSeconds);
    }
    return {
      result: outcome.result,
      target: outcome.target,
      attempts: calls,
      cache: cacheKey ? "miss" : "bypass",
      costUsd,
    };
  }

  /**
   * Start a stream. Resolves once a provider has produced its first chunk, so
   * a failure before that still returns a normal HTTP error.
   */
  async stream(req: NormalizedRequest, caller: CallerContext): Promise<StreamResult> {
    const started = this.now();
    const outcome: StreamOutcome = await this.router.stream(req.alias, toRouted(req), {
      requestId: caller.requestId,
      ...(caller.signal ? { signal: caller.signal } : {}),
    });
    const self = this;
    const events = (async function* metered(): AsyncGenerator<StreamEvent> {
      let chars = 0;
      for await (const event of outcome.events) {
        if (event.type === "delta") chars += event.text.length;
        if (event.type === "done") {
          const usage =
            event.usage && event.usage.outputTokens > 0 ? event.usage : estimateUsage(req, chars, event.usage);
          const cost = self.prices.costUsd(outcome.target.provider, outcome.target.model, usage);
          self.recordUsage(
            req,
            caller,
            outcome.target,
            usage,
            cost,
            started,
            false,
            true,
            providerCalls(outcome.attempts),
          );
          yield { ...event, usage };
          continue;
        }
        yield event;
      }
    })();
    return { target: outcome.target, attempts: providerCalls(outcome.attempts), events };
  }

  /** Price of a result, for response headers. */
  costOf(target: RouteTarget, usage: TokenUsage): number {
    return this.prices.costUsd(target.provider, target.model, usage);
  }

  newRequestId(incoming?: string | null): string {
    if (incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)) return incoming;
    return randomId("req_");
  }

  private cacheable(req: NormalizedRequest, caller: CallerContext): boolean {
    const c = this.config.cache;
    if (c.ttlSeconds <= 0 || caller.noCache || req.stream) return false;
    return !c.onlyDeterministic || req.temperature === 0;
  }

  private async cacheKey(req: NormalizedRequest, keyId: string): Promise<string> {
    return sha256Hex(
      stableStringify({
        v: 1,
        scope: this.config.cache.sharedAcrossKeys ? "*" : keyId,
        alias: req.alias,
        messages: req.messages,
        maxTokens: req.maxTokens,
        temperature: req.temperature,
        topP: req.topP,
        stop: req.stop,
      }),
    );
  }

  private async keyIdFor(key: string): Promise<string> {
    let id = this.keyIds.get(key);
    if (!id) {
      id = `key_${(await sha256Hex(key)).slice(0, 8)}`;
      this.keyIds.set(key, id);
    }
    return id;
  }

  private recordUsage(
    req: NormalizedRequest,
    caller: CallerContext,
    target: RouteTarget,
    usage: TokenUsage,
    costUsd: number,
    started: number,
    cached: boolean,
    stream: boolean,
    attempts: number,
  ): void {
    const event: UsageEvent = {
      ts: new Date(this.now()).toISOString(),
      requestId: caller.requestId,
      keyId: caller.keyId,
      alias: req.alias,
      provider: target.provider,
      model: target.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd,
      latencyMs: this.now() - started,
      cached,
      stream,
      attempts,
    };
    for (const sink of this.sinks) {
      try {
        const pending = sink.record(event);
        if (pending instanceof Promise) {
          pending.catch((e) => this.logger.warn("usage sink failed", { error: e }));
        }
      } catch (e) {
        this.logger.warn("usage sink failed", { error: e });
      }
    }
  }
}

function buildProviders(
  config: GatewayConfig,
  deps: GatewayDeps,
): { providers: Provider[]; defaults: { id: string; defaultModel?: string }[] } {
  const byId = new Map<string, { provider: Provider; defaultModel?: string }>();
  const fetchOpt = deps.fetch ? { fetch: deps.fetch } : {};

  // Default-route order: Claude first, then Workers AI, then local Ollama.
  if (config.anthropic) {
    byId.set("anthropic", {
      provider: new AnthropicProvider({
        apiKey: config.anthropic.apiKey,
        ...(config.anthropic.baseUrl ? { baseURL: config.anthropic.baseUrl } : {}),
        timeoutMs: config.attemptTimeoutMs,
        ...fetchOpt,
      }),
      defaultModel: config.anthropic.model,
    });
  }
  if (deps.ai) {
    byId.set("workers-ai", { provider: new WorkersAiProvider(deps.ai), defaultModel: config.workersAi.model });
  }
  if (config.ollama) {
    byId.set("ollama", {
      provider: new OllamaProvider({ baseUrl: config.ollama.baseUrl, ...fetchOpt }),
      defaultModel: config.ollama.model,
    });
  }
  if (config.mock) {
    byId.set("mock", { provider: new MockProvider({ id: "mock" }), defaultModel: "mock-1" });
    byId.set("mock-down", {
      provider: new MockProvider({
        id: "mock-down",
        script: [{ type: "fail", status: 503, message: "simulated outage" }],
      }),
    });
  }
  for (const spec of config.extraProviders) {
    const apiKey = spec.apiKeyEnv ? deps.env[spec.apiKeyEnv] : undefined;
    let provider: Provider;
    switch (spec.kind) {
      case "openai-compatible":
        provider = new OpenAICompatibleProvider({
          id: spec.id,
          baseUrl: spec.baseUrl as string,
          ...(apiKey ? { apiKey } : {}),
          ...fetchOpt,
        });
        break;
      case "ollama":
        provider = new OllamaProvider({ id: spec.id, baseUrl: spec.baseUrl as string, ...fetchOpt });
        break;
      case "anthropic":
        provider = new AnthropicProvider({
          id: spec.id,
          apiKey: apiKey as string,
          ...(spec.baseUrl ? { baseURL: spec.baseUrl } : {}),
          timeoutMs: config.attemptTimeoutMs,
          ...fetchOpt,
        });
        break;
      case "mock":
        provider = new MockProvider({ id: spec.id });
        break;
    }
    byId.set(spec.id, { provider });
  }
  for (const provider of deps.providers ?? []) byId.set(provider.id, { provider });

  const entries = [...byId.values()];
  const defaults = [...byId.entries()].map(([id, e]) => ({
    id,
    ...(e.defaultModel ? { defaultModel: e.defaultModel } : {}),
  }));
  if (config.mock && Object.keys(config.routes).length === 0) {
    // Ready-made route that shows fallback with no keys at all.
    config.routes["demo-fallback"] = ["mock-down/mock-1", "mock/mock-1"];
  }
  return { providers: entries.map((e) => e.provider), defaults };
}

/** Calls actually made to providers (circuit-open skips don't count). */
function providerCalls(attempts: AttemptRecord[]): number {
  return attempts.filter((a) => a.outcome !== "skipped_circuit_open").length;
}

function toRouted(req: NormalizedRequest) {
  return {
    messages: req.messages,
    ...(req.maxTokens === undefined ? {} : { maxTokens: req.maxTokens }),
    ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
    ...(req.topP === undefined ? {} : { topP: req.topP }),
    ...(req.stop === undefined ? {} : { stop: req.stop }),
    ...(req.user === undefined ? {} : { user: req.user }),
  };
}

function estimateUsage(req: NormalizedRequest, outputChars: number, reported?: TokenUsage): TokenUsage {
  const inputChars = req.messages.reduce((n, m) => n + m.content.length, 0);
  return {
    inputTokens: reported?.inputTokens || Math.ceil(inputChars / 4),
    outputTokens: Math.ceil(outputChars / 4),
  };
}

function parseBearer(header: string | undefined | null): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

function unauthorized(message: string): GatewayError {
  return new GatewayError({
    status: 401,
    type: "authentication_error",
    code: "invalid_api_key",
    message,
    headers: { "www-authenticate": 'Bearer realm="llm-gateway"' },
  });
}

export function rateLimitHeaders(d: RateLimitDecision): Record<string, string> {
  if (d.limit === 0) return {};
  return { "x-ratelimit-limit": String(d.limit), "x-ratelimit-remaining": String(d.remaining) };
}
