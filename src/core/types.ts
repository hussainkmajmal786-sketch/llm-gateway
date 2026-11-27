/**
 * Provider-neutral types shared by every part of the gateway.
 *
 * These are the stable contracts later tools (prompt versioning, cost meter,
 * RAG kit, eval harness) build on: anything that can turn a `ChatRequest`
 * into a `ChatResult` or a stream of `StreamEvent`s is a `Provider`.
 */

export type Role = "system" | "user" | "assistant";

export interface ChatMessage {
  role: Role;
  content: string;
}

/** Normalized request, after validation, sent to one provider target. */
export interface ChatRequest {
  /** Provider-specific model id (already resolved from the route). */
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  /** Opaque end-user id, forwarded where a provider supports it. */
  user?: string;
}

export type FinishReason = "stop" | "length" | "content_filter" | "tool_calls";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ChatResult {
  content: string;
  finishReason: FinishReason;
  usage: TokenUsage;
}

export type StreamEvent =
  | { type: "delta"; text: string }
  | { type: "done"; finishReason: FinishReason; usage?: TokenUsage };

export interface CallContext {
  /** Aborted on per-attempt timeout or client disconnect. Providers must honour it. */
  signal: AbortSignal;
  requestId: string;
}

export interface Provider {
  /** Unique id used in routes, logs and metrics, e.g. "anthropic". */
  readonly id: string;
  /** Adapter kind, e.g. "anthropic", "ollama", "workers-ai". */
  readonly kind: string;
  chat(req: ChatRequest, ctx: CallContext): Promise<ChatResult>;
  stream(req: ChatRequest, ctx: CallContext): AsyncIterable<StreamEvent>;
}

/** One hop in a fallback chain. */
export interface RouteTarget {
  provider: string;
  model: string;
}

export type Routes = Record<string, RouteTarget[]>;

export type AttemptOutcome = "ok" | "error" | "timeout" | "empty" | "skipped_circuit_open";

export interface AttemptRecord {
  provider: string;
  model: string;
  attempt: number;
  outcome: AttemptOutcome;
  latencyMs: number;
  status?: number;
  errorCode?: string;
  message?: string;
}
