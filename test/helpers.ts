import type { Provider, Routes } from "../src/core/types.js";
import { Gateway, type GatewayDeps } from "../src/gateway.js";
import { createApp } from "../src/http/app.js";

export const KEY = "test-key-0123456789abcdef";
export const ADMIN = "admin-key-0123456789abcdef";

export interface TestGateway {
  gateway: Gateway;
  app: ReturnType<typeof createApp>;
  logs: string[];
  delays: number[];
}

/** A gateway with test providers, instant backoff and captured logs. */
export function makeGateway(opts: {
  providers: Provider[];
  routes: Routes;
  env?: Record<string, string>;
  deps?: Partial<GatewayDeps>;
}): TestGateway {
  const logs: string[] = [];
  const delays: number[] = [];
  const gateway = new Gateway({
    env: { GATEWAY_API_KEYS: KEY, ADMIN_API_KEY: ADMIN, LOG_LEVEL: "debug", ...opts.env },
    providers: opts.providers,
    routes: opts.routes,
    logSink: (line) => logs.push(line),
    sleep: async (ms) => {
      delays.push(ms);
    },
    random: () => 0.5,
    ...opts.deps,
  });
  return { gateway, app: createApp(gateway), logs, delays };
}

export function chat(
  app: ReturnType<typeof createApp>,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

export const hello = (extra: Record<string, unknown> = {}) => ({
  model: "default",
  messages: [{ role: "user", content: "Say hello" }],
  ...extra,
});

/** Parse an SSE response body into its data payloads. */
export async function readSSE(res: Response): Promise<string[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((block) => block.replace(/^data: /, "").trim())
    .filter(Boolean);
}

/** Build a fetch stub that records calls and replies with the given handler. */
export function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; body: unknown; headers: Headers }[] = [];
  const fn = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, headers: new Headers(init.headers) });
    return handler(url, init);
  };
  return { fetch: fn, calls };
}

export function sseResponse(events: string[], status = 200): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const e of events) controller.enqueue(encoder.encode(e));
        controller.close();
      },
    }),
    { status, headers: { "content-type": "text/event-stream" } },
  );
}

/** Response JSON typed loosely, for assertions. */
// biome-ignore lint/suspicious/noExplicitAny: test assertions read arbitrary JSON
export async function jsonOf(res: Response): Promise<any> {
  return res.json();
}
