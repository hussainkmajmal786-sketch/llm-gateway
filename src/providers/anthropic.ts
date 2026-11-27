import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "@anthropic-ai/sdk";
import { networkError, ProviderError, providerErrorFromStatus, timeoutError } from "../core/errors.js";
import type { CallContext, ChatRequest, ChatResult, FinishReason, Provider, StreamEvent } from "../core/types.js";
import type { FetchLike } from "./http.js";

export interface AnthropicProviderOptions {
  id?: string;
  apiKey: string;
  baseURL?: string;
  /** Used when the client sends no max_tokens. */
  defaultMaxTokens?: number;
  /** Hard cap on one HTTP call inside the SDK; the router's own timeout is usually shorter. */
  timeoutMs?: number;
  fetch?: FetchLike;
}

const STOP_REASONS: Record<string, FinishReason> = {
  end_turn: "stop",
  stop_sequence: "stop",
  pause_turn: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  refusal: "content_filter",
  tool_use: "tool_calls",
};

/**
 * Claude via the official Anthropic SDK. SDK retries are off: the router owns
 * retries and fallback so behaviour is the same for every provider.
 */
export class AnthropicProvider implements Provider {
  readonly id: string;
  readonly kind = "anthropic";
  private readonly client: Anthropic;
  private readonly defaultMaxTokens: number;

  constructor(opts: AnthropicProviderOptions) {
    this.id = opts.id ?? "anthropic";
    this.defaultMaxTokens = opts.defaultMaxTokens ?? 16000;
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      maxRetries: 0,
      timeout: opts.timeoutMs ?? 120_000,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch as typeof fetch } : {}),
    });
  }

  private params(req: ChatRequest) {
    const system = req.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const messages = mergeTurns(req.messages.filter((m) => m.role !== "system"));
    // Sampling parameters (temperature, top_p) are not sent: the API version
    // this SDK pins rejects them, and Claude's defaults are tuned per model.
    return {
      model: req.model,
      max_tokens: req.maxTokens ?? this.defaultMaxTokens,
      messages,
      ...(system ? { system } : {}),
      ...(req.stop && req.stop.length > 0 ? { stop_sequences: req.stop } : {}),
    };
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResult> {
    try {
      const message = await this.client.messages.create({ ...this.params(req), stream: false }, { signal: ctx.signal });
      const content = message.content
        .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
        .map((block) => block.text)
        .join("");
      return {
        content,
        finishReason: STOP_REASONS[message.stop_reason ?? "end_turn"] ?? "stop",
        usage: { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens },
      };
    } catch (e) {
      throw this.mapError(e, ctx.signal);
    }
  }

  async *stream(req: ChatRequest, ctx: CallContext): AsyncGenerator<StreamEvent> {
    let inputTokens = 0;
    let outputTokens = 0;
    let finishReason: FinishReason = "stop";
    try {
      const events = await this.client.messages.create({ ...this.params(req), stream: true }, { signal: ctx.signal });
      for await (const event of events) {
        if (event.type === "message_start") {
          inputTokens = event.message.usage.input_tokens;
          outputTokens = event.message.usage.output_tokens;
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "delta", text: event.delta.text };
        } else if (event.type === "message_delta") {
          outputTokens = event.usage.output_tokens;
          if (typeof event.usage.input_tokens === "number") inputTokens = event.usage.input_tokens;
          if (event.delta.stop_reason) finishReason = STOP_REASONS[event.delta.stop_reason] ?? "stop";
        }
      }
    } catch (e) {
      throw this.mapError(e, ctx.signal);
    }
    yield { type: "done", finishReason, usage: { inputTokens, outputTokens } };
  }

  private mapError(e: unknown, signal: AbortSignal): unknown {
    if (signal.aborted) return signal.reason;
    if (e instanceof ProviderError) return e;
    if (e instanceof APIConnectionTimeoutError) return timeoutError(this.id, 0);
    if (e instanceof APIUserAbortError) return signal.reason ?? e;
    if (e instanceof APIConnectionError) return networkError(this.id, e);
    if (e instanceof APIError && typeof e.status === "number") {
      return providerErrorFromStatus(this.id, e.status, e.apiMessage ?? e.message, e.headers?.get("retry-after"));
    }
    return e;
  }
}

/** Claude needs alternating user/assistant turns starting with user; merge neighbours with the same role. */
function mergeTurns(messages: { role: string; content: string }[]): { role: "user" | "assistant"; content: string }[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "assistant" : "user";
    const last = out[out.length - 1];
    if (last && last.role === role) last.content = `${last.content}\n\n${m.content}`;
    else out.push({ role, content: m.content });
  }
  if (out[0]?.role === "assistant") out.unshift({ role: "user", content: "(conversation continues)" });
  return out;
}
