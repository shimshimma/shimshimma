// lib/logger.ts
// Minimal structured JSON logger for ShimShimma with automatic secret redaction.
import { sanitizeErrorMessage } from "@/core/net-guard";

type LogFields = Record<string, unknown>;

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeErrorMessage(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeErrorMessage(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      if (/(token|secret|password|authorization|cookie|api_?key)/i.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function emit(level: "info" | "warn" | "error", event: string, fields?: LogFields): void {
  const payload: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(fields ? (sanitizeValue(fields) as Record<string, unknown>) : {}),
  };
  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function logWarn(event: string, fields?: LogFields): void {
  emit("warn", event, fields);
}

export function logError(event: string, err?: unknown, fields?: LogFields): void {
  emit("error", event, {
    ...(fields ?? {}),
    ...(err !== undefined ? { error: sanitizeValue(err) } : {}),
  });
}
