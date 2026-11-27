import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/core/errors.js";
import type { StreamEvent } from "../src/core/types.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OllamaProvider } from "../src/providers/ollama.js";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.js";
import { classifyWorkersAiError, WorkersAiProvider } from "../src/providers/workers-ai.js";
import { sseResponse, stubFetch } from "./helpers.js";

const ctx = () => ({ signal: new AbortController().signal, requestId: "req_1" });
const req = {
  model: "m",
  messages: [
    { role: "system" as const, content: "Be brief." },
    { role: "user" as const, content: "Hi" },
  ],
  temperature: 0.2,
  maxTokens: 64,
  stop: ["END"],
};

async function collect(it: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const text = (events: StreamEvent[]) => events.flatMap((e) => (e.type === "delta" ? [e.text] : [])).join("");
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("AnthropicProvider (official SDK, stubbed fetch)", () => {
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [
      { type: "thinking", thinking: "hmm", signature: "sig" },
      { type: "text", text: "Hello!" },
    ],
    stop_reason: "max_tokens",
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 3 },
  };

  it("maps the request: system prompt, max_tokens, stop sequences, no sampling params", async () => {
    const stub = stubFetch(() => json(message));
    const p = new AnthropicProvider({ apiKey: "sk-test", fetch: stub.fetch });
    const out = await p.chat({ ...req, model: "claude-sonnet-5-5" }, ctx());
    expect(out).toEqual({ content: "Hello!", finishReason: "length", usage: { inputTokens: 12, outputTokens: 3 } });
    const call = stub.calls[0];
    expect(call?.url).toContain("/v1/messages");
    expect(call?.body).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 64,
      messages: [{ role: "user", content: "Hi" }],
      system: "Be brief.",
      stop_sequences: ["END"],
      stream: false,
    });
    expect(call?.headers.get("authorization")).toBe("Bearer sk-test");
  });

  it("merges consecutive turns with the same role", async () => {
    const stub = stubFetch(() => json(message));
    const p = new AnthropicProvider({ apiKey: "sk-test", fetch: stub.fetch });
    await p.chat(
      {
        model: "m",
        messages: [
          { role: "user", content: "a" },
          { role: "user", content: "b" },
        ],
      },
      ctx(),
    );
    expect((stub.calls[0]?.body as { messages: unknown } | undefined)?.messages).toEqual([
      { role: "user", content: "a\n\nb" },
    ]);
  });

  it("parses a streamed response", async () => {
    const ev = (type: string, data: unknown) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
    const stub = stubFetch(() =>
      sseResponse([
        ev("message_start", {
          message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 1 } },
        }),
        ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
        ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hel" } }),
        ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "lo" } }),
        ev("content_block_stop", { index: 0 }),
        ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }),
        ev("message_stop", {}),
      ]),
    );
    const p = new AnthropicProvider({ apiKey: "sk-test", fetch: stub.fetch });
    const events = await collect(p.stream(req, ctx()));
    expect(text(events)).toBe("Hello");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop", usage: { inputTokens: 9, outputTokens: 4 } });
  });

  it("maps 529 overloaded to a retryable error and keeps Retry-After", async () => {
    const stub = stubFetch(() =>
      json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, 529, { "retry-after": "2" }),
    );
    const p = new AnthropicProvider({ apiKey: "sk-test", fetch: stub.fetch });
    const err = await p.chat(req, ctx()).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ status: 529, code: "upstream_overloaded", retryable: true, retryAfterMs: 2000 });
    expect(stub.calls).toHaveLength(1); // the SDK's own retries are off
  });

  it("maps 401 to a non-retryable auth error", async () => {
    const stub = stubFetch(() =>
      json({ type: "error", error: { type: "authentication_error", message: "bad key" } }, 401),
    );
    const p = new AnthropicProvider({ apiKey: "sk-test", fetch: stub.fetch });
    const err = await p.chat(req, ctx()).catch((e) => e);
    expect(err).toMatchObject({ status: 401, code: "upstream_auth_failed", retryable: false, unhealthy: false });
  });

  it("maps a network failure to a retryable unreachable error", async () => {
    const p = new AnthropicProvider({
      apiKey: "sk-test",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const err = await p.chat(req, ctx()).catch((e) => e);
    expect(err).toMatchObject({ code: "upstream_unreachable", retryable: true });
  });
});

describe("OpenAICompatibleProvider", () => {
  it("sends an OpenAI request and reads the reply", async () => {
    const stub = stubFetch(() =>
      json({
        choices: [{ message: { content: "Hi!" }, finish_reason: "length" }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    );
    const p = new OpenAICompatibleProvider({
      id: "llama",
      baseUrl: "http://localhost:8080/v1/",
      apiKey: "k",
      fetch: stub.fetch,
    });
    const out = await p.chat(req, ctx());
    expect(out).toEqual({ content: "Hi!", finishReason: "length", usage: { inputTokens: 5, outputTokens: 2 } });
    expect(stub.calls[0]?.url).toBe("http://localhost:8080/v1/chat/completions");
    expect(stub.calls[0]?.headers.get("authorization")).toBe("Bearer k");
    expect(stub.calls[0]?.body).toMatchObject({
      model: "m",
      max_tokens: 64,
      temperature: 0.2,
      stop: ["END"],
      stream: false,
    });
  });

  it("parses SSE even when chunks split across reads", async () => {
    const stub = stubFetch(() =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\nda',
        'ta: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const p = new OpenAICompatibleProvider({ id: "x", baseUrl: "http://h/v1", fetch: stub.fetch });
    const events = await collect(p.stream(req, ctx()));
    expect(text(events)).toBe("Hello");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop", usage: { inputTokens: 3, outputTokens: 2 } });
  });

  it("maps HTTP errors with their message and Retry-After", async () => {
    const stub = stubFetch(() => json({ error: { message: "slow down" } }, 429, { "retry-after": "1" }));
    const p = new OpenAICompatibleProvider({ id: "x", baseUrl: "http://h/v1", fetch: stub.fetch });
    const err = await p.chat(req, ctx()).catch((e) => e);
    expect(err).toMatchObject({ status: 429, retryable: true, retryAfterMs: 1000 });
    expect(err.message).toContain("slow down");
  });

  it("flags a malformed reply as a bad response", async () => {
    const stub = stubFetch(() => new Response("<html>oops</html>", { status: 200 }));
    const p = new OpenAICompatibleProvider({ id: "x", baseUrl: "http://h/v1", fetch: stub.fetch });
    const err = await p.chat(req, ctx()).catch((e) => e);
    expect(err.code).toBe("upstream_bad_response");
  });

  it("rethrows the abort reason when the call is cancelled", async () => {
    const ctl = new AbortController();
    const reason = new Error("cancelled");
    const p = new OpenAICompatibleProvider({
      id: "x",
      baseUrl: "http://h/v1",
      fetch: async () => {
        ctl.abort(reason);
        throw new DOMException("aborted", "AbortError");
      },
    });
    await expect(p.chat(req, { signal: ctl.signal, requestId: "r" })).rejects.toBe(reason);
  });
});

describe("OllamaProvider", () => {
  it("maps options and reads a non-streaming reply", async () => {
    const stub = stubFetch(() =>
      json({
        message: { role: "assistant", content: "Yo" },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 7,
        eval_count: 1,
      }),
    );
    const p = new OllamaProvider({ baseUrl: "http://127.0.0.1:11434", fetch: stub.fetch, keepAlive: "5m" });
    const out = await p.chat(req, ctx());
    expect(out).toEqual({ content: "Yo", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 1 } });
    expect(stub.calls[0]?.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(stub.calls[0]?.body).toMatchObject({
      model: "m",
      stream: false,
      keep_alive: "5m",
      options: { temperature: 0.2, num_predict: 64, stop: ["END"] },
    });
  });

  it("streams NDJSON", async () => {
    const stub = stubFetch(() =>
      sseResponse([
        '{"message":{"content":"A"},"done":false}\n{"message":{"content":"B"},',
        '"done":false}\n{"message":{"content":""},"done":true,"done_reason":"length","prompt_eval_count":2,"eval_count":2}\n',
      ]),
    );
    const p = new OllamaProvider({ baseUrl: "http://o", fetch: stub.fetch });
    const events = await collect(p.stream(req, ctx()));
    expect(text(events)).toBe("AB");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "length", usage: { inputTokens: 2, outputTokens: 2 } });
  });

  it("reports a connection refusal as unreachable (Ollama not running)", async () => {
    const p = new OllamaProvider({
      baseUrl: "http://o",
      fetch: async () => {
        throw new TypeError("connect ECONNREFUSED");
      },
    });
    const err = await p.chat(req, ctx()).catch((e) => e);
    expect(err).toMatchObject({ code: "upstream_unreachable", retryable: true });
  });
});

describe("WorkersAiProvider", () => {
  it("calls the AI binding and reads the reply", async () => {
    const calls: unknown[] = [];
    const ai = {
      run: async (model: string, inputs: Record<string, unknown>) => {
        calls.push({ model, inputs });
        return { response: "Hi from the edge", usage: { prompt_tokens: 4, completion_tokens: 5 } };
      },
    };
    const p = new WorkersAiProvider(ai);
    const out = await p.chat({ ...req, model: "@cf/meta/llama-3.1-8b-instruct" }, ctx());
    expect(out).toEqual({
      content: "Hi from the edge",
      finishReason: "stop",
      usage: { inputTokens: 4, outputTokens: 5 },
    });
    expect(calls[0]).toMatchObject({
      model: "@cf/meta/llama-3.1-8b-instruct",
      inputs: { max_tokens: 64, temperature: 0.2 },
    });
  });

  it("streams the binding's SSE output", async () => {
    const ai = {
      run: async () =>
        sseResponse(['data: {"response":"Edge "}\n\n', 'data: {"response":"stream"}\n\n', "data: [DONE]\n\n"]).body,
    };
    const events = await collect(new WorkersAiProvider(ai).stream(req, ctx()));
    expect(text(events)).toBe("Edge stream");
  });

  it("classifies binding errors", () => {
    expect(classifyWorkersAiError("w", new Error("3040: Capacity temporarily exceeded"))).toMatchObject({
      retryable: true,
    });
    expect(classifyWorkersAiError("w", new Error("5007: No such model"))).toMatchObject({
      retryable: false,
      code: "upstream_bad_request",
      unhealthy: false,
    });
  });
});
