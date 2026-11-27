import type { ChatResult } from "./types.js";

export interface CachedEntry {
  result: ChatResult;
  provider: string;
  model: string;
  storedAt: number;
}

export interface ResponseCache {
  get(key: string): Promise<CachedEntry | undefined>;
  set(key: string, value: CachedEntry, ttlSeconds: number): Promise<void>;
}

/** In-process LRU with TTL. Good for Node and per-isolate caching on Workers. */
export class MemoryCache implements ResponseCache {
  private readonly map = new Map<string, { value: CachedEntry; expiresAt: number }>();

  constructor(
    private readonly maxEntries = 1000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(key: string): Promise<CachedEntry | undefined> {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh recency.
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  async set(key: string, value: CachedEntry, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}

/** Minimal shape of a Workers KV namespace, so this file has no Workers types dependency. */
export interface KVLike {
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

/** Cloudflare Workers KV cache, shared across isolates and regions (eventually consistent). */
export class KVCache implements ResponseCache {
  constructor(
    private readonly kv: KVLike,
    private readonly prefix = "llmgw:",
  ) {}

  async get(key: string): Promise<CachedEntry | undefined> {
    try {
      const value = (await this.kv.get(this.prefix + key, "json")) as CachedEntry | null;
      return value ?? undefined;
    } catch {
      return undefined; // A cache miss is always safe.
    }
  }

  async set(key: string, value: CachedEntry, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    try {
      // KV requires a TTL of at least 60 seconds.
      await this.kv.put(this.prefix + key, JSON.stringify(value), { expirationTtl: Math.max(60, ttlSeconds) });
    } catch {
      // Ignore cache write failures.
    }
  }
}
