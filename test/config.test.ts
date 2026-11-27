import { describe, expect, it } from "vitest";
import { loadConfig, resolveRoutes } from "../src/config.js";
import { ConfigError } from "../src/core/errors.js";
import { Gateway } from "../src/gateway.js";
import { KEY } from "./helpers.js";

const base = { GATEWAY_API_KEYS: KEY };

describe("loadConfig", () => {
  it("has safe defaults", () => {
    const c = loadConfig(base);
    expect(c.retry).toEqual({ maxRetries: 2, baseDelayMs: 250, maxDelayMs: 4000 });
    expect(c.attemptTimeoutMs).toBe(30_000);
    expect(c.rateLimit.rpm).toBe(60);
    expect(c.cache).toMatchObject({ ttlSeconds: 300, onlyDeterministic: true, sharedAcrossKeys: false });
    expect(c.auth.disabled).toBe(false);
    expect(c.anthropic).toBeUndefined();
  });

  it("fails closed: refuses to start without client keys unless auth is explicitly disabled", () => {
    expect(() => loadConfig({})).toThrowError(/GATEWAY_API_KEYS/);
    expect(loadConfig({ AUTH_DISABLED: "true" }).auth.disabled).toBe(true);
  });

  it("rejects short client keys", () => {
    expect(() => loadConfig({ GATEWAY_API_KEYS: "short" })).toThrowError(/at least 16/);
  });

  it("lists every problem at once", () => {
    try {
      loadConfig({ ...base, RETRY_MAX: "lots", LOG_LEVEL: "loud", OLLAMA_BASE_URL: "not a url", ROUTES_JSON: "{bad" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const msg = (e as Error).message;
      for (const name of ["RETRY_MAX", "LOG_LEVEL", "OLLAMA_BASE_URL", "ROUTES_JSON"]) expect(msg).toContain(name);
    }
  });

  it("never echoes secrets in errors", () => {
    try {
      loadConfig({
        ...base,
        ANTHROPIC_API_KEY: "sk-ant-secret-value",
        PROVIDERS_JSON: '[{"id":"x","kind":"anthropic"}]',
      });
    } catch (e) {
      expect((e as Error).message).not.toContain("sk-ant-secret-value");
    }
  });

  it("checks that PROVIDERS_JSON key variables exist", () => {
    const providers = JSON.stringify([
      { id: "vllm", kind: "openai-compatible", baseUrl: "http://vllm:8000/v1", apiKeyEnv: "VLLM_KEY" },
    ]);
    expect(() => loadConfig({ ...base, PROVIDERS_JSON: providers })).toThrowError(/VLLM_KEY/);
    expect(loadConfig({ ...base, PROVIDERS_JSON: providers, VLLM_KEY: "k" }).extraProviders).toHaveLength(1);
  });

  it("merges PRICING_JSON over the defaults", () => {
    const c = loadConfig({
      ...base,
      PRICING_JSON: '{"ollama/llama3.2":{"input":0,"output":0},"claude-sonnet-5-5":{"input":3,"output":15}}',
    });
    expect(c.pricing["claude-sonnet-5-5"]).toEqual({ input: 3, output: 15 });
    expect(c.pricing["claude-haiku-5-5"]).toBeDefined();
  });
});

describe("resolveRoutes", () => {
  it("builds the default route Claude → Workers AI → Ollama from what is available", () => {
    const routes = resolveRoutes(loadConfig(base), [
      { id: "anthropic", defaultModel: "claude-sonnet-5-5" },
      { id: "workers-ai", defaultModel: "@cf/meta/llama-3.1-8b-instruct" },
      { id: "ollama", defaultModel: "llama3.2" },
    ]);
    expect(routes.default?.map((t) => t.provider)).toEqual(["anthropic", "workers-ai", "ollama"]);
  });

  it("parses provider/model strings, keeping slashes in model ids", () => {
    const c = loadConfig({
      ...base,
      ROUTES_JSON: '{"fast":["workers-ai/@cf/meta/llama-3.1-8b-instruct","ollama/llama3.2"]}',
    });
    const routes = resolveRoutes(c, [{ id: "workers-ai" }, { id: "ollama" }]);
    expect(routes.fast).toEqual([
      { provider: "workers-ai", model: "@cf/meta/llama-3.1-8b-instruct" },
      { provider: "ollama", model: "llama3.2" },
    ]);
  });

  it("rejects a route that names a provider that isn't configured", () => {
    const c = loadConfig({ ...base, ROUTES_JSON: '{"x":["openai/gpt"]}' });
    expect(() => resolveRoutes(c, [{ id: "ollama" }])).toThrowError(/isn't configured/);
  });

  it("explains how to add a provider when none are configured", () => {
    expect(() => resolveRoutes(loadConfig(base), [])).toThrowError(/MOCK_PROVIDERS=true/);
  });
});

describe("Gateway from env", () => {
  it("registers Anthropic and Ollama from env and routes them in order", () => {
    const g = new Gateway({
      env: { ...base, ANTHROPIC_API_KEY: "sk-test", OLLAMA_BASE_URL: "http://127.0.0.1:11434" },
      logSink: () => {},
    });
    expect(g.router.resolve("default")).toEqual([
      { provider: "anthropic", model: "claude-sonnet-5-5" },
      { provider: "ollama", model: "llama3.2" },
    ]);
  });

  it("adds Workers AI when the AI binding is present", () => {
    const g = new Gateway({ env: base, ai: { run: async () => ({}) }, logSink: () => {} });
    expect(g.router.resolve("default")[0]?.provider).toBe("workers-ai");
  });

  it("MOCK_PROVIDERS=true gives a keyless setup with a ready-made fallback route", () => {
    const g = new Gateway({ env: { ...base, MOCK_PROVIDERS: "true" }, logSink: () => {} });
    expect(g.router.aliases().sort()).toEqual(["default", "demo-fallback"]);
  });

  it("logs the provider list at start-up without any secret", () => {
    const logs: string[] = [];
    new Gateway({ env: { ...base, ANTHROPIC_API_KEY: "sk-ant-api03-supersecret" }, logSink: (l) => logs.push(l) });
    expect(logs.join("\n")).not.toContain("supersecret");
    expect(logs.join("\n")).toContain("gateway ready");
  });
});
