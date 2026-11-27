/**
 * Structured JSON logger with secret redaction. One line per event, safe to
 * ship to Workers Logs, Docker logs or any log pipeline.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

const SECRET_KEY = /(authorization|api[-_]?key|apikey|secret|password|token|cookie)/i;
const SECRET_VALUE = [/sk-ant-[A-Za-z0-9_-]{8,}/g, /sk-[A-Za-z0-9_-]{16,}/g, /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi];

export const REDACTED = "[REDACTED]";

/** Deep-copy `value`, replacing secrets by key name or by known token shapes. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") {
    let out = value;
    for (const re of SECRET_VALUE) out = out.replace(re, REDACTED);
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redact(value.message, depth + 1) };
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Token counters such as `inputTokens` are metrics, not secrets.
      out[k] = SECRET_KEY.test(k) && !/tokens?$/i.test(k.replace(/[-_]/g, "")) ? REDACTED : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function createLogger(
  opts: { level?: LogLevel; sink?: (line: string) => void; base?: Record<string, unknown>; now?: () => Date } = {},
): Logger {
  const min = LEVELS[opts.level ?? "info"];
  const sink = opts.sink ?? ((line: string) => console.log(line));
  const now = opts.now ?? (() => new Date());
  const base = opts.base ?? {};

  const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (LEVELS[level] < min) return;
    const record = redact({ ts: now().toISOString(), level, msg, ...base, ...fields });
    try {
      sink(JSON.stringify(record));
    } catch {
      // Never let logging break a request.
    }
  };

  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (fields) =>
      createLogger({
        level: opts.level ?? "info",
        sink,
        now,
        base: { ...base, ...fields },
      }),
  };
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};
