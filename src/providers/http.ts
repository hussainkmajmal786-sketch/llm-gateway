import { networkError, providerErrorFromStatus } from "../core/errors.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * POST JSON and return the Response, mapping network failures and non-2xx
 * statuses to ProviderError. Aborts are rethrown as-is so the router can tell
 * a timeout from a real failure.
 */
export async function postJson(
  provider: string,
  fetchImpl: FetchLike,
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    throw networkError(provider, e);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw providerErrorFromStatus(
      provider,
      res.status,
      extractMessage(text) || res.statusText,
      res.headers.get("retry-after"),
    );
  }
  return res;
}

/** Pull a readable message out of common error bodies without echoing whole payloads. */
function extractMessage(text: string): string {
  try {
    const json = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof json.error === "string") return json.error;
    if (json.error && typeof json.error === "object" && "message" in json.error) {
      return String((json.error as { message: unknown }).message);
    }
    if (typeof json.message === "string") return json.message;
  } catch {
    // not JSON
  }
  return text;
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}
