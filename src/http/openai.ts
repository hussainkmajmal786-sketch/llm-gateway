import type { ChatResult, FinishReason, TokenUsage } from "../core/types.js";

/** OpenAI Chat Completions response shapes, so any OpenAI SDK can talk to the gateway. */

export function completionBody(id: string, model: string, created: number, result: ChatResult) {
  return {
    id,
    object: "chat.completion" as const,
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant" as const, content: result.content },
        finish_reason: result.finishReason,
        logprobs: null,
      },
    ],
    usage: usageBody(result.usage),
  };
}

export function chunkBody(
  id: string,
  model: string,
  created: number,
  delta: { role?: "assistant"; content?: string },
  finishReason: FinishReason | null,
) {
  return {
    id,
    object: "chat.completion.chunk" as const,
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

export function usageChunkBody(id: string, model: string, created: number, usage: TokenUsage) {
  return { id, object: "chat.completion.chunk" as const, created, model, choices: [], usage: usageBody(usage) };
}

export function usageBody(usage: TokenUsage) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
}

export function sse(data: unknown): string {
  return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}
