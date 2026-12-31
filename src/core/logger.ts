// lib/logger.ts
// Multi-level structured JSON logger for ShimShimma with automatic secret redaction,
// request correlation helpers, scoped child loggers, and a small in-memory ring buffer
// for the admin Settings UI (CloudWatch receives every emitted JSON line on stdout/stderr).
import crypto from "node:crypto";
import { sanitizeErrorMessage } from "@/core/net-guard";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";
export type LogThreshold = LogLevel | "silent";
export type LogFields = Record<string, unknown>;

export interface LogEventEntry {
  ts: string;
  level: LogLevel;
  event: string;
  component?: string;
  duration_ms?: number;
  fields?: Record<string, unknown>;
}

export interface LogTimer {
  end: (extraFields?: LogFields, level?: LogLevel) => number;
}

export interface ScopedLogger {
  trace: (event: string, fields?: LogFields) => void;
  debug: (event: string, fields?: LogFields) => void;
  info: (event: string, fields?: LogFields) => void;
  warn: (event: string, fields?: LogFields) => void;
  error: (event: string, err?: unknown, fields?: LogFields) => void;
  child: (extraFields: LogFields) => ScopedLogger;
  startTimer: (event: string, fields?: LogFields) => LogTimer;
}

const LOG_LEVEL_RANK: Record<LogThreshold, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  silent: 100,
};

const MAX_LOG_RING_ENTRIES = 100;
const SENSITIVE_KEY_RE =
  /(token|secret|password|authorization|cookie|api_?key|credential|refresh|private_?key|session_?id)/i;

const g = globalThis as typeof globalThis & { __shimshimmaLogRing?: LogEventEntry[] };

function getLogRing(): LogEventEntry[] {
  if (!g.__shimshimmaLogRing) {
    g.__shimshimmaLogRing = [];
  }
  return g.__shimshimmaLogRing;
}

export function getLogLevel(): LogThreshold {
  const raw = (process.env.LOG_LEVEL ?? "").trim().toLowerCase();
  if (
    raw === "trace" ||
    raw === "debug" ||
    raw === "info" ||
    raw === "warn" ||
    raw === "error" ||
    raw === "silent"
  ) {
    return raw;
  }
  return "info";
}

export function isLogLevelEnabled(level: LogLevel): boolean {
  return LOG_LEVEL_RANK[level] >= LOG_LEVEL_RANK[getLogLevel()];
}

function scrubLiteralSecrets(text: string, redactValues?: readonly string[]): string {
  let out = sanitizeErrorMessage(text);
  if (!redactValues || redactValues.length === 0) return out;
  for (const raw of redactValues) {
    if (typeof raw !== "string" || raw.length < 6) continue;
    if (out.includes(raw)) {
      out = out.split(raw).join("[redacted]");
    }
  }
  return out;
}

export function sanitizeLogValue(
  value: unknown,
  depth = 0,
  redactValues?: readonly string[],
): unknown {
  if (depth > 3) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubLiteralSecrets(value, redactValues);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubLiteralSecrets(value.message, redactValues),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1, redactValues));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[redacted]";
      } else if (v !== undefined) {
        out[k] = sanitizeLogValue(v, depth + 1, redactValues);
      }
    }
    return out;
  }
  return scrubLiteralSecrets(String(value), redactValues);
}

export function emitLog(
  level: LogLevel,
  event: string,
  fields?: LogFields,
  opts?: { redactValues?: readonly string[] },
): void {
  if (!isLogLevelEnabled(level)) return;

  const ts = new Date().toISOString();
  const sanitized = fields
    ? (sanitizeLogValue(fields, 0, opts?.redactValues) as Record<string, unknown>)
    : undefined;

  const payload: Record<string, unknown> = {
    ts,
    level,
    event,
    ...(sanitized ?? {}),
  };

  const entryFields: Record<string, unknown> = {};
  let component: string | undefined;
  let durationMs: number | undefined;
  if (sanitized) {
    for (const [k, v] of Object.entries(sanitized)) {
      if (k === "component" && typeof v === "string") {
        component = v;
      } else if (k === "duration_ms" && typeof v === "number" && Number.isFinite(v)) {
        durationMs = Math.max(0, Math.round(v));
      } else if (v !== undefined) {
        entryFields[k] = v;
      }
    }
  }

  const ring = getLogRing();
  ring.unshift({
    ts,
    level,
    event,
    ...(component ? { component } : {}),
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    ...(Object.keys(entryFields).length > 0 ? { fields: entryFields } : {}),
  });
  if (ring.length > MAX_LOG_RING_ENTRIES) {
    ring.length = MAX_LOG_RING_ENTRIES;
  }

  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function getRecentLogEvents(opts?: {
  minLevel?: LogLevel;
  limit?: number;
}): LogEventEntry[] {
  const safeLimit = Math.min(Math.max(Math.floor(opts?.limit ?? 40), 1), MAX_LOG_RING_ENTRIES);
  const minRank = opts?.minLevel ? LOG_LEVEL_RANK[opts.minLevel] : 0;
  return getLogRing()
    .filter((entry) => LOG_LEVEL_RANK[entry.level] >= minRank)
    .slice(0, safeLimit);
}

export function clearRecentLogEventsForTest(): void {
  getLogRing().length = 0;
}

export function logTrace(event: string, fields?: LogFields): void {
  emitLog("trace", event, fields);
}

export function logDebug(event: string, fields?: LogFields): void {
  emitLog("debug", event, fields);
}

export function logInfo(event: string, fields?: LogFields): void {
  emitLog("info", event, fields);
}

export function logWarn(event: string, fields?: LogFields): void {
  emitLog("warn", event, fields);
}

export function logError(event: string, err?: unknown, fields?: LogFields): void {
  emitLog("error", event, {
    ...(fields ?? {}),
    ...(err !== undefined ? { error: err } : {}),
  });
}

export function createLogger(component: string, baseFields?: LogFields): ScopedLogger {
  const mergedBase: LogFields = {
    component,
    ...(baseFields ?? {}),
  };

  const merge = (fields?: LogFields): LogFields =>
    fields ? { ...mergedBase, ...fields } : { ...mergedBase };

  return {
    trace: (event, fields) => emitLog("trace", event, merge(fields)),
    debug: (event, fields) => emitLog("debug", event, merge(fields)),
    info: (event, fields) => emitLog("info", event, merge(fields)),
    warn: (event, fields) => emitLog("warn", event, merge(fields)),
    error: (event, err, fields) =>
      emitLog("error", event, {
        ...merge(fields),
        ...(err !== undefined ? { error: err } : {}),
      }),
    child: (extraFields) => createLogger(component, { ...mergedBase, ...extraFields }),
    startTimer: (event, fields) => {
      const startedAt = Date.now();
      return {
        end: (extraFields, level = "info") => {
          const duration_ms = Math.max(0, Date.now() - startedAt);
          emitLog(level, event, {
            ...merge(fields),
            ...(extraFields ?? {}),
            duration_ms,
          });
          return duration_ms;
        },
      };
    },
  };
}

export function extractRequestLogContext(request: Request): {
  request_id: string;
  cf_id?: string;
} {
  const rawReqId = request.headers.get("x-request-id")?.trim();
  const request_id =
    rawReqId && rawReqId.length <= 128
      ? rawReqId
      : `req_${crypto.randomBytes(4).toString("hex")}`;
  const cfId = request.headers.get("x-amz-cf-id")?.trim();
  return cfId ? { request_id, cf_id: cfId.slice(0, 128) } : { request_id };
}
