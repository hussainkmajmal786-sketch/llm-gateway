import { providerErrorFromStatus } from "../core/errors.js";
import type {
  CallContext,
  ChatRequest,
  ChatResult,
  FinishReason,
  Provider,
  StreamEvent,
  TokenUsage,
} from "../core/types.js";

/** What the mock does on one call. */
export type MockBehavior =
  | { type: "ok"; text: string; usage?: TokenUsage; finishReason?: FinishReason; failMidStream?: boolean }
  | { type: "fail"; status: number; message?: string; retryAfter?: string }
  | { type: "timeout" }
  | { type: "empty" }
  | { type: "throw"; error: unknown };

export interface MockProviderOptions {
  id?: string;
  /** Behaviours used in order, one per call; the last one repeats. */
  script?: MockBehavior[];
  /** Simulated latency per call (and per chunk when streaming). */
  delayMs?: number;
}

/**
 * Deterministic in-process provider for tests, demos and local development.
 * Never makes a network call.
 */
export class MockProvider implements Provider {
  readonly id: string;
  readonly kind = "mock";
  readonly calls: ChatRequest[] = [];
  private readonly script: MockBehavior[];
  private readonly delayMs: number;

  constructor(opts: MockProviderOptions = {}) {
    this.id = opts.id ?? "mock";
    this.script =
      opts.script && opts.script.length > 0 ? opts.script : [{ type: "ok", text: "Hello from the mock provider." }];
    this.delayMs = opts.delayMs ?? 0;
  }

  private next(req: ChatRequest): MockBehavior {
    this.calls.push(req);
    const index = Math.min(this.calls.length - 1, this.script.length - 1);
    return this.script[index] as MockBehavior;
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResult> {
    const behavior = this.next(req);
    await wait(this.delayMs, ctx.signal);
    switch (behavior.type) {
      case "ok":
        return {
          content: behavior.text,
          finishReason: behavior.finishReason ?? "stop",
          usage: behavior.usage ?? estimateUsage(req, behavior.text),
        };
      case "empty":
        return { content: "", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 0 } };
      case "timeout":
        return hang(ctx.signal);
      case "fail":
        throw providerErrorFromStatus(
          this.id,
          behavior.status,
          behavior.message ?? "mock failure",
          behavior.retryAfter,
        );
      case "throw":
        throw behavior.error;
    }
  }

  async *stream(req: ChatRequest, ctx: CallContext): AsyncGenerator<StreamEvent> {
    const behavior = this.next(req);
    await wait(this.delayMs, ctx.signal);
    switch (behavior.type) {
      case "ok": {
        const chunks = behavior.text.match(/\S+\s*/g) ?? [behavior.text];
        for (const [i, chunk] of chunks.entries()) {
          if (i > 0) await wait(this.delayMs, ctx.signal);
          yield { type: "delta", text: chunk };
          if (behavior.failMidStream && i === 0) {
            throw providerErrorFromStatus(this.id, 500, "mock stream broke mid-way");
          }
        }
        yield {
          type: "done",
          finishReason: behavior.finishReason ?? "stop",
          usage: behavior.usage ?? estimateUsage(req, behavior.text),
        };
        return;
      }
      case "empty":
        yield { type: "done", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 0 } };
        return;
      case "timeout":
        await hang(ctx.signal);
        return;
      case "fail":
        throw providerErrorFromStatus(
          this.id,
          behavior.status,
          behavior.message ?? "mock failure",
          behavior.retryAfter,
        );
      case "throw":
        throw behavior.error;
    }
  }
}

/** Rough token estimate (~4 characters per token) so cost tracking has numbers to work with. */
function estimateUsage(req: ChatRequest, text: string): TokenUsage {
  const input = req.messages.reduce((n, m) => n + m.content.length, 0);
  return { inputTokens: Math.max(1, Math.ceil(input / 4)), outputTokens: Math.max(1, Math.ceil(text.length / 4)) };
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return signal.aborted ? Promise.reject(signal.reason) : Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

function hang(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}
