import { z } from "zod";
import { badRequest, type GatewayError } from "./errors.js";
import type { ChatMessage, Role } from "./types.js";

const TextPart = z.object({ type: z.literal("text"), text: z.string() });

const Message = z.object({
  role: z.enum(["system", "developer", "user", "assistant"]),
  content: z.union([z.string(), z.array(TextPart).min(1)]),
  name: z.string().max(64).optional(),
});

/** The subset of the OpenAI Chat Completions request this gateway accepts. */
export const ChatCompletionRequestSchema = z.looseObject({
  model: z.string().min(1).max(200),
  messages: z.array(Message).min(1).max(1000),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().max(128_000).optional(),
  max_completion_tokens: z.number().int().positive().max(128_000).optional(),
  stop: z.union([z.string().min(1), z.array(z.string().min(1)).max(4)]).optional(),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  user: z.string().max(256).optional(),
  n: z.literal(1).optional(),
});

export type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;

/** Fields we know about but do not support in v0.1.0; rejected loudly instead of silently ignored. */
const UNSUPPORTED_FIELDS = ["tools", "tool_choice", "functions", "function_call", "response_format", "logprobs"];

export interface NormalizedRequest {
  alias: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  user?: string;
  stream: boolean;
  includeUsage: boolean;
}

/** Validate an untrusted JSON body and normalize it, or throw a 400 GatewayError. */
export function parseChatRequest(body: unknown): NormalizedRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("Request body must be a JSON object.", "invalid_body");
  }
  for (const field of UNSUPPORTED_FIELDS) {
    if (field in body && (body as Record<string, unknown>)[field] !== undefined) {
      throw badRequest(`'${field}' is not supported by this gateway yet.`, "unsupported_parameter", field);
    }
  }
  const parsed = ChatCompletionRequestSchema.safeParse(body);
  if (!parsed.success) throw zodToGatewayError(parsed.error);
  const req = parsed.data;

  const messages: ChatMessage[] = req.messages.map((m) => ({
    role: (m.role === "developer" ? "system" : m.role) as Role,
    content: typeof m.content === "string" ? m.content : m.content.map((p) => p.text).join(""),
  }));
  if (!messages.some((m) => m.role === "user")) {
    throw badRequest("At least one message must have role 'user'.", "invalid_messages", "messages");
  }
  if (messages.every((m) => m.content.trim() === "")) {
    throw badRequest("All messages are empty.", "invalid_messages", "messages");
  }

  const maxTokens = req.max_completion_tokens ?? req.max_tokens;
  const stop = req.stop === undefined ? undefined : Array.isArray(req.stop) ? req.stop : [req.stop];
  return {
    alias: req.model,
    messages,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
    ...(req.top_p === undefined ? {} : { topP: req.top_p }),
    ...(stop === undefined ? {} : { stop }),
    ...(req.user === undefined ? {} : { user: req.user }),
    stream: req.stream ?? false,
    includeUsage: req.stream_options?.include_usage ?? false,
  };
}

function zodToGatewayError(error: z.ZodError): GatewayError {
  const issue = error.issues[0];
  const path = issue?.path.join(".") ?? "";
  const message = issue ? `Invalid '${path || "body"}': ${issue.message}` : "Invalid request body.";
  return badRequest(message, "invalid_parameter", path || undefined);
}
