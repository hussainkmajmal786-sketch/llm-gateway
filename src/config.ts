import { z } from "zod";
import { ConfigError } from "./core/errors.js";
import type { LogLevel } from "./core/logger.js";
import type { Routes, RouteTarget } from "./core/types.js";
import { DEFAULT_PRICING, type ModelPrice } from "./core/usage.js";

export type Env = Record<string, string | undefined>;

const ProviderSpec = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i, "provider id must be letters, digits, - or _"),
  kind: z.enum(["openai-compatible", "ollama", "anthropic", "mock"]),
  baseUrl: z.string().url().optional(),
  /** Name of the env var holding the key, so secrets never live in PROVIDERS_JSON. */
  apiKeyEnv: z.string().optional(),
});
export type ProviderSpec = z.infer<typeof ProviderSpec>;

const RouteSpec = z.record(
  z.string().min(1),
  z.array(z.union([z.string().min(3), z.object({ provider: z.string(), model: z.string() })])).min(1),
);

const Pricing = z.record(z.string(), z.object({ input: z.number().min(0), output: z.number().min(0) }));

export interface GatewayConfig {
  auth: { apiKeys: string[]; disabled: boolean; adminKey: string | undefined };
  anthropic: { apiKey: string; baseUrl: string | undefined; model: string } | undefined;
  ollama: { baseUrl: string; model: string } | undefined;
  workersAi: { model: string };
  mock: boolean;
  extraProviders: ProviderSpec[];
  /** Routes from ROUTES_JSON, not yet merged with the default route. */
  routes: Record<string, (string | RouteTarget)[]>;
  retry: { maxRetries: number; baseDelayMs: number; maxDelayMs: number };
  attemptTimeoutMs: number;
  totalTimeoutMs: number;
  breaker: { failureThreshold: number; cooldownMs: number };
  cache: { ttlSeconds: number; maxEntries: number; onlyDeterministic: boolean; sharedAcrossKeys: boolean };
  rateLimit: { rpm: number; burst: number };
  maxBodyBytes: number;
  logLevel: LogLevel;
  pricing: Record<string, ModelPrice>;
  corsOrigins: string[];
}

/** Read and validate configuration from environment variables. Throws ConfigError with every problem listed. */
export function loadConfig(env: Env): GatewayConfig {
  const problems: string[] = [];
  const int = (name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${name} must be a whole number between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return n;
  };
  const bool = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.trim().toLowerCase();
    if (raw === undefined || raw === "") return fallback;
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
    problems.push(`${name} must be true or false (got "${env[name]}")`);
    return fallback;
  };
  const json = <T>(name: string, schema: z.ZodType<T>, fallback: T): T => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      problems.push(`${name} is not valid JSON`);
      return fallback;
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
      const issue = result.error.issues[0];
      problems.push(`${name} is invalid at '${issue?.path.join(".") ?? ""}': ${issue?.message ?? "bad value"}`);
      return fallback;
    }
    return result.data;
  };
  const list = (name: string): string[] =>
    (env[name] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const url = (name: string): string | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    try {
      new URL(raw);
      return raw;
    } catch {
      problems.push(`${name} must be a URL (got "${raw}")`);
      return undefined;
    }
  };

  const level = (env.LOG_LEVEL ?? "info").toLowerCase();
  if (!["debug", "info", "warn", "error"].includes(level))
    problems.push(`LOG_LEVEL must be debug, info, warn or error`);

  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  const ollamaUrl = url("OLLAMA_BASE_URL");
  const rpm = int("RATE_LIMIT_RPM", 60, 0, 1_000_000);

  const config: GatewayConfig = {
    auth: {
      apiKeys: list("GATEWAY_API_KEYS"),
      disabled: bool("AUTH_DISABLED", false),
      adminKey: env.ADMIN_API_KEY?.trim() || undefined,
    },
    anthropic: anthropicKey
      ? {
          apiKey: anthropicKey,
          baseUrl: url("ANTHROPIC_BASE_URL"),
          model: env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-5-5",
        }
      : undefined,
    ollama: ollamaUrl ? { baseUrl: ollamaUrl, model: env.OLLAMA_MODEL?.trim() || "llama3.2" } : undefined,
    workersAi: { model: env.WORKERS_AI_MODEL?.trim() || "@cf/meta/llama-3.1-8b-instruct" },
    mock: bool("MOCK_PROVIDERS", false),
    extraProviders: json("PROVIDERS_JSON", z.array(ProviderSpec), []),
    routes: json("ROUTES_JSON", RouteSpec, {}),
    retry: {
      maxRetries: int("RETRY_MAX", 2, 0, 10),
      baseDelayMs: int("RETRY_BASE_MS", 250, 0, 60_000),
      maxDelayMs: int("RETRY_MAX_DELAY_MS", 4000, 0, 120_000),
    },
    attemptTimeoutMs: int("ATTEMPT_TIMEOUT_MS", 30_000, 100, 600_000),
    totalTimeoutMs: int("TOTAL_TIMEOUT_MS", 90_000, 100, 1_800_000),
    breaker: {
      failureThreshold: int("BREAKER_THRESHOLD", 5, 1, 1000),
      cooldownMs: int("BREAKER_COOLDOWN_MS", 30_000, 0, 3_600_000),
    },
    cache: {
      ttlSeconds: int("CACHE_TTL_SECONDS", 300, 0, 31_536_000),
      maxEntries: int("CACHE_MAX_ENTRIES", 1000, 1, 1_000_000),
      onlyDeterministic: bool("CACHE_ONLY_DETERMINISTIC", true),
      sharedAcrossKeys: bool("CACHE_SHARED_ACROSS_KEYS", false),
    },
    rateLimit: { rpm, burst: int("RATE_LIMIT_BURST", rpm, 0, 1_000_000) },
    maxBodyBytes: int("MAX_BODY_BYTES", 1_048_576, 1024, 50_000_000),
    logLevel: level as LogLevel,
    pricing: { ...DEFAULT_PRICING, ...json("PRICING_JSON", Pricing, {}) },
    corsOrigins: list("CORS_ALLOW_ORIGINS"),
  };

  for (const spec of config.extraProviders) {
    if ((spec.kind === "openai-compatible" || spec.kind === "ollama") && !spec.baseUrl) {
      problems.push(`PROVIDERS_JSON: provider '${spec.id}' (${spec.kind}) needs a baseUrl`);
    }
    if (spec.apiKeyEnv && !env[spec.apiKeyEnv]) {
      problems.push(`PROVIDERS_JSON: provider '${spec.id}' reads its key from ${spec.apiKeyEnv}, which is not set`);
    }
    if (spec.kind === "anthropic" && !spec.apiKeyEnv) {
      problems.push(`PROVIDERS_JSON: provider '${spec.id}' (anthropic) needs apiKeyEnv`);
    }
  }
  if (config.retry.baseDelayMs > config.retry.maxDelayMs) {
    problems.push("RETRY_BASE_MS must not be larger than RETRY_MAX_DELAY_MS");
  }
  if (config.attemptTimeoutMs > config.totalTimeoutMs) {
    problems.push("ATTEMPT_TIMEOUT_MS must not be larger than TOTAL_TIMEOUT_MS");
  }
  if (!config.auth.disabled && config.auth.apiKeys.length === 0) {
    problems.push("Set GATEWAY_API_KEYS (comma-separated client keys), or AUTH_DISABLED=true for local use only");
  }
  if (config.auth.apiKeys.some((k) => k.length < 16)) {
    problems.push("Every key in GATEWAY_API_KEYS must be at least 16 characters");
  }

  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n- ${problems.join("\n- ")}`);
  return config;
}

/**
 * Turn configured route specs into targets, and add a `default` route built
 * from whichever providers are available (Claude, then Workers AI, then Ollama).
 */
export function resolveRoutes(config: GatewayConfig, available: { id: string; defaultModel?: string }[]): Routes {
  const ids = new Set(available.map((p) => p.id));
  const routes: Routes = {};
  const problems: string[] = [];

  for (const [alias, specs] of Object.entries(config.routes)) {
    routes[alias] = specs.map((spec) => {
      const target = typeof spec === "string" ? splitTarget(spec) : spec;
      if (!target || !ids.has(target.provider)) {
        problems.push(
          `ROUTES_JSON: route '${alias}' uses ${JSON.stringify(spec)}, but the provider isn't configured (configured: ${[...ids].join(", ") || "none"})`,
        );
      }
      return target ?? { provider: String(spec), model: "" };
    });
  }

  if (!routes.default) {
    const chain = available
      .filter((p) => p.defaultModel)
      .map((p) => ({ provider: p.id, model: p.defaultModel as string }));
    if (chain.length > 0) routes.default = chain;
  }
  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n- ${problems.join("\n- ")}`);
  if (Object.keys(routes).length === 0) {
    throw new ConfigError(
      "No providers configured. Set ANTHROPIC_API_KEY, OLLAMA_BASE_URL, bind Workers AI as `AI`, add PROVIDERS_JSON, or set MOCK_PROVIDERS=true to try it out.",
    );
  }
  return routes;
}

function splitTarget(spec: string): RouteTarget | undefined {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return undefined;
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
}
