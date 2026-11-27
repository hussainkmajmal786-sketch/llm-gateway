import { Hono } from "hono";
import { GatewayError } from "../core/errors.js";
import { randomId } from "../core/hash.js";
import { parseChatRequest } from "../core/schema.js";
import { type Gateway, rateLimitHeaders } from "../gateway.js";
import { chunkBody, completionBody, sse, usageChunkBody } from "./openai.js";

type Vars = { Variables: { requestId: string; started: number } };

/**
 * OpenAI-compatible HTTP API on top of a Gateway. Runs unchanged on Node,
 * Cloudflare Workers, Bun and Deno.
 */
export function createApp(gateway: Gateway): Hono<Vars> {
  const app = new Hono<Vars>();
  const { config, logger } = gateway;

  app.use("*", async (c, next) => {
    const requestId = gateway.newRequestId(c.req.header("x-request-id"));
    c.set("requestId", requestId);
    c.set("started", Date.now());
    await next();
    c.header("x-request-id", requestId);
    const origin = c.req.header("origin");
    if (origin && (config.corsOrigins.includes("*") || config.corsOrigins.includes(origin))) {
      c.header("access-control-allow-origin", config.corsOrigins.includes("*") ? "*" : origin);
      c.header(
        "access-control-expose-headers",
        "x-request-id, x-gateway-provider, x-gateway-model, x-gateway-cache, x-gateway-cost-usd",
      );
      c.header("vary", "origin");
    }
  });

  app.options("*", (c) => {
    const origin = c.req.header("origin");
    if (!origin || !(config.corsOrigins.includes("*") || config.corsOrigins.includes(origin))) {
      return c.body(null, 204);
    }
    c.header("access-control-allow-methods", "GET, POST, OPTIONS");
    c.header("access-control-allow-headers", "authorization, content-type, x-request-id, cache-control");
    c.header("access-control-max-age", "600");
    return c.body(null, 204);
  });

  app.get("/healthz", (c) =>
    c.json({ status: "ok", providers: gateway.router.breakerStates(), routes: gateway.router.aliases() }),
  );

  app.get("/v1/models", async (c) => {
    await gateway.authenticate(c.req.header("authorization"));
    const created = Math.floor(Date.now() / 1000);
    return c.json({
      object: "list",
      data: gateway.router.aliases().map((id) => ({ id, object: "model", created, owned_by: "llm-gateway" })),
    });
  });

  app.get("/v1/usage", (c) => {
    gateway.authenticateAdmin(c.req.header("authorization"));
    return c.json(gateway.meter.snapshot());
  });

  app.post("/v1/chat/completions", async (c) => {
    const requestId = c.get("requestId");
    const keyId = await gateway.authenticate(c.req.header("authorization"));
    const bucket = keyId === "anonymous" ? `ip:${clientIp(c.req.raw.headers)}` : keyId;
    const limit = gateway.rateLimit(bucket);
    for (const [k, v] of Object.entries(rateLimitHeaders(limit))) c.header(k, v);

    const body = await readJsonBody(c.req.raw, config.maxBodyBytes);
    const req = parseChatRequest(body);
    const cacheControl = c.req.header("cache-control") ?? "";
    const caller = {
      requestId,
      keyId,
      signal: c.req.raw.signal,
      noCache: /no-cache|no-store/i.test(cacheControl),
    };
    const id = `chatcmpl-${randomId()}`;
    const created = Math.floor(Date.now() / 1000);

    if (!req.stream) {
      const out = await gateway.complete(req, caller);
      c.header("x-gateway-provider", out.target.provider);
      c.header("x-gateway-model", out.target.model);
      c.header("x-gateway-attempts", String(out.attempts));
      c.header("x-gateway-cache", out.cache);
      c.header("x-gateway-cost-usd", out.costUsd.toFixed(8));
      logger.info("request completed", {
        requestId,
        keyId,
        alias: req.alias,
        provider: out.target.provider,
        model: out.target.model,
        status: 200,
        cache: out.cache,
        attempts: out.attempts,
        inputTokens: out.result.usage.inputTokens,
        outputTokens: out.result.usage.outputTokens,
        costUsd: out.costUsd,
        latencyMs: Date.now() - c.get("started"),
      });
      return c.json(completionBody(id, out.target.model, created, out.result));
    }

    const started = await gateway.stream(req, caller);
    const model = started.target.model;
    const encoder = new TextEncoder();
    const iterator = started.events[Symbol.asyncIterator]();
    let sentRole = false;

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) {
            controller.enqueue(encoder.encode(sse("[DONE]")));
            controller.close();
            return;
          }
          const event = next.value;
          if (event.type === "delta") {
            const delta = sentRole ? { content: event.text } : { role: "assistant" as const, content: event.text };
            sentRole = true;
            controller.enqueue(encoder.encode(sse(chunkBody(id, model, created, delta, null))));
            return;
          }
          let out = sse(chunkBody(id, model, created, {}, event.finishReason));
          if (req.includeUsage && event.usage) out += sse(usageChunkBody(id, model, created, event.usage));
          logger.info("request completed", {
            requestId,
            keyId,
            alias: req.alias,
            provider: started.target.provider,
            model,
            status: 200,
            stream: true,
            attempts: started.attempts,
            inputTokens: event.usage?.inputTokens,
            outputTokens: event.usage?.outputTokens,
            latencyMs: Date.now() - c.get("started"),
          });
          controller.enqueue(encoder.encode(out));
        } catch (e) {
          // Headers are already sent, so report the failure in-band, OpenAI style.
          const err =
            e instanceof GatewayError
              ? e
              : new GatewayError({
                  status: 502,
                  type: "server_error",
                  code: "stream_interrupted",
                  message: "The provider stopped mid-stream. Partial output was sent.",
                });
          logger.warn("stream interrupted", { requestId, provider: started.target.provider, error: e });
          controller.enqueue(encoder.encode(sse(err.toJSON()) + sse("[DONE]")));
          controller.close();
        }
      },
      async cancel() {
        await iterator.return?.(undefined);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "x-gateway-provider": started.target.provider,
        "x-gateway-model": model,
        "x-gateway-attempts": String(started.attempts),
        "x-gateway-cache": "bypass",
        ...rateLimitHeaders(limit),
      },
    });
  });

  app.notFound((c) =>
    c.json(
      new GatewayError({
        status: 404,
        type: "invalid_request_error",
        code: "not_found",
        message: `No route for ${c.req.method} ${c.req.path}`,
      }).toJSON(),
      404,
    ),
  );

  app.onError((err, c) => {
    const requestId = c.get("requestId");
    if (err instanceof GatewayError) {
      const level = err.status >= 500 ? "error" : "info";
      logger[level]("request failed", {
        requestId,
        status: err.status,
        code: err.code,
        message: err.message,
        ...(err.attempts ? { attempts: err.attempts } : {}),
        latencyMs: Date.now() - (c.get("started") ?? Date.now()),
      });
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      c.header("x-request-id", requestId);
      return c.json(err.toJSON(), err.status as 400);
    }
    logger.error("unhandled error", { requestId, error: err });
    c.header("x-request-id", requestId);
    return c.json(
      { error: { message: "Internal gateway error.", type: "server_error", code: "internal_error", param: null } },
      500,
    );
  });

  return app;
}

async function readJsonBody(req: Request, maxBytes: number): Promise<unknown> {
  const tooLarge = () =>
    new GatewayError({
      status: 413,
      type: "invalid_request_error",
      code: "request_too_large",
      message: `Request body is larger than ${maxBytes} bytes.`,
    });
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw tooLarge();

  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw tooLarge();
  if (bytes.byteLength === 0) {
    throw new GatewayError({
      status: 400,
      type: "invalid_request_error",
      code: "invalid_json",
      message: "Request body is empty.",
    });
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new GatewayError({
      status: 400,
      type: "invalid_request_error",
      code: "invalid_json",
      message: "Request body is not valid JSON.",
    });
  }
}

function clientIp(headers: Headers): string {
  return headers.get("cf-connecting-ip") ?? headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}
