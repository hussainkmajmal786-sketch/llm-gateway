import { describe, expect, it } from "vitest";
import { CircuitBreaker } from "../src/core/breaker.js";
import { KVCache, MemoryCache } from "../src/core/cache.js";
import { ProviderError, parseRetryAfter } from "../src/core/errors.js";
import { sha256Hex, stableStringify, timingSafeEqual } from "../src/core/hash.js";
import { createLogger, REDACTED, redact } from "../src/core/logger.js";
import { TokenBucketLimiter } from "../src/core/ratelimit.js";
import { backoffDelay, sleep } from "../src/core/retry.js";
import { parseSSE } from "../src/core/sse.js";
import { PriceTable } from "../src/core/usage.js";

const entry = {
  result: { content: "x", finishReason: "stop" as const, usage: { inputTokens: 1, outputTokens: 1 } },
  provider: "p",
  model: "m",
  storedAt: 0,
};

describe("backoffDelay", () => {
  const policy = { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 };
  it("stays within the full-jitter window and the cap", () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const ceiling = Math.min(1000, 100 * 2 ** attempt);
      expect(backoffDelay(attempt, policy, null, () => 0.999)).toBeLessThan(ceiling);
      expect(backoffDelay(attempt, policy, null, () => 0)).toBe(0);
    }
  });
  it("waits at least Retry-After, capped at maxDelayMs", () => {
    const err = (ms: number) =>
      new ProviderError({ provider: "p", code: "c", message: "m", retryable: true, retryAfterMs: ms });
    expect(backoffDelay(0, policy, err(700), () => 0)).toBe(700);
    expect(backoffDelay(0, policy, err(60_000), () => 0)).toBe(1000);
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter("1.5")).toBe(1500);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe("sleep", () => {
  it("rejects early when aborted", async () => {
    const ctl = new AbortController();
    const p = sleep(10_000, ctl.signal);
    ctl.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
  });
});

describe("CircuitBreaker", () => {
  it("allows only one trial call while half-open", () => {
    let now = 0;
    const b = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 100 }, () => now);
    b.onFailure();
    expect(b.allow()).toBe(false);
    now = 150;
    expect(b.allow()).toBe(true);
    expect(b.allow()).toBe(false);
    b.onFailure();
    expect(b.snapshot().state).toBe("open");
  });
  it("resets the failure count on success", () => {
    const b = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100 });
    b.onFailure();
    b.onSuccess();
    b.onFailure();
    expect(b.snapshot().state).toBe("closed");
  });
});

describe("MemoryCache", () => {
  it("expires entries after their TTL", async () => {
    let now = 0;
    const c = new MemoryCache(10, () => now);
    await c.set("k", entry, 1);
    expect(await c.get("k")).toEqual(entry);
    now = 1001;
    expect(await c.get("k")).toBeUndefined();
  });
  it("evicts the least recently used entry", async () => {
    const c = new MemoryCache(2);
    await c.set("a", entry, 60);
    await c.set("b", entry, 60);
    await c.get("a");
    await c.set("c", entry, 60);
    expect(await c.get("b")).toBeUndefined();
    expect(await c.get("a")).toBeDefined();
    expect(c.size).toBe(2);
  });
});

describe("KVCache", () => {
  it("stores JSON with a minimum 60s TTL and treats KV errors as misses", async () => {
    const puts: unknown[] = [];
    const store = new Map<string, string>();
    const kv = {
      get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k) as string) : null),
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => {
        puts.push(o);
        store.set(k, v);
      },
    };
    const c = new KVCache(kv);
    await c.set("k", entry, 5);
    expect(puts[0]).toEqual({ expirationTtl: 60 });
    expect(await c.get("k")).toEqual(entry);
    const broken = new KVCache({
      get: async () => {
        throw new Error("kv down");
      },
      put: async () => {
        throw new Error("kv down");
      },
    });
    expect(await broken.get("k")).toBeUndefined();
    await expect(broken.set("k", entry, 60)).resolves.toBeUndefined();
  });
});

describe("TokenBucketLimiter", () => {
  it("allows a burst, then refills at the per-minute rate", () => {
    let now = 0;
    const l = new TokenBucketLimiter(60, 2, () => now);
    expect(l.take("k").allowed).toBe(true);
    expect(l.take("k").allowed).toBe(true);
    const denied = l.take("k");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(1000);
    now = 1000;
    expect(l.take("k").allowed).toBe(true);
    expect(l.take("other").allowed).toBe(true);
  });
});

describe("PriceTable", () => {
  it("prices by provider/model, then model, then dated variants", () => {
    const t = new PriceTable({
      "claude-sonnet-5-5": { input: 2, output: 10 },
      "ollama/llama3.2": { input: 0, output: 0 },
    });
    expect(t.costUsd("anthropic", "claude-sonnet-5-5", { inputTokens: 1_000_000, outputTokens: 100_000 })).toBe(3);
    expect(t.costUsd("anthropic", "claude-sonnet-5-5-20261101", { inputTokens: 500_000, outputTokens: 0 })).toBe(1);
    expect(t.costUsd("ollama", "llama3.2", { inputTokens: 9, outputTokens: 9 })).toBe(0);
    expect(t.costUsd("x", "unknown", { inputTokens: 9, outputTokens: 9 })).toBe(0);
  });
});

describe("redact", () => {
  it("masks secrets by key name and by token shape, but keeps token counts", () => {
    const out = redact({
      authorization: "Bearer abc",
      apiKey: "x",
      nested: { "x-api-key": "y", password: "z" },
      note: "used sk-ant-api03-abcdefghijkl and Bearer abcdefghijklmnop",
      inputTokens: 42,
      outputTokens: 7,
    }) as Record<string, unknown>;
    expect(out.authorization).toBe(REDACTED);
    expect(out.apiKey).toBe(REDACTED);
    expect(out.nested).toEqual({ "x-api-key": REDACTED, password: REDACTED });
    expect(out.note).toBe(`used ${REDACTED} and ${REDACTED}`);
    expect(out.inputTokens).toBe(42);
    expect(out.outputTokens).toBe(7);
  });
  it("applies inside the logger, including error messages", () => {
    const lines: string[] = [];
    const log = createLogger({ sink: (l) => lines.push(l), level: "info" });
    log.debug("hidden");
    log.error("failed", { error: new Error("bad key sk-ant-api03-zzzzzzzzzzzz") });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("zzzzzzzzzzzz");
    expect(JSON.parse(lines[0] as string)).toMatchObject({ level: "error", msg: "failed" });
  });
});

describe("hash helpers", () => {
  it("stableStringify ignores key order and undefined", () => {
    expect(stableStringify({ b: 1, a: { d: undefined, c: [1, "x"] } })).toBe('{"a":{"c":[1,"x"]},"b":1}');
  });
  it("sha256Hex matches the known digest", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("timingSafeEqual compares exactly", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });
});

describe("parseSSE", () => {
  it("joins multi-line data and skips comments", async () => {
    const body = new Response(": ping\n\ndata: a\ndata: b\n\ndata: c\r\n\r\n").body as ReadableStream<Uint8Array>;
    const out: string[] = [];
    for await (const d of parseSSE(body)) out.push(d);
    expect(out).toEqual(["a\nb", "c"]);
  });
});
