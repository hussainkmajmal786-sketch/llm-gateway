import { describe, expect, it } from "vitest";
import { MockProvider } from "../src/providers/mock.js";
import { ADMIN, chat, hello, jsonOf, KEY, makeGateway, readSSE } from "./helpers.js";

const routes = {
  default: [
    { provider: "a", model: "claude-sonnet-5-5" },
    { provider: "b", model: "local" },
  ],
};

function setup(
  a: ConstructorParameters<typeof MockProvider>[0] = {},
  b: ConstructorParameters<typeof MockProvider>[0] = {},
  env: Record<string, string> = {},
) {
  const pa = new MockProvider({
    id: "a",
    script: [{ type: "ok", text: "Hello there!", usage: { inputTokens: 1000, outputTokens: 500 } }],
    ...a,
  });
  const pb = new MockProvider({ id: "b", script: [{ type: "ok", text: "Backup hello" }], ...b });
  return { ...makeGateway({ providers: [pa, pb], routes, env }), pa, pb };
}

describe("POST /v1/chat/completions", () => {
  it("returns an OpenAI-shaped completion with gateway headers", async () => {
    const { app } = setup();
    const res = await chat(app, hello());
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toMatchObject({
      object: "chat.completion",
      model: "claude-sonnet-5-5",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello there!" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    });
    expect(body.id).toMatch(/^chatcmpl-/);
    expect(res.headers.get("x-gateway-provider")).toBe("a");
    expect(res.headers.get("x-gateway-attempts")).toBe("1");
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
    // 1000 in * $2/M + 500 out * $10/M = $0.007
    expect(res.headers.get("x-gateway-cost-usd")).toBe("0.00700000");
  });

  it("keeps a valid incoming x-request-id", async () => {
    const { app } = setup();
    const res = await chat(app, hello(), { "x-request-id": "trace-123" });
    expect(res.headers.get("x-request-id")).toBe("trace-123");
  });

  it("serves from the backup during an outage (the Day 1 'done when')", async () => {
    const { app, pa, pb } = setup({ script: [{ type: "fail", status: 503 }] });
    const res = await chat(app, hello());
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).choices[0].message.content).toBe("Backup hello");
    expect(res.headers.get("x-gateway-provider")).toBe("b");
    expect(pa.calls.length).toBe(3);
    expect(pb.calls.length).toBe(1);
  });

  it("returns 502 in the OpenAI error shape when every provider is down", async () => {
    const { app } = setup({ script: [{ type: "fail", status: 503 }] }, { script: [{ type: "fail", status: 500 }] });
    const res = await chat(app, hello());
    expect(res.status).toBe(502);
    const body = await jsonOf(res);
    expect(body.error).toMatchObject({ type: "server_error", code: "all_providers_failed", param: null });
  });

  it("falls back when the primary hangs past the timeout", async () => {
    const { app } = setup({ script: [{ type: "timeout" }] }, {}, { ATTEMPT_TIMEOUT_MS: "100", RETRY_MAX: "0" });
    const res = await chat(app, hello());
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("b");
  });

  it("falls back when the primary returns an empty result", async () => {
    const { app } = setup({ script: [{ type: "empty" }] });
    const res = await chat(app, hello());
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).choices[0].message.content).toBe("Backup hello");
  });

  describe("bad input", () => {
    const cases: [string, unknown, string][] = [
      ["missing messages", { model: "default" }, "invalid_parameter"],
      ["empty messages", { model: "default", messages: [] }, "invalid_parameter"],
      ["wrong role", { model: "default", messages: [{ role: "robot", content: "x" }] }, "invalid_parameter"],
      ["no user turn", { model: "default", messages: [{ role: "system", content: "x" }] }, "invalid_messages"],
      ["blank messages", { model: "default", messages: [{ role: "user", content: "   " }] }, "invalid_messages"],
      ["temperature out of range", hello({ temperature: 5 }), "invalid_parameter"],
      ["n > 1", hello({ n: 2 }), "invalid_parameter"],
      ["tools", hello({ tools: [{ type: "function" }] }), "unsupported_parameter"],
      [
        "image content",
        hello({ messages: [{ role: "user", content: [{ type: "image_url", image_url: "x" }] }] }),
        "invalid_parameter",
      ],
      ["array body", [1, 2], "invalid_body"],
    ];
    for (const [name, body, code] of cases) {
      it(`rejects ${name} with 400 ${code}`, async () => {
        const { app, pa } = setup();
        const res = await chat(app, body);
        expect(res.status).toBe(400);
        const json = await jsonOf(res);
        expect(json.error.code).toBe(code);
        expect(json.error.type).toBe("invalid_request_error");
        expect(pa.calls).toHaveLength(0);
      });
    }

    it("rejects invalid JSON", async () => {
      const { app } = setup();
      const res = await chat(app, "{not json");
      expect(res.status).toBe(400);
      expect((await jsonOf(res)).error.code).toBe("invalid_json");
    });

    it("rejects an oversized body with 413", async () => {
      const { app } = setup({}, {}, { MAX_BODY_BYTES: "2048" });
      const res = await chat(app, hello({ messages: [{ role: "user", content: "x".repeat(5000) }] }));
      expect(res.status).toBe(413);
    });

    it("returns 404 for an unknown model", async () => {
      const { app } = setup();
      const res = await chat(app, hello({ model: "gpt-unknown" }));
      expect(res.status).toBe(404);
      expect((await jsonOf(res)).error.code).toBe("model_not_found");
    });

    it("accepts text content parts and the developer role", async () => {
      const { app, pa } = setup();
      const res = await chat(app, {
        model: "default",
        messages: [
          { role: "developer", content: "Be brief." },
          {
            role: "user",
            content: [
              { type: "text", text: "Hi " },
              { type: "text", text: "there" },
            ],
          },
        ],
      });
      expect(res.status).toBe(200);
      expect(pa.calls[0]?.messages).toEqual([
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi there" },
      ]);
    });
  });

  describe("auth", () => {
    it("rejects a missing key", async () => {
      const { app } = setup();
      const res = await chat(app, hello(), { authorization: "" });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
    });

    it("rejects a wrong key", async () => {
      const { app } = setup();
      const res = await chat(app, hello(), { authorization: "Bearer wrong-key-0000000000" });
      expect(res.status).toBe(401);
      expect((await jsonOf(res)).error.code).toBe("invalid_api_key");
    });

    it("allows anonymous use only when AUTH_DISABLED=true", async () => {
      const { app } = setup({}, {}, { AUTH_DISABLED: "true", GATEWAY_API_KEYS: "" });
      const res = await chat(app, hello(), { authorization: "" });
      expect(res.status).toBe(200);
    });
  });

  describe("rate limiting", () => {
    it("returns 429 with Retry-After once the per-key budget is spent", async () => {
      const { app } = setup({}, {}, { RATE_LIMIT_RPM: "2" });
      expect((await chat(app, hello())).status).toBe(200);
      const second = await chat(app, hello());
      expect(second.headers.get("x-ratelimit-remaining")).toBe("0");
      const third = await chat(app, hello());
      expect(third.status).toBe(429);
      expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await jsonOf(third)).error.type).toBe("rate_limit_error");
    });

    it("can be turned off with RATE_LIMIT_RPM=0", async () => {
      const { app } = setup({}, {}, { RATE_LIMIT_RPM: "0" });
      for (let i = 0; i < 5; i++) expect((await chat(app, hello())).status).toBe(200);
    });
  });

  describe("caching", () => {
    it("caches temperature-0 requests and serves the repeat for free", async () => {
      const { app, pa } = setup();
      const first = await chat(app, hello({ temperature: 0 }));
      expect(first.headers.get("x-gateway-cache")).toBe("miss");
      const second = await chat(app, hello({ temperature: 0 }));
      expect(second.headers.get("x-gateway-cache")).toBe("hit");
      expect(second.headers.get("x-gateway-cost-usd")).toBe("0.00000000");
      expect((await jsonOf(second)).choices[0].message.content).toBe("Hello there!");
      expect(pa.calls).toHaveLength(1);
    });

    it("does not cache sampled (temperature > 0) requests by default", async () => {
      const { app, pa } = setup();
      await chat(app, hello({ temperature: 0.7 }));
      const second = await chat(app, hello({ temperature: 0.7 }));
      expect(second.headers.get("x-gateway-cache")).toBe("bypass");
      expect(pa.calls).toHaveLength(2);
    });

    it("skips the cache on Cache-Control: no-cache", async () => {
      const { app, pa } = setup();
      await chat(app, hello({ temperature: 0 }));
      const second = await chat(app, hello({ temperature: 0 }), { "cache-control": "no-cache" });
      expect(second.headers.get("x-gateway-cache")).toBe("bypass");
      expect(pa.calls).toHaveLength(2);
    });

    it("keeps cache entries separate per API key", async () => {
      const other = "second-key-0123456789abcd";
      const { app, pa } = setup({}, {}, { GATEWAY_API_KEYS: `${KEY},${other}` });
      await chat(app, hello({ temperature: 0 }));
      const res = await chat(app, hello({ temperature: 0 }), { authorization: `Bearer ${other}` });
      expect(res.headers.get("x-gateway-cache")).toBe("miss");
      expect(pa.calls).toHaveLength(2);
    });
  });

  describe("streaming", () => {
    it("streams OpenAI chunks, then usage, then [DONE]", async () => {
      const { app } = setup();
      const res = await chat(app, hello({ stream: true, stream_options: { include_usage: true } }));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const events = await readSSE(res);
      expect(events.at(-1)).toBe("[DONE]");
      const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
      expect(chunks[0].choices[0].delta).toEqual({ role: "assistant", content: "Hello " });
      expect(chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toBe("Hello there!");
      expect(chunks.at(-2).choices[0].finish_reason).toBe("stop");
      expect(chunks.at(-1).usage).toEqual({ prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 });
    });

    it("falls back before the first chunk and reports the provider in headers", async () => {
      const { app } = setup({ script: [{ type: "fail", status: 503 }] });
      const res = await chat(app, hello({ stream: true }));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-gateway-provider")).toBe("b");
    });

    it("returns a JSON 502 (not a broken stream) when nothing can start", async () => {
      const { app } = setup({ script: [{ type: "fail", status: 503 }] }, { script: [{ type: "fail", status: 503 }] });
      const res = await chat(app, hello({ stream: true }));
      expect(res.status).toBe(502);
      expect((await jsonOf(res)).error.code).toBe("all_providers_failed");
    });

    it("sends an in-band error event when the provider breaks mid-stream", async () => {
      const { app } = setup({ script: [{ type: "ok", text: "Partial answer that breaks", failMidStream: true }] });
      const res = await chat(app, hello({ stream: true }));
      const events = await readSSE(res);
      expect(events.at(-1)).toBe("[DONE]");
      const error = JSON.parse(events.at(-2) as string);
      expect(error.error.code).toBe("stream_interrupted");
    });
  });
});

describe("other endpoints", () => {
  it("GET /healthz needs no key and shows breaker states", async () => {
    const { app } = setup();
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toMatchObject({
      status: "ok",
      providers: { a: { state: "closed" } },
      routes: ["default"],
    });
  });

  it("GET /v1/models lists route aliases", async () => {
    const { app } = setup();
    const res = await app.request("/v1/models", { headers: { authorization: `Bearer ${KEY}` } });
    expect((await jsonOf(res)).data.map((m: { id: string }) => m.id)).toEqual(["default"]);
  });

  it("GET /v1/usage totals tokens and cost per key and model (admin only)", async () => {
    const { app } = setup();
    await chat(app, hello());
    await chat(app, hello());
    expect((await app.request("/v1/usage", { headers: { authorization: `Bearer ${KEY}` } })).status).toBe(401);
    const res = await app.request("/v1/usage", { headers: { authorization: `Bearer ${ADMIN}` } });
    const body = await jsonOf(res);
    expect(body.total).toMatchObject({ requests: 2, inputTokens: 2000, outputTokens: 1000, costUsd: 0.014 });
    expect(body.byModel["a/claude-sonnet-5-5"].requests).toBe(2);
    expect(Object.keys(body.byKey)[0]).toMatch(/^key_[0-9a-f]{8}$/);
  });

  it("hides /v1/usage when no admin key is set", async () => {
    const { app } = setup({}, {}, { ADMIN_API_KEY: "" });
    const res = await app.request("/v1/usage", { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(404);
  });

  it("returns a JSON 404 for unknown paths", async () => {
    const { app } = setup();
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
    expect((await jsonOf(res)).error.code).toBe("not_found");
  });

  it("answers CORS preflight only for allowed origins", async () => {
    const { app } = setup({}, {}, { CORS_ALLOW_ORIGINS: "https://app.example" });
    const ok = await app.request("/v1/chat/completions", {
      method: "OPTIONS",
      headers: { origin: "https://app.example" },
    });
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://app.example");
    const denied = await app.request("/v1/chat/completions", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("observability", () => {
  it("logs one structured line per request without prompts or keys", async () => {
    const { app, logs } = setup();
    await chat(app, hello({ messages: [{ role: "user", content: "my secret prompt text" }] }));
    const all = logs.join("\n");
    expect(all).not.toContain("my secret prompt text");
    expect(all).not.toContain(KEY);
    const done = logs.map((l) => JSON.parse(l)).find((l) => l.msg === "request completed");
    expect(done).toMatchObject({ level: "info", provider: "a", status: 200, inputTokens: 1000, costUsd: 0.007 });
    expect(done.requestId).toMatch(/^req_/);
  });

  it("logs each failed provider attempt as a warning", async () => {
    const { app, logs } = setup({ script: [{ type: "fail", status: 503 }] });
    await chat(app, hello());
    const warnings = logs.map((l) => JSON.parse(l)).filter((l) => l.msg === "provider attempt failed");
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatchObject({ level: "warn", provider: "a", status: 503, retryable: true });
  });

  it("passes usage events to custom sinks", async () => {
    const events: unknown[] = [];
    const pa = new MockProvider({ id: "a" });
    const { app } = makeGateway({
      providers: [pa],
      routes: { default: [{ provider: "a", model: "m" }] },
      deps: { usageSinks: [{ record: (e) => void events.push(e) }] },
    });
    await chat(app, hello());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ provider: "a", model: "m", cached: false, stream: false, attempts: 1 });
  });
});
