import { serve } from "@hono/node-server";
import { ConfigError } from "../core/errors.js";
import { Gateway } from "../gateway.js";
import { createApp } from "../http/app.js";

function main(): void {
  let gateway: Gateway;
  try {
    gateway = new Gateway({ env: process.env });
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }

  const port = Number(process.env.PORT ?? 8787);
  const hostname = process.env.HOST ?? "127.0.0.1";
  const server = serve({ fetch: createApp(gateway).fetch, port, hostname }, (info) => {
    gateway.logger.info("listening", { url: `http://${hostname}:${info.port}` });
  });

  const shutdown = (signal: string) => {
    gateway.logger.info("shutting down", { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main();
