/**
 * Simulated provider outage: the primary returns 503 on every call and the
 * gateway falls back to the backup. No API keys or network needed.
 *
 *   npm run demo
 */
import { Gateway } from "../gateway.js";
import { createApp } from "../http/app.js";
import { MockProvider } from "../providers/mock.js";

const primary = new MockProvider({
  id: "primary",
  script: [{ type: "fail", status: 503, message: "simulated outage" }],
});
const backup = new MockProvider({ id: "backup", script: [{ type: "ok", text: "Answer from the backup provider." }] });

const logs: string[] = [];
const gateway = new Gateway({
  env: {
    AUTH_DISABLED: "true",
    LOG_LEVEL: "warn",
    RETRY_BASE_MS: "50",
    RETRY_MAX_DELAY_MS: "200",
    BREAKER_THRESHOLD: "3",
  },
  providers: [primary, backup],
  routes: {
    default: [
      { provider: "primary", model: "big-model" },
      { provider: "backup", model: "small-model" },
    ],
  },
  logSink: (line) => logs.push(line),
});
const app = createApp(gateway);

async function ask(n: number): Promise<void> {
  const res = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "default", messages: [{ role: "user", content: "Are you up?" }] }),
  });
  const body = (await res.json()) as { choices?: { message: { content: string } }[] };
  console.log(
    `request ${n}: HTTP ${res.status}, served by ${res.headers.get("x-gateway-provider")} after ${res.headers.get("x-gateway-attempts")} attempt(s): ${body.choices?.[0]?.message.content}`,
  );
}

console.log("Primary is down. Sending 3 requests...\n");
for (let i = 1; i <= 3; i++) await ask(i);
console.log(`\nPrimary calls: ${primary.calls.length}, backup calls: ${backup.calls.length}`);
console.log("Circuit breakers:", JSON.stringify(gateway.router.breakerStates()));
console.log("Requests 2 and 3 skipped the primary: its circuit opened after 3 failed calls.");
console.log(`\nFirst structured log line:\n${logs[0]}`);
