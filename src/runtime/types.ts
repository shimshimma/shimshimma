// lib/shims/types.ts
// Unified contracts, error hierarchy, and execution context types for all
// ShimShimma built-in (aws_bridge) and dynamic (amplify_js) shims.
import { sanitizeErrorMessage } from "@/core/net-guard";

export type EffectiveApproval = "auto" | "operator_required";
export type CostClass = "free" | "low" | "medium" | "high";

export interface ShimRepairHint {
  field_path?: string;
  message: string;
}

export type ShimErrorCode =
  | "INVALID_INPUT"
  | "MISSING_SECRET"
  | "NOT_FOUND"
  | "SHIM_NOT_READY"
  | "SHIM_QUARANTINED"
  | "SHIM_TIMEOUT"
  | "UPSTREAM_ERROR"
  | "AUTH_FAILED"
  | "RATE_LIMITED"
  | "QUOTA_EXCEEDED"
  | "NETWORK_ERROR"
  | "INTERNAL_ERROR"
  | "SHIM_ERROR"
  | "JS_SHIM_ERROR"
  | "PYTHON_SHIM_ERROR";

export interface ShimQuarantineInfo {
  quarantined_at: string;
  quarantine_until: string;
  reason: string;
  error_code: ShimErrorCode | string;
  trigger_task: string;
  retry_after_sec: number;
  strike_count: number;
}

export class ShimError extends Error {
  readonly httpStatus: number;
  readonly code: ShimErrorCode;
  readonly errorName: string;
  readonly repairHint?: ShimRepairHint;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    opts?: {
      httpStatus?: number;
      code?: ShimErrorCode;
      errorName?: string;
      repairHint?: ShimRepairHint;
      hint?: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = opts?.errorName ?? "ShimError";
    this.errorName = opts?.errorName ?? "ShimError";
    this.httpStatus = opts?.httpStatus ?? 500;
    this.code = opts?.code ?? "SHIM_ERROR";
    this.repairHint = opts?.repairHint;
    this.hint = opts?.hint;
    this.details = opts?.details;
  }
}

export class ShimValidationError extends ShimError {
  constructor(
    message: string,
    opts?: {
      code?: ShimErrorCode;
      fieldPath?: string;
      hint?: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(message, {
      httpStatus: 400,
      code: opts?.code ?? "INVALID_INPUT",
      errorName: "ShimValidationError",
      repairHint: {
        field_path: opts?.fieldPath ?? "",
        message,
      },
      hint: opts?.hint,
      details: opts?.details,
    });
  }
}

export class ShimConfigError extends ShimError {
  constructor(
    message: string,
    opts?: {
      code?: ShimErrorCode;
      hint?: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(message, {
      httpStatus: 503,
      code: opts?.code ?? "MISSING_SECRET",
      errorName: "ShimConfigError",
      hint: opts?.hint,
      details: opts?.details,
    });
  }
}

export class ShimNotFoundError extends ShimError {
  constructor(
    message: string,
    opts?: { hint?: string; details?: Record<string, unknown> },
  ) {
    super(message, {
      httpStatus: 404,
      code: "NOT_FOUND",
      errorName: "ShimNotFoundError",
      hint: opts?.hint,
      details: opts?.details,
    });
  }
}

export class ShimNotReadyError extends ShimError {
  constructor(
    message: string,
    opts?: { hint?: string; details?: Record<string, unknown> },
  ) {
    super(message, {
      httpStatus: 422,
      code: "SHIM_NOT_READY",
      errorName: "ShimNotReadyError",
      hint: opts?.hint,
      details: opts?.details,
    });
  }
}

export class ShimTimeoutError extends ShimError {
  constructor(
    message: string,
    opts?: { hint?: string; details?: Record<string, unknown> },
  ) {
    super(message, {
      httpStatus: 504,
      code: "SHIM_TIMEOUT",
      errorName: "ShimTimeoutError",
      hint: opts?.hint ?? "Retry with smaller input or a shorter script.",
      details: opts?.details,
    });
  }
}

export class ShimUpstreamError extends ShimError {
  constructor(
    message: string,
    errorName = "ShimUpstreamError",
    opts?: { hint?: string; details?: Record<string, unknown> },
  ) {
    super(message, {
      httpStatus: 502,
      code: "UPSTREAM_ERROR",
      errorName,
      hint: opts?.hint,
      details: opts?.details,
    });
  }
}

export class ShimQuotaError extends ShimError {
  constructor(
    message: string,
    opts?: {
      code?: "RATE_LIMITED" | "QUOTA_EXCEEDED";
      hint?: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(message, {
      httpStatus: 429,
      code: opts?.code ?? "QUOTA_EXCEEDED",
      errorName: "ShimQuotaError",
      hint:
        opts?.hint ??
        "This tool hit an upstream quota or limit and will be quarantined and re-checked automatically.",
      details: opts?.details,
    });
  }
}

export interface EnrichedShimError {
  httpStatus: number;
  code: ShimErrorCode;
  errorName: string;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
  repairHint?: ShimRepairHint;
}

export function classifyShimError(
  err: unknown,
  ctx?: { shim?: string; task?: string },
): EnrichedShimError {
  if (err instanceof ShimError) {
    return {
      httpStatus: err.httpStatus,
      code: err.code,
      errorName: err.errorName,
      message: sanitizeErrorMessage(err.message),
      hint: err.hint ? sanitizeErrorMessage(err.hint) : undefined,
      details: err.details,
      repairHint: err.repairHint,
    };
  }

  const rawName = err instanceof Error ? err.name : "Error";
  const rawMsg = err instanceof Error ? err.message : String(err);
  const message = sanitizeErrorMessage(rawMsg);
  const combined = `${rawName} ${rawMsg}`;

  if (
    /quotaExceeded|ServiceQuotaExceededException|LimitExceededException|insufficient_quota|insufficient_credits|dailyLimitExceeded|exceeded your current quota|quota exceeded|usage limit|credit limit/i.test(
      combined,
    )
  ) {
    return {
      httpStatus: 429,
      code: "QUOTA_EXCEEDED",
      errorName: rawName,
      message,
      hint: "The upstream service reported a quota or usage limit. This tool will be quarantined and automatically re-checked in 3 hours.",
    };
  }

  if (/Throttling|RateLimit|TooManyRequests|rate.?limit|\b429\b/i.test(combined)) {
    return {
      httpStatus: 429,
      code: "RATE_LIMITED",
      errorName: rawName,
      message,
      hint: "The upstream service is rate-limiting requests. This tool will be quarantined and automatically re-checked in 3 hours.",
    };
  }

  if (
    /AccessDenied|UnrecognizedClientException|InvalidSignature|ExpiredToken|Unauthorized|Forbidden|\b(401|403)\b/i.test(
      combined,
    )
  ) {
    return {
      httpStatus: 502,
      code: "AUTH_FAILED",
      errorName: rawName,
      message,
      hint: ctx?.shim
        ? `Check credentials and permissions configured for '${ctx.shim}', then redeploy if secrets changed.`
        : "Check credentials and IAM permissions for this service, then redeploy if secrets changed.",
    };
  }

  if (
    rawName === "AbortError" ||
    rawName === "TimeoutError" ||
    /ETIMEDOUT|timed out|timeout/i.test(combined)
  ) {
    return {
      httpStatus: 504,
      code: "SHIM_TIMEOUT",
      errorName: rawName,
      message,
      hint: "The task took too long to finish. Try smaller inputs or retry.",
    };
  }

  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed|SSRF|blocked/i.test(combined)) {
    return {
      httpStatus: 502,
      code: "NETWORK_ERROR",
      errorName: rawName,
      message,
      hint: "Check the target URL is publicly reachable and allowed by the tool's network policy.",
    };
  }

  if (err instanceof SyntaxError || /invalid json|unexpected token/i.test(combined)) {
    return {
      httpStatus: 400,
      code: "INVALID_INPUT",
      errorName: rawName,
      message,
      hint: "Verify JSON input syntax and field types match the task schema.",
    };
  }

  return {
    httpStatus: 502,
    code: "INTERNAL_ERROR",
    errorName: rawName,
    message,
    hint: "Check server or Amplify runtime logs for details.",
  };
}

export interface PersistedArtifact {
  artifact_id: string;
  name: string;
  mime_type: string;
  byte_size: number;
  sha256: string;
  download_url: string;
  inline_url: string;
  s3_backup_key: string | null;
  presigned_url?: string | null;
  s3_download_url?: string | null;
}

export interface ShimManifestTask {
  name: string;
  ai_modes?: Array<"api" | "custom_ai">;
  category?: string;
  description?: string;
  when_to_use?: string;
  example_inputs?: Array<{ name: string; mode: string; value?: unknown }>;
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
}

export interface ShimManifestShape {
  runtime?: "amplify_js" | "python_venv" | "aws_bridge";
  ai_policy?: "none" | "hosted_api" | "local_model";
  cost_class?: CostClass;
  approval_rule?: EffectiveApproval;
  description?: string;
  aws_bridge?: { service?: string };
  packages?: string[];
  secrets?: string[];
  network?: string[];
  tasks?: ShimManifestTask[];
}

export interface BuiltInShimReadinessResult {
  state: "ready" | "needs_secrets" | "failed";
  summary: string;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  extraMissingSecrets?: string[];
}

export interface ShimTaskOutcome {
  state?: "succeeded" | "failed";
  httpStatus?: number;
  summary: string;
  error?: string;
  errorName?: string;
  errorCode?: string;
  errorHint?: string;
  errorDetails?: Record<string, unknown>;
  /** Fields persisted to public.jobs.result_json and merged into response.job */
  result?: Record<string, unknown>;
  /** Extra fields merged into response.job only (not persisted to DB result_json) */
  responseExtras?: Record<string, unknown>;
  /** Extra fields merged into the S3 task backup snapshot */
  backupExtras?: Record<string, unknown>;
}

export interface ShimExecutionContext {
  readonly tenantId: string;
  readonly clientId: string;
  readonly namespace: string;
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly jobId: string;
  readonly shimVersionId: string;
  readonly shimName: string;
  readonly taskName: string;
  readonly runtime: string;
  readonly aiPolicy: string;
  /** `api` keeps the shim's native provider path; `custom_ai` yields MCP work tickets. */
  readonly aiMode?: "api" | "custom_ai";
  /** Route a model call through the selected mode. `apiCall` is the shim's native provider implementation. */
  requestAI?(
    request: { model: string; messages: Array<{ role: "system" | "user" | "assistant"; content: string }>; requiredFormat?: "text" | "json" },
    apiCall: () => Promise<string>,
  ): Promise<string>;
  readonly manifest: ShimManifestShape;
  readonly rawInputs: Array<{ name: string; mode?: string; value?: unknown }>;
  readonly inputs: Record<string, unknown>;
  saveArtifact(opts: {
    name: string;
    contentType: string;
    bytes: Buffer;
    meta?: Record<string, unknown>;
    includePresignedUrl?: boolean;
    s3Key?: string;
  }): Promise<PersistedArtifact>;
  saveJsonArtifact(
    name: string,
    payload: unknown,
    opts?: {
      meta?: Record<string, unknown>;
      includePresignedUrl?: boolean;
      s3Key?: string;
    },
  ): Promise<PersistedArtifact>;
  log(message: string): void;
}

export interface ShimAiTicket {
  ticket_id: string;
  model_hint: string;
  required_format: "text" | "json";
  messages: Array<{ role: "system" | "user" | "assistant"; content: unknown }>;
  step_index: number;
}

export class ShimAiTicketYield extends Error {
  readonly ticket: ShimAiTicket;

  constructor(ticket: ShimAiTicket) {
    super("Shim execution yielded an AI ticket.");
    this.name = "ShimAiTicketYield";
    this.ticket = ticket;
  }
}

/** Recognize ticket yields across VM/module boundaries where instanceof can fail. */
export function isShimAiTicketYield(value: unknown): value is ShimAiTicketYield {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { name?: unknown; ticket?: unknown };
  if (candidate.name !== "ShimAiTicketYield" || !candidate.ticket || typeof candidate.ticket !== "object") return false;
  const ticket = candidate.ticket as Record<string, unknown>;
  return typeof ticket.ticket_id === "string"
    && typeof ticket.model_hint === "string"
    && (ticket.required_format === "text" || ticket.required_format === "json")
    && Array.isArray(ticket.messages)
    && typeof ticket.step_index === "number";
}

export interface BuiltInShimDefinition {
  readonly name: string;
  readonly tasks: readonly string[];
  readonly timeoutMs?: number;
  normalizeInputs?(taskName: string, inputs: Record<string, unknown>): Record<string, unknown>;
  validate?(taskName: string, inputs: Record<string, unknown>): void;
  probeReadiness(args: {
    tenantId: string;
    manifest: Record<string, unknown>;
    liveQuotaCheck?: boolean;
  }): Promise<BuiltInShimReadinessResult>;
  execute(ctx: ShimExecutionContext): Promise<ShimTaskOutcome>;
}

export interface DynamicShimOutputItem {
  name: string;
  mime_type: string;
  inline_value?: unknown;
  data_base64?: string;
}

const BASE64_DATA_URI_RE =
  /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(?:;[^,]*)?;base64,([\s\S]+)$/i;
const VALID_BASE64_BODY_RE = /^[A-Za-z0-9+/=\s]+$/;

export function stripBase64DataUri(
  raw: string,
): { base64: string; mimeType?: string } | null {
  const trimmed = raw.trim();
  const match = BASE64_DATA_URI_RE.exec(trimmed);
  if (!match) return null;
  const payload = match[2] ?? "";
  if (!payload || !VALID_BASE64_BODY_RE.test(payload)) return null;
  const mimeType = match[1]?.trim().toLowerCase() || undefined;
  return { base64: payload.replace(/\s+/g, ""), mimeType };
}

export function normalizeRawShimOutput(
  raw: Record<string, unknown>,
  index = 0,
): DynamicShimOutputItem {
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim()
      : `output_${index}.json`;

  let dataBase64: string | undefined;
  let uriMime: string | undefined;

  for (const key of ["data_base64", "content_base64", "base64"] as const) {
    const candidate = raw[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      const parsedUri = stripBase64DataUri(candidate);
      if (parsedUri) {
        dataBase64 = parsedUri.base64;
        uriMime = parsedUri.mimeType;
      } else {
        dataBase64 = candidate.replace(/\s+/g, "");
      }
      break;
    }
  }

  if (dataBase64 === undefined && typeof raw.inline_value === "string") {
    const encoding =
      typeof raw.encoding === "string" ? raw.encoding.trim().toLowerCase() : "";
    if (encoding === "base64") {
      const parsedUri = stripBase64DataUri(raw.inline_value);
      if (parsedUri) {
        dataBase64 = parsedUri.base64;
        uriMime = parsedUri.mimeType;
      } else {
        dataBase64 = raw.inline_value.replace(/\s+/g, "");
      }
    } else {
      const parsedUri = stripBase64DataUri(raw.inline_value);
      if (parsedUri) {
        dataBase64 = parsedUri.base64;
        uriMime = parsedUri.mimeType;
      }
    }
  }

  const mime_type =
    typeof raw.mime_type === "string" && raw.mime_type.trim()
      ? raw.mime_type.trim()
      : (uriMime ??
        (dataBase64 !== undefined
          ? "application/octet-stream"
          : "application/json"));

  if (dataBase64 !== undefined) {
    return { name, mime_type, data_base64: dataBase64 };
  }
  return { name, mime_type, inline_value: raw.inline_value };
}

export function normalizeRawShimOutputs(
  rawOutputs: unknown,
): DynamicShimOutputItem[] {
  if (!Array.isArray(rawOutputs)) return [];
  const items: DynamicShimOutputItem[] = [];
  for (let idx = 0; idx < rawOutputs.length; idx++) {
    const entry = rawOutputs[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    items.push(normalizeRawShimOutput(entry as Record<string, unknown>, idx));
  }
  return items;
}

export function decodeShimOutputBytes(
  out:
    | DynamicShimOutputItem
    | { name?: string; mime_type?: string; inline_value?: unknown; data_base64?: string }
    | Record<string, unknown>,
  index = 0,
): { name: string; mimeType: string; bytes: Buffer } {
  const normalized = normalizeRawShimOutput(
    out as Record<string, unknown>,
    index,
  );
  const bytes =
    normalized.data_base64 !== undefined
      ? Buffer.from(normalized.data_base64, "base64")
      : Buffer.from(
          typeof normalized.inline_value === "string"
            ? normalized.inline_value
            : JSON.stringify(normalized.inline_value ?? {}, null, 2),
          "utf-8",
        );
  return {
    name: normalized.name,
    mimeType: normalized.mime_type,
    bytes,
  };
}
