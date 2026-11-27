import { describe, expect, it } from "vitest";
import { GatewayError, ProviderError } from "../src/core/errors.js";
import { Router, type RouterOptions } from "../src/core/router.js";
import type { StreamEvent } from "../src/core/types.js";
import { type MockBehavior, MockProvider } from "../src/providers/mock.js";

const req = { messages: [{ role: "user" as const, content: "hi" }] };
const opts = { requestId: "req_test" };

function router(
  scripts: Record<string, MockBehavior[]>,
  extra: Partial<RouterOptions> = {},
): { r: Router; mocks: Record<string, MockProvider>; delays: number[] } {
  const mocks = Object.fromEntries(
    Object.entries(scripts).map(([id, script]) => [id, new MockProvider({ id, script })]),
  );
  const delays: number[] = [];
  const r = new Router({
    providers: Object.values(mocks),
    routes: { default: Object.keys(scripts).map((provider) => ({ provider, model: `${provider}-model` })) },
    retry: { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 1000 },
    attemptTimeoutMs: 1000,
    totalTimeoutMs: 5000,
    sleep: async (ms) => {
      delays.push(ms);
    },
    random: () => 0.5,
    ...extra,
  });
  return { r, mocks, delays };
}

const ok = (text = "fine"): MockBehavior => ({ type: "ok", text });
const fail = (status: number, retryAfter?: string): MockBehavior => ({
  type: "fail",
  status,
  ...(retryAfter ? { retryAfter } : {}),
});

async function collect(events: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe("Router: non-streaming", () => {
  it("returns the primary's answer when it is healthy", async () => {
    const { r, mocks } = router({ a: [ok("from a")], b: [ok("from b")] });
    const out = await r.chat("default", req, opts);
    expect(out.result.content).toBe("from a");
    expect(out.target).toEqual({ provider: "a", model: "a-model" });
    expect(mocks.b?.calls).toHaveLength(0);
  });

  it("passes the target's model id to the provider", async () => {
    const { r, mocks } = router({ a: [ok()] });
    await r.chat("default", req, opts);
    expect(mocks.a?.calls[0]?.model).toBe("a-model");
  });

  it("falls back to the next provider during a simulated outage", async () => {
    const { r, mocks } = router({ a: [fail(503)], b: [ok("backup")] });
    const out = await r.chat("default", req, opts);
    expect(out.result.content).toBe("backup");
    expect(mocks.a?.calls).toHaveLength(3); // first try + 2 retries
    expect(out.attempts.map((a) => a.outcome)).toEqual(["error", "error", "error", "ok"]);
  });

  it("retries a 429 with backoff, honouring Retry-After, then succeeds", async () => {
    const { r, mocks, delays } = router({ a: [fail(429, "0.8"), ok("second time")] });
    const out = await r.chat("default", req, opts);
    expect(out.result.content).toBe("second time");
    expect(mocks.a?.calls).toHaveLength(2);
    // jitter would give 50ms (0.5 * 100); Retry-After 800ms wins
    expect(delays).toEqual([800]);
  });

  it("uses exponential backoff with jitter between retries", async () => {
    const { r, delays } = router({ a: [fail(500), fail(500), ok()] });
    await r.chat("default", req, opts);
    expect(delays).toEqual([50, 100]); // 0.5 * 100 * 2^0, 0.5 * 100 * 2^1
  });

  it("does not retry a 401 but still falls back", async () => {
    const { r, mocks } = router({ a: [fail(401)], b: [ok("b")] });
    const out = await r.chat("default", req, opts);
    expect(mocks.a?.calls).toHaveLength(1);
    expect(out.result.content).toBe("b");
    expect(out.attempts[0]?.errorCode).toBe("upstream_auth_failed");
  });

  it("times out a hung provider and falls back", async () => {
    const { r } = router(
      { a: [{ type: "timeout" }], b: [ok("b")] },
      { attemptTimeoutMs: 30, retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 } },
    );
    const out = await r.chat("default", req, opts);
    expect(out.result.content).toBe("b");
    expect(out.attempts[0]?.outcome).toBe("timeout");
    expect(out.attempts[0]?.errorCode).toBe("upstream_timeout");
  });

  it("treats an empty completion as a failure and falls back without retrying", async () => {
    const { r, mocks } = router({ a: [{ type: "empty" }], b: [ok("b")] });
    const out = await r.chat("default", req, opts);
    expect(mocks.a?.calls).toHaveLength(1);
    expect(out.attempts[0]?.outcome).toBe("empty");
    expect(out.result.content).toBe("b");
  });

  it("wraps unexpected errors thrown by an adapter", async () => {
    const { r } = router({ a: [{ type: "throw", error: new TypeError("boom") }], b: [ok("b")] });
    const out = await r.chat("default", req, opts);
    expect(out.attempts[0]?.errorCode).toBe("provider_error");
  });

  it("returns 502 with every attempt when all providers fail", async () => {
    const { r } = router({ a: [fail(503)], b: [fail(500)] });
    const err = await r.chat("default", req, opts).catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(502);
    expect(err.code).toBe("all_providers_failed");
    expect(err.attempts).toHaveLength(6);
    expect(err.message).toContain("a/a-model#1");
  });

  it("returns 400 when every provider rejects the request as bad", async () => {
    const { r } = router({ a: [fail(400)], b: [fail(422)] });
    const err = await r.chat("default", req, opts).catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.code).toBe("upstream_bad_request");
  });

  it("returns 504 when the whole chain exceeds the total deadline", async () => {
    const { r } = router(
      { a: [{ type: "timeout" }], b: [{ type: "timeout" }] },
      { attemptTimeoutMs: 200, totalTimeoutMs: 120 },
    );
    const err = await r.chat("default", req, opts).catch((e) => e);
    expect(err.status).toBe(504);
    expect(err.code).toBe("gateway_timeout");
  });

  it("stops with 499 when the client disconnects", async () => {
    const { r } = router({ a: [{ type: "timeout" }] });
    const ctl = new AbortController();
    const pending = r.chat("default", req, { ...opts, signal: ctl.signal }).catch((e) => e);
    ctl.abort();
    const err = await pending;
    expect(err.status).toBe(499);
  });

  it("resolves provider/model to a single pinned target", async () => {
    const { r, mocks } = router({ a: [ok()], b: [ok("pinned")] });
    const out = await r.chat("b/custom-model", req, opts);
    expect(out.result.content).toBe("pinned");
    expect(mocks.b?.calls[0]?.model).toBe("custom-model");
  });

  it("rejects an unknown model with 404 and lists valid ones", async () => {
    const { r } = router({ a: [ok()] });
    expect(() => r.resolve("gpt-9")).toThrowError(/Unknown model 'gpt-9'.*default/);
    expect(() => r.resolve("nope/x")).toThrow(GatewayError);
  });
});

describe("Router: circuit breaker", () => {
  it("opens after repeated failures and skips the provider", async () => {
    const { r, mocks } = router(
      { a: [fail(503)], b: [ok("b")] },
      { breaker: { failureThreshold: 3, cooldownMs: 10_000 } },
    );
    await r.chat("default", req, opts);
    expect(r.breakerStates().a?.state).toBe("open");
    const second = await r.chat("default", req, opts);
    expect(mocks.a?.calls).toHaveLength(3);
    expect(second.attempts[0]?.outcome).toBe("skipped_circuit_open");
  });

  it("lets one trial call through after the cooldown and closes on success", async () => {
    let now = 0;
    const { r, mocks } = router(
      { a: [fail(503), fail(503), fail(503), ok("recovered")], b: [ok("b")] },
      { breaker: { failureThreshold: 3, cooldownMs: 1000 }, now: () => now },
    );
    await r.chat("default", req, opts);
    now = 1500;
    expect(r.breakerStates().a?.state).toBe("half_open");
    const out = await r.chat("default", req, opts);
    expect(out.result.content).toBe("recovered");
    expect(r.breakerStates().a?.state).toBe("closed");
    expect(mocks.a?.calls).toHaveLength(4);
  });

  it("does not count client errors (400) against provider health", async () => {
    const { r } = router({ a: [fail(400)], b: [ok()] }, { breaker: { failureThreshold: 1, cooldownMs: 1000 } });
    await r.chat("default", req, opts);
    expect(r.breakerStates().a?.state).toBe("closed");
  });

  it("returns 503 with Retry-After when every provider's circuit is open", async () => {
    const { r } = router({ a: [fail(503)] }, { breaker: { failureThreshold: 1, cooldownMs: 60_000 } });
    await r.chat("default", req, opts).catch(() => {});
    const err = await r.chat("default", req, opts).catch((e) => e);
    expect(err.status).toBe(503);
    expect(err.code).toBe("all_providers_unavailable");
    expect(err.headers["retry-after"]).toBe("30");
  });
});

describe("Router: streaming", () => {
  it("streams chunks from the primary", async () => {
    const { r } = router({ a: [ok("one two three")] });
    const out = await r.stream("default", req, opts);
    const events = await collect(out.events);
    const text = events.flatMap((e) => (e.type === "delta" ? [e.text] : [])).join("");
    expect(text).toBe("one two three");
    expect(events.at(-1)?.type).toBe("done");
  });

  it("falls back before the first chunk when the primary fails", async () => {
    const { r } = router({ a: [fail(503)], b: [ok("backup stream")] });
    const out = await r.stream("default", req, opts);
    expect(out.target.provider).toBe("b");
    const events = await collect(out.events);
    expect(events.some((e) => e.type === "delta" && e.text.includes("backup"))).toBe(true);
  });

  it("falls back when a stream ends without any text", async () => {
    const { r } = router({ a: [{ type: "empty" }], b: [ok("b")] });
    const out = await r.stream("default", req, opts);
    expect(out.target.provider).toBe("b");
    expect(out.attempts[0]?.outcome).toBe("empty");
  });

  it("falls back when the first chunk never arrives", async () => {
    const { r } = router(
      { a: [{ type: "timeout" }], b: [ok("b")] },
      { attemptTimeoutMs: 30, retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 } },
    );
    const out = await r.stream("default", req, opts);
    expect(out.target.provider).toBe("b");
    expect(out.attempts[0]?.outcome).toBe("timeout");
  });

  it("surfaces an error that happens after the first chunk instead of switching providers", async () => {
    const { r, mocks } = router({
      a: [{ type: "ok", text: "partial answer here", failMidStream: true }],
      b: [ok("b")],
    });
    const out = await r.stream("default", req, opts);
    const seen: StreamEvent[] = [];
    const err = await (async () => {
      for await (const e of out.events) seen.push(e);
    })().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(seen).toHaveLength(1);
    expect(mocks.b?.calls).toHaveLength(0);
  });

  it("returns 502 when no provider can start a stream", async () => {
    const { r } = router({ a: [fail(500)], b: [fail(503)] });
    const err = await r.stream("default", req, opts).catch((e) => e);
    expect(err.status).toBe(502);
  });
});
