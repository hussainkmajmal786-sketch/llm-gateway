import type { KVLike } from "../core/cache.js";
import { ConfigError } from "../core/errors.js";
import { Gateway } from "../gateway.js";
import { createApp } from "../http/app.js";
import type { AiBinding } from "../providers/workers-ai.js";

/** Bindings from wrangler.toml; everything else is a string var or secret. */
export interface WorkerEnv {
  AI?: AiBinding;
  CACHE?: KVLike;
  [name: string]: unknown;
}

let app: ReturnType<typeof createApp> | undefined;

/** Build once per isolate so the cache, rate limiter and circuit breakers persist between requests. */
function getApp(env: WorkerEnv): ReturnType<typeof createApp> {
  if (!app) {
    const vars = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    const gateway = new Gateway({
      env: vars,
      ...(env.AI ? { ai: env.AI } : {}),
      ...(env.CACHE ? { kv: env.CACHE } : {}),
    });
    app = createApp(gateway);
  }
  return app;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: unknown): Promise<Response> {
    try {
      return await getApp(env).fetch(request, env, ctx as never);
    } catch (e) {
      if (e instanceof ConfigError) {
        console.error(JSON.stringify({ level: "error", msg: "invalid configuration", detail: e.message }));
        return Response.json(
          {
            error: {
              message: "Gateway is misconfigured. Check the Worker logs.",
              type: "server_error",
              code: "config_error",
              param: null,
            },
          },
          { status: 500 },
        );
      }
      throw e;
    }
  },
};
