import { parseNDJSON } from "../core/sse.js";
import type { CallContext, ChatRequest, ChatResult, FinishReason, Provider, StreamEvent } from "../core/types.js";
import { type FetchLike, joinUrl, postJson } from "./http.js";
import { badPayload, readJson } from "./openai-compatible.js";

export interface OllamaProviderOptions {
  id?: string;
  /** e.g. `http://127.0.0.1:11434` */
  baseUrl: string;
  fetch?: FetchLike;
  /** How long Ollama keeps the model loaded after a call, e.g. "5m". */
  keepAlive?: string;
}

interface OllamaChunk {
  message?: { content?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

/** Local models through Ollama's native /api/chat endpoint. */
export class OllamaProvider implements Provider {
  readonly id: string;
  readonly kind = "ollama";
  private readonly url: string;
  private readonly fetch: FetchLike;
  private readonly keepAlive: string | undefined;

  constructor(opts: OllamaProviderOptions) {
    this.id = opts.id ?? "ollama";
    this.url = joinUrl(opts.baseUrl, "api/chat");
    this.fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.keepAlive = opts.keepAlive;
  }

  private body(req: ChatRequest, stream: boolean) {
    const options: Record<string, unknown> = {};
    if (req.temperature !== undefined) options.temperature = req.temperature;
    if (req.topP !== undefined) options.top_p = req.topP;
    if (req.maxTokens !== undefined) options.num_predict = req.maxTokens;
    if (req.stop) options.stop = req.stop;
    return {
      model: req.model,
      messages: req.messages,
      stream,
      ...(Object.keys(options).length > 0 ? { options } : {}),
      ...(this.keepAlive ? { keep_alive: this.keepAlive } : {}),
    };
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResult> {
    const res = await postJson(this.id, this.fetch, this.url, this.body(req, false), {}, ctx.signal);
    const json = (await readJson(res, this.id, ctx.signal)) as OllamaChunk;
    if (json.error) throw badPayload(this.id, json.error);
    return {
      content: json.message?.content ?? "",
      finishReason: mapDone(json.done_reason),
      usage: { inputTokens: json.prompt_eval_count ?? 0, outputTokens: json.eval_count ?? 0 },
    };
  }

  async *stream(req: ChatRequest, ctx: CallContext): AsyncGenerator<StreamEvent> {
    const res = await postJson(this.id, this.fetch, this.url, this.body(req, true), {}, ctx.signal);
    if (!res.body) throw badPayload(this.id, "empty stream body");
    for await (const raw of parseNDJSON(res.body, ctx.signal)) {
      const chunk = raw as OllamaChunk;
      if (chunk.error) throw badPayload(this.id, chunk.error);
      const text = chunk.message?.content;
      if (text) yield { type: "delta", text };
      if (chunk.done) {
        yield {
          type: "done",
          finishReason: mapDone(chunk.done_reason),
          usage: { inputTokens: chunk.prompt_eval_count ?? 0, outputTokens: chunk.eval_count ?? 0 },
        };
        return;
      }
    }
    yield { type: "done", finishReason: "stop" };
  }
}

function mapDone(reason: string | undefined): FinishReason {
  return reason === "length" ? "length" : "stop";
}
