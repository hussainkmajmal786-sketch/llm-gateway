import { ProviderError } from "../core/errors.js";
import { parseSSE } from "../core/sse.js";
import type { CallContext, ChatRequest, ChatResult, Provider, StreamEvent, TokenUsage } from "../core/types.js";

/** The slice of the Workers AI binding (`env.AI`) this adapter uses. */
export interface AiBinding {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

interface WorkersAiResult {
  response?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Cloudflare Workers AI through the `AI` binding (no API key needed inside a Worker). */
export class WorkersAiProvider implements Provider {
  readonly id: string;
  readonly kind = "workers-ai";

  constructor(
    private readonly ai: AiBinding,
    id = "workers-ai",
  ) {
    this.id = id;
  }

  private inputs(req: ChatRequest, stream: boolean): Record<string, unknown> {
    return {
      messages: req.messages,
      ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
      ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
      ...(req.topP === undefined ? {} : { top_p: req.topP }),
      ...(stream ? { stream: true } : {}),
    };
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResult> {
    const out = (await this.run(req, false, ctx)) as WorkersAiResult | string;
    const result: WorkersAiResult = typeof out === "string" ? { response: out } : out;
    return { content: result.response ?? "", finishReason: "stop", usage: mapUsage(result.usage) };
  }

  async *stream(req: ChatRequest, ctx: CallContext): AsyncGenerator<StreamEvent> {
    const out = await this.run(req, true, ctx);
    if (!(out instanceof ReadableStream)) {
      const result = out as WorkersAiResult;
      if (result.response) yield { type: "delta", text: result.response };
      yield { type: "done", finishReason: "stop", usage: mapUsage(result.usage) };
      return;
    }
    let usage: TokenUsage | undefined;
    for await (const data of parseSSE(out as ReadableStream<Uint8Array>, ctx.signal)) {
      if (data === "[DONE]") break;
      try {
        const chunk = JSON.parse(data) as WorkersAiResult;
        if (chunk.response) yield { type: "delta", text: chunk.response };
        if (chunk.usage) usage = mapUsage(chunk.usage);
      } catch {
        // skip keep-alives and partial lines
      }
    }
    yield { type: "done", finishReason: "stop", ...(usage ? { usage } : {}) };
  }

  private async run(req: ChatRequest, stream: boolean, ctx: CallContext): Promise<unknown> {
    try {
      return await this.ai.run(req.model, this.inputs(req, stream), { signal: ctx.signal });
    } catch (e) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      throw classifyWorkersAiError(this.id, e);
    }
  }
}

/** The binding throws plain Errors; sort them into retryable capacity issues and the rest. */
export function classifyWorkersAiError(provider: string, e: unknown): ProviderError {
  const message = e instanceof Error ? e.message : String(e);
  const badInput = /invalid|not found|unknown model|no such model|bad input|\b40[04]\b/i.test(message);
  const retryable =
    !badInput &&
    /capacity|overloaded|timeout|timed out|rate limit|too many|unavailable|internal|\b(429|50[0234])\b/i.test(message);
  return new ProviderError({
    provider,
    code: badInput ? "upstream_bad_request" : retryable ? "upstream_overloaded" : "upstream_error",
    message: `${provider} failed: ${message.slice(0, 300)}`,
    retryable,
    unhealthy: !badInput,
    cause: e,
  });
}

function mapUsage(usage: WorkersAiResult["usage"]): TokenUsage {
  return { inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0 };
}
