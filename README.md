# LLM Gateway

One OpenAI-compatible endpoint in front of Claude, Cloudflare Workers AI, Ollama and any OpenAI-style server. If a provider goes down, slows down or returns nothing, the gateway retries with backoff and then moves to the next provider in the chain, so your app keeps getting answers.

Day 1 of *30 Days, 30 AI Automation Tools*. Later tools (prompt versioning, cost meter, RAG kit, eval harness) build on this package.

- **Fallback chains** per model alias, with retries (exponential backoff, full jitter, honours `Retry-After`) and per-attempt and total timeouts.
- **Circuit breaker** per provider: after repeated failures it's skipped for a cooldown, then one trial call decides whether it's back.
- **Empty answers count as failures**, so a provider that returns blank text doesn't win.
- **Streaming** (SSE) that falls back until the first token arrives.
- **Response cache** (in memory, or Workers KV) for deterministic requests, scoped per API key.
- **Rate limits** per API key (token bucket).
- **Usage and cost**: tokens and USD per request, per key and per model, in headers, logs and `GET /v1/usage`.
- **Structured JSON logs** with secrets redacted and no prompt text.
- Runs on **Cloudflare Workers**, **Node 22+** and **Docker** from the same code.

## Install

```bash
git clone https://github.com/hussainkmajmal786-sketch/llm-gateway && cd llm-gateway
npm install
```

Requires Node 22 or newer. To deploy on Workers you also need a Cloudflare account and `npx wrangler login`.

## Quick start

No API keys needed: the built-in mock providers include one that is always down.

```bash
npm run demo
```

```
request 1: HTTP 200, served by backup after 4 attempt(s): Answer from the backup provider.
request 2: HTTP 200, served by backup after 1 attempt(s): Answer from the backup provider.
request 3: HTTP 200, served by backup after 1 attempt(s): Answer from the backup provider.
Requests 2 and 3 skipped the primary: its circuit opened after 3 failed calls.
```

![Terminal running npm run demo and npm test: the primary provider is down, all three requests are served by the backup, the primary's circuit opens, and 116 tests pass](docs/demo.png)

*The outage demo and the test suite: the backup answers every request, and the primary is skipped once its circuit opens.*

Run the server with real providers:

```bash
cp .env.example .env      # set GATEWAY_API_KEYS, plus ANTHROPIC_API_KEY and/or OLLAMA_BASE_URL
npm run build && npm start
# listening on http://127.0.0.1:8787
```

## Example

Any OpenAI client works. Point it at the gateway and use a route alias as the model.

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"Summarise this in one line: ..."}]}'
```

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://127.0.0.1:8787/v1", apiKey: process.env.GATEWAY_KEY });
const reply = await client.chat.completions.create({
  model: "default",
  messages: [{ role: "user", content: "Write a haiku about retries." }],
});
console.log(reply.choices[0].message.content);
```

Every response says what happened:

| Header | Meaning |
| --- | --- |
| `x-gateway-provider`, `x-gateway-model` | Who answered |
| `x-gateway-attempts` | Provider calls made, retries included |
| `x-gateway-cache` | `hit`, `miss` or `bypass` |
| `x-gateway-cost-usd` | Cost of this request |
| `x-request-id` | Correlates with the logs (send your own to trace) |
| `x-ratelimit-limit`, `x-ratelimit-remaining` | Your per-minute budget |

Use the library directly, without HTTP:

```ts
import { Gateway } from "@30-tools/llm-gateway";

const gateway = new Gateway({ env: process.env });
const out = await gateway.complete(
  { alias: "default", messages: [{ role: "user", content: "Hi" }], stream: false, includeUsage: false },
  { requestId: "job-42", keyId: "batch" },
);
console.log(out.target, out.result.content, out.costUsd);
```

## Routing

A client's `model` is a route alias. Each alias is a fallback chain, tried in order:

```bash
ROUTES_JSON='{
  "default": ["anthropic/claude-sonnet-5-5", "workers-ai/@cf/meta/llama-3.1-8b-instruct", "ollama/llama3.2"],
  "cheap":   ["anthropic/claude-haiku-5-5", "ollama/llama3.2"]
}'
```

Without `ROUTES_JSON`, `default` is built from whatever is configured, in the order Claude, Workers AI, Ollama. A client can also pin one provider with `"model": "ollama/llama3.2"` (no fallback).

For each target the gateway:

1. Skips it if its circuit is open.
2. Calls it with a per-attempt timeout (`ATTEMPT_TIMEOUT_MS`).
3. On a retryable failure (timeout, network error, 408, 409, 425, 429, 5xx, 529) waits with backoff and tries again, up to `RETRY_MAX` times.
4. On any other failure (bad key, unknown model, empty answer) moves straight to the next target.

If every target fails the client gets `502 all_providers_failed` with each attempt listed in the logs, `503` with `Retry-After` when all circuits are open, `504` when `TOTAL_TIMEOUT_MS` runs out, or `400` when every provider rejected the request as invalid.

## Providers

| Provider | How to enable | Notes |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | Official Anthropic SDK. Default model `claude-sonnet-5-5`. |
| `workers-ai` | `AI` binding in `wrangler.toml` | No key needed inside a Worker. |
| `ollama` | `OLLAMA_BASE_URL` | Native `/api/chat`, local and free. |
| any OpenAI-compatible server | `PROVIDERS_JSON` | llama.cpp, vLLM, LM Studio, OpenRouter... |
| `mock`, `mock-down` | `MOCK_PROVIDERS=true` | For trying it out and tests. |

```bash
PROVIDERS_JSON='[{"id":"vllm","kind":"openai-compatible","baseUrl":"http://localhost:8000/v1","apiKeyEnv":"VLLM_API_KEY"}]'
```

Keys are always read from environment variables or Wrangler secrets, never from `PROVIDERS_JSON` itself.

## Configuration

All settings are environment variables with safe defaults; `.env.example` lists every one. The gateway refuses to start on invalid config and lists every problem at once.

| Variable | Default | |
| --- | --- | --- |
| `GATEWAY_API_KEYS` | required | Comma-separated client keys, 16+ characters each |
| `AUTH_DISABLED` | `false` | Local use only |
| `ADMIN_API_KEY` | unset | Enables `GET /v1/usage` |
| `RETRY_MAX` / `RETRY_BASE_MS` / `RETRY_MAX_DELAY_MS` | `2` / `250` / `4000` | Retries per target |
| `ATTEMPT_TIMEOUT_MS` / `TOTAL_TIMEOUT_MS` | `30000` / `90000` | Per call / whole chain |
| `BREAKER_THRESHOLD` / `BREAKER_COOLDOWN_MS` | `5` / `30000` | Circuit breaker |
| `CACHE_TTL_SECONDS` | `300` | `0` turns the cache off |
| `CACHE_ONLY_DETERMINISTIC` | `true` | Only cache `temperature: 0` |
| `RATE_LIMIT_RPM` / `RATE_LIMIT_BURST` | `60` / `60` | Per key; `0` turns it off |
| `MAX_BODY_BYTES` | `1048576` | Larger bodies get `413` |
| `PRICING_JSON` | built in | USD per 1M tokens, e.g. `{"ollama/llama3.2":{"input":0,"output":0}}` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `CORS_ALLOW_ORIGINS` | unset | Comma-separated, or `*` |

Send `Cache-Control: no-cache` to skip the cache for one request.

## Deploy

**Cloudflare Workers**

```bash
npx wrangler login
npx wrangler secret put GATEWAY_API_KEYS
npx wrangler secret put ANTHROPIC_API_KEY     # optional; Workers AI works without it
npx wrangler deploy
```

For a cache shared across regions, create a KV namespace and bind it as `CACHE` (see `wrangler.toml`).

**Docker**

```bash
docker build -t llm-gateway .
docker run -p 8787:8787 --env-file .env llm-gateway
```

The image runs as a non-root user and has a health check on `/healthz`. To reach Ollama on the host, set `OLLAMA_BASE_URL=http://host.docker.internal:11434`.

## Endpoints

| Method and path | Auth | |
| --- | --- | --- |
| `POST /v1/chat/completions` | client key | OpenAI Chat Completions, with `stream: true` and `stream_options.include_usage` |
| `GET /v1/models` | client key | Route aliases |
| `GET /v1/usage` | admin key | Requests, tokens and cost since start, by key and by model |
| `GET /healthz` | none | Circuit state of each provider |

Errors use the OpenAI shape: `{"error":{"message","type","code","param"}}`.

## Development

```bash
npm test            # 116 tests, all with mock providers and stubbed HTTP; no keys, no network
npm run lint        # Biome
npm run typecheck
npm run check       # everything CI runs
npx wrangler dev    # run the Worker locally (put vars in .dev.vars)
```

`src/core` holds the provider-neutral parts (router, retry, breaker, cache, rate limit, usage, logger), `src/providers` the adapters, `src/http` the OpenAI-style API and `src/entry` the Worker and Node entry points. A new provider is one class with `chat()` and `stream()` (see `src/core/types.ts`); a new usage destination is one `UsageSink`.

## Limits

- **Text chat only in v0.1.0.** Tool calling, images, JSON mode and logprobs return a clear `400 unsupported_parameter` instead of being silently dropped.
- **Sampling settings don't reach Claude.** The Anthropic SDK version used here pins an API version that rejects `temperature` and `top_p`, so they're dropped for Claude and still sent to other providers.
- **Streams fall back only before the first token.** If a provider breaks mid-answer, the client gets the partial text and an error event, not a spliced answer from another model.
- **Rate limits, circuit breakers and the in-memory cache are per process** (per isolate on Workers). Use the KV cache, and Durable Objects or the Workers rate-limiting binding, for global limits.
- **Usage totals reset on restart.** Plug a `UsageSink` in to keep them (the Day 5 cost meter does this).
- **Costs are estimates** from the price table; update `PRICING_JSON` when prices change. Streams that report no usage are estimated at about 4 characters per token.

## License

[MIT](LICENSE)
