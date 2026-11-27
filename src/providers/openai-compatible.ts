import { ProviderError } from "../core/errors.js";
import { parseSSE } from "../core/sse.js";
import type {
  CallContext,
  ChatRequest,
  ChatResult,
  FinishReason,
  Provider,
  StreamEvent,
  TokenUsage,
} from "../core/types.js";
import { type FetchLike, joinUrl, postJson } from "./http.js";

export interface OpenAICompatibleOptions {
  id: string;
  /** Base URL that ends before `/chat/completions`, e.g. `http://localhost:8080/v1`. */
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetch?: FetchLike;
  kind?: string;
}

interface OpenAIChoice {
  message?: { content?: string | null };
  delta?: { content?: string | null };
  finish_reason?: string | null;
}
interface OpenAIResponse {
  choices?: OpenAIChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

/**
 * Any server that speaks the OpenAI Chat Completions API: llama.cpp, vLLM,
 * LM Studio, the Workers AI REST endpoint, OpenRouter and so on.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  readonly kind: string;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly fetch: FetchLike;

  constructor(opts: OpenAICompatibleOptions) {
    this.id = opts.id;
    this.kind = opts.kind ?? "openai-compatible";
    this.url = joinUrl(opts.baseUrl, "chat/completions");
    this.headers = { ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}), ...opts.headers };
    this.fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  private body(req: ChatRequest, stream: boolean) {
    return {
      model: req.model,
      messages: req.messages,
      ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
      ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
      ...(req.topP === undefined ? {} : { top_p: req.topP }),
      ...(req.stop ? { stop: req.stop } : {}),
      ...(req.user ? { user: req.user } : {}),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResult> {
    const res = await postJson(this.id, this.fetch, this.url, this.body(req, false), this.headers, ctx.signal);
    const json = (await readJson(res, this.id, ctx.signal)) as OpenAIResponse;
    const choice = json.choices?.[0];
    if (!choice) throw badPayload(this.id, "no choices in response");
    return {
      content: choice.message?.content ?? "",
      finishReason: mapFinish(choice.finish_reason),
      usage: mapUsage(json.usage),
    };
  }

  async *stream(req: ChatRequest, ctx: CallContext): AsyncGenerator<StreamEvent> {
    const res = await postJson(this.id, this.fetch, this.url, this.body(req, true), this.headers, ctx.signal);
    if (!res.body) throw badPayload(this.id, "empty stream body");
    let finishReason: FinishReason = "stop";
    let usage: TokenUsage | undefined;
    for await (const data of parseSSE(res.body, ctx.signal)) {
      if (data === "[DONE]") break;
      let chunk: OpenAIResponse;
      try {
        chunk = JSON.parse(data) as OpenAIResponse;
      } catch {
        throw badPayload(this.id, "malformed stream chunk");
      }
      const choice = chunk.choices?.[0];
      const text = choice?.delta?.content;
      if (text) yield { type: "delta", text };
      if (choice?.finish_reason) finishReason = mapFinish(choice.finish_reason);
      if (chunk.usage) usage = mapUsage(chunk.usage);
    }
    yield { type: "done", finishReason, ...(usage ? { usage } : {}) };
  }
}

export function mapFinish(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    default:
      return "stop";
  }
}

function mapUsage(usage: OpenAIResponse["usage"]): TokenUsage {
  return { inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0 };
}

export async function readJson(res: Response, provider: string, signal: AbortSignal): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    if (signal.aborted) throw signal.reason;
    throw badPayload(provider, "response was not valid JSON");
  }
}

export function badPayload(provider: string, detail: string): ProviderError {
  return new ProviderError({
    provider,
    code: "upstream_bad_response",
    message: `${provider} sent an unexpected response: ${detail}`,
    retryable: true,
  });
}
