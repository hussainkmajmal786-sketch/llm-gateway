import type { AttemptRecord } from "./types.js";

/**
 * Error raised by a provider adapter. `retryable` decides whether the router
 * retries the same target; every ProviderError moves on to the next target in
 * the fallback chain once retries are used up.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly status: number | undefined;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  /** True when the failure says the provider is unhealthy (feeds the circuit breaker). */
  readonly unhealthy: boolean;

  constructor(opts: {
    provider: string;
    message: string;
    code: string;
    status?: number;
    retryable: boolean;
    retryAfterMs?: number;
    unhealthy?: boolean;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ProviderError";
    this.provider = opts.provider;
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs;
    this.unhealthy = opts.unhealthy ?? opts.retryable;
  }
}

/** Statuses worth retrying on the same provider. */
export const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

export function errorCodeForStatus(status: number): string {
  if (status === 400 || status === 422) return "upstream_bad_request";
  if (status === 401 || status === 403) return "upstream_auth_failed";
  if (status === 404) return "upstream_model_not_found";
  if (status === 408) return "upstream_timeout";
  if (status === 429) return "upstream_rate_limited";
  if (status === 529) return "upstream_overloaded";
  if (status >= 500) return "upstream_server_error";
  return "upstream_error";
}

/** Build a ProviderError from an HTTP status (used by fetch-based adapters). */
export function providerErrorFromStatus(
  provider: string,
  status: number,
  message: string,
  retryAfterHeader?: string | null,
): ProviderError {
  const retryAfterMs = parseRetryAfter(retryAfterHeader);
  return new ProviderError({
    provider,
    status,
    code: errorCodeForStatus(status),
    message: `${provider} returned HTTP ${status}: ${truncate(message, 300)}`,
    retryable: isRetryableStatus(status),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    // 4xx other than 408/429 is a request or config problem, not an outage.
    unhealthy: isRetryableStatus(status),
  });
}

export function timeoutError(provider: string, ms: number): ProviderError {
  return new ProviderError({
    provider,
    code: "upstream_timeout",
    message: `${provider} did not respond within ${ms} ms`,
    retryable: true,
  });
}

export function networkError(provider: string, cause: unknown): ProviderError {
  return new ProviderError({
    provider,
    code: "upstream_unreachable",
    message: `${provider} could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`,
    retryable: true,
    cause,
  });
}

export function emptyResponseError(provider: string): ProviderError {
  return new ProviderError({
    provider,
    code: "upstream_empty_response",
    message: `${provider} returned an empty response`,
    retryable: false,
    unhealthy: true,
  });
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Error returned to the gateway's client, rendered in the OpenAI error shape.
 */
export class GatewayError extends Error {
  readonly status: number;
  readonly type: string;
  readonly code: string;
  readonly param: string | undefined;
  readonly headers: Record<string, string>;
  readonly attempts: AttemptRecord[] | undefined;

  constructor(opts: {
    status: number;
    type: string;
    code: string;
    message: string;
    param?: string;
    headers?: Record<string, string>;
    attempts?: AttemptRecord[];
  }) {
    super(opts.message);
    this.name = "GatewayError";
    this.status = opts.status;
    this.type = opts.type;
    this.code = opts.code;
    this.param = opts.param;
    this.headers = opts.headers ?? {};
    this.attempts = opts.attempts;
  }

  toJSON(): { error: { message: string; type: string; code: string; param: string | null } } {
    return {
      error: { message: this.message, type: this.type, code: this.code, param: this.param ?? null },
    };
  }
}

export const badRequest = (message: string, code = "invalid_request", param?: string): GatewayError =>
  new GatewayError({
    status: 400,
    type: "invalid_request_error",
    code,
    message,
    ...(param === undefined ? {} : { param }),
  });

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}
