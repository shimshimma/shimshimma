// lib/error-log.ts
// Centralized secret-redacted error log backed by an in-memory ring buffer
// (for /health and the Settings drawer) and structured stdout JSON logging.
import { logError, logWarn } from "@/core/logger";
import { sanitizeErrorMessage } from "@/core/net-guard";

export type ErrorSeverity = "error" | "warn";
export type ErrorCategory = "shim" | "envelope" | "loop" | "delegation" | "system";

export interface SystemErrorEntry {
  ts: string;
  severity: ErrorSeverity;
  category: ErrorCategory;
  code: string;
  message: string;
  hint?: string;
  shim?: string;
  task?: string;
  job_id?: string;
  request_id?: string;
  client_id?: string;
  http_status?: number;
  field?: string;
  duration_ms?: number;
  details?: Record<string, unknown>;
}

const MAX_RING_ENTRIES = 50;
const SENSITIVE_KEY_RE = /(token|secret|password|authorization|cookie|api_?key|credential|refresh)/i;

interface ErrorLogState {
  recent: SystemErrorEntry[];
}

const g = globalThis as typeof globalThis & { __shimshimmaErrorLog?: ErrorLogState };

function getState(): ErrorLogState {
  if (!g.__shimshimmaErrorLog) {
    g.__shimshimmaErrorLog = {
      recent: [],
    };
  }
  return g.__shimshimmaErrorLog;
}

function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeErrorMessage(value).slice(0, 600);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeErrorMessage(value.message).slice(0, 400),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 15).map((item) => scrubValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = scrubValue(v, depth + 1);
      }
    }
    return out;
  }
  return sanitizeErrorMessage(String(value)).slice(0, 300);
}

export function sanitizeErrorEntry(
  input: Omit<SystemErrorEntry, "ts"> & { ts?: string },
): SystemErrorEntry {
  const ts = input.ts ?? new Date().toISOString();
  const entry: SystemErrorEntry = {
    ts,
    severity: input.severity,
    category: input.category,
    code: String(input.code || "INTERNAL_ERROR").slice(0, 64),
    message: sanitizeErrorMessage(String(input.message || "Unexpected error")).slice(0, 600),
  };

  if (input.hint) entry.hint = sanitizeErrorMessage(input.hint).slice(0, 400);
  if (input.shim) entry.shim = input.shim.slice(0, 120);
  if (input.task) entry.task = input.task.slice(0, 80);
  if (input.job_id) entry.job_id = input.job_id.slice(0, 80);
  if (input.request_id) entry.request_id = input.request_id.slice(0, 80);
  if (input.client_id) entry.client_id = input.client_id.slice(0, 80);
  if (typeof input.http_status === "number" && Number.isFinite(input.http_status)) {
    entry.http_status = input.http_status;
  }
  if (input.field) entry.field = input.field.slice(0, 120);
  if (typeof input.duration_ms === "number" && Number.isFinite(input.duration_ms)) {
    entry.duration_ms = Math.max(0, Math.round(input.duration_ms));
  }
  if (input.details && typeof input.details === "object" && !Array.isArray(input.details)) {
    entry.details = scrubValue(input.details) as Record<string, unknown>;
  }
  return entry;
}

export function getRecentErrors(limit = 20): SystemErrorEntry[] {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), MAX_RING_ENTRIES);
  return getState().recent.slice(0, safeLimit);
}

export function clearRecentErrorsForTest(): void {
  getState().recent = [];
}

export function recordSystemError(
  input: Omit<SystemErrorEntry, "ts"> & { ts?: string },
): SystemErrorEntry {
  const entry = sanitizeErrorEntry(input);
  const st = getState();

  st.recent.unshift(entry);
  if (st.recent.length > MAX_RING_ENTRIES) {
    st.recent.length = MAX_RING_ENTRIES;
  }

  if (entry.severity === "error") {
    logError(`system.${entry.category}.${entry.code.toLowerCase()}`, entry.message, {
      shim: entry.shim,
      task: entry.task,
      job_id: entry.job_id,
      request_id: entry.request_id,
      client_id: entry.client_id,
      hint: entry.hint,
      http_status: entry.http_status,
      duration_ms: entry.duration_ms,
      details: entry.details,
    });
  } else {
    logWarn(`system.${entry.category}.${entry.code.toLowerCase()}`, {
      message: entry.message,
      shim: entry.shim,
      task: entry.task,
      job_id: entry.job_id,
      request_id: entry.request_id,
      client_id: entry.client_id,
      hint: entry.hint,
      http_status: entry.http_status,
      duration_ms: entry.duration_ms,
      details: entry.details,
    });
  }

  return entry;
}
