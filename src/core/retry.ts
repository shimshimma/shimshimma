// src/core/retry.ts
// Smart retry helper for AI providers, AWS SDK calls, and upstream HTTP APIs.
// Features: exponential backoff + full jitter, Retry-After header parsing (seconds & HTTP-date),
// HTTP status classification (retry 408/429/500/502/503/504, fast-fail 400/401/403/404/422),
// and transient network / AWS throttling detection.
import { logWarn } from "@/core/logger";

export const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 409, 413, 422]);

const RETRYABLE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "ThrottlingException",
  "TooManyRequestsException",
  "ServiceUnavailableException",
  "InternalServerException",
  "ModelTimeoutException",
  "RequestTimeout",
]);

export interface SmartRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  label?: string;
  shouldRetryError?: (err: unknown) => boolean;
  onRetry?: (info: { attempt: number; maxAttempts: number; delayMs: number; reason: string }) => void;
}

export function parseRetryAfterHeader(
  raw: string | number | null | undefined,
  maxDelayMs = 15_000,
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.min(Math.round(raw * 1000), maxDelayMs);
  }
  const str = String(raw).trim();
  if (!str) return null;
  const secs = Number(str);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(Math.round(secs * 1000), maxDelayMs);
  }
  const dateMs = Date.parse(str);
  if (Number.isFinite(dateMs)) {
    const delta = Math.max(0, dateMs - Date.now());
    return Math.min(delta, maxDelayMs);
  }
  return null;
}

export function extractRetryAfterFromError(err: unknown, maxDelayMs = 15_000): number | null {
  if (!err || typeof err !== "object") return null;
  const obj = err as Record<string, unknown>;
  const direct = obj.retryAfter ?? obj.retry_after;
  if (typeof direct === "string" || typeof direct === "number") {
    return parseRetryAfterHeader(direct, maxDelayMs);
  }
  const headers = (obj.headers ?? (obj.response as Record<string, unknown> | undefined)?.headers) as
    | Record<string, unknown>
    | { get?: (k: string) => string | null }
    | undefined;
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    return parseRetryAfterHeader((headers as { get: (k: string) => string | null }).get("retry-after"), maxDelayMs);
  }
  const rec = headers as Record<string, unknown>;
  const val = rec["retry-after"] ?? rec["Retry-After"];
  return typeof val === "string" || typeof val === "number"
    ? parseRetryAfterHeader(val, maxDelayMs)
    : null;
}

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

export function isRetryableAiError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as Record<string, unknown>;
  const name = String(obj.name ?? "");
  if (name === "AbortError" || name === "ShimValidationError" || name === "ShimConfigError") {
    return false;
  }
  const status = Number(
    obj.status ??
      obj.statusCode ??
      (obj.$metadata as Record<string, unknown> | undefined)?.httpStatusCode ??
      (obj.response as Record<string, unknown> | undefined)?.status ??
      0,
  );
  if (status > 0) {
    if (NON_RETRYABLE_HTTP_STATUSES.has(status)) return false;
    if (RETRYABLE_HTTP_STATUSES.has(status)) return true;
  }
  const code = String(obj.code ?? (obj.cause as Record<string, unknown> | undefined)?.code ?? "");
  if (RETRYABLE_ERROR_CODES.has(name) || RETRYABLE_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = String(obj.message ?? "").toLowerCase();
  if (
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("temporarily unavailable") ||
    msg.includes("service unavailable") ||
    msg.includes("bad gateway") ||
    msg.includes("gateway timeout") ||
    msg.includes("fetch failed") ||
    msg.includes("socket hang up") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout")
  ) {
    return true;
  }
  return false;
}

export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number | null,
): number {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, maxDelayMs);
  }
  const ceiling = Math.min(baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)), maxDelayMs);
  return Math.max(10, Math.round(ceiling * (0.5 + Math.random() * 0.5)));
}

export async function withSmartRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: SmartRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(opts.maxAttempts ?? 3, 6));
  const baseDelayMs = Math.max(10, opts.baseDelayMs ?? 400);
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 10_000);
  const label = opts.label ?? "ai.call";
  const shouldRetry = opts.shouldRetryError ?? isRetryableAiError;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !shouldRetry(err)) {
        throw err;
      }
      const retryAfterMs = extractRetryAfterFromError(err, maxDelayMs);
      const delayMs = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, retryAfterMs);
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160);
      opts.onRetry?.({ attempt, maxAttempts, delayMs, reason });
      logWarn("retry.scheduled", {
        component: "retry",
        label,
        attempt,
        max_attempts: maxAttempts,
        delay_ms: delayMs,
        reason,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

export async function fetchWithSmartRetry(
  doFetch: () => Promise<Response>,
  opts: SmartRetryOptions = {},
): Promise<Response> {
  const maxAttempts = Math.max(1, Math.min(opts.maxAttempts ?? 3, 5));
  const baseDelayMs = Math.max(10, opts.baseDelayMs ?? 400);
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 10_000);
  const label = opts.label ?? "http.fetch";

  let lastResponse: Response | null = null;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const resp = await doFetch();
      if (!isRetryableHttpStatus(resp.status) || attempt >= maxAttempts) {
        return resp;
      }
      lastResponse = resp;
      const retryAfterMs = parseRetryAfterHeader(resp.headers.get("retry-after"), maxDelayMs);
      const delayMs = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, retryAfterMs);
      await resp.body?.cancel?.().catch(() => {});
      opts.onRetry?.({ attempt, maxAttempts, delayMs, reason: `HTTP ${resp.status}` });
      logWarn("retry.http_status", {
        component: "retry",
        label,
        status: resp.status,
        attempt,
        max_attempts: maxAttempts,
        delay_ms: delayMs,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isRetryableAiError(err)) {
        throw err;
      }
      const delayMs = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, null);
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160);
      opts.onRetry?.({ attempt, maxAttempts, delayMs, reason });
      logWarn("retry.http_error", {
        component: "retry",
        label,
        attempt,
        max_attempts: maxAttempts,
        delay_ms: delayMs,
        reason,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  if (lastResponse) return lastResponse;
  throw lastErr;
}
