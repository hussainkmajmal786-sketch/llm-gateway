# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- MIT license.

## [0.1.0] - 2026-11-28

First release.

### Added

- OpenAI-compatible `POST /v1/chat/completions` (JSON and SSE streaming), `GET /v1/models`, `GET /v1/usage` (admin) and `GET /healthz`.
- Route aliases with fallback chains (`ROUTES_JSON`), plus a `default` route built from the configured providers.
- Retries with exponential backoff and full jitter that honour `Retry-After`; per-attempt and total timeouts.
- Per-provider circuit breaker with half-open trial calls.
- Empty answers treated as failures so the chain moves on.
- Streaming fallback until the first token, and an in-band `stream_interrupted` error if a provider fails mid-answer.
- Providers: Anthropic (official SDK), Cloudflare Workers AI binding, Ollama, any OpenAI-compatible server (`PROVIDERS_JSON`), and mock providers for demos and tests.
- Response cache (in memory or Workers KV), scoped per API key, deterministic requests only by default, with `Cache-Control: no-cache` bypass.
- Per-key token-bucket rate limiting with `x-ratelimit-*` headers.
- Token and cost accounting per request, per key and per model, with a pluggable `UsageSink`.
- Structured JSON logs with secret redaction; prompts are never logged.
- Strict config validation that reports every problem at once and fails closed without client keys.
- Cloudflare Workers entry (`wrangler.toml`), Node entry with graceful shutdown, Dockerfile (non-root, health check) and CI and release workflows.
- `npm run demo`: a simulated provider outage that falls back and opens the circuit.
- 116 tests covering routing, failure modes, providers, HTTP and config, all offline with mock providers.

[0.1.0]: https://github.com/hussainkmajmal786-sketch/llm-gateway/releases/tag/v0.1.0
