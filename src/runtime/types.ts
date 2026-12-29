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
  | "SHIM_TIER_DISABLED"
  | "CLIENT_TIER_REQUIRED"
  | "SHIM_TIMEOUT"
  | "UPSTREAM_ERROR"
  | "BUDGET_EXCEEDED"
  | "AUTH_FAILED"
  | "RATE_LIMITED"
  | "QUOTA_EXCEEDED"
  | "NETWORK_ERROR"
  | "INTERNAL_ERROR"
  | "SHIM_ERROR"
  | "JS_SHIM_ERROR";

export type ShimTier = "free" | "paid";

export interface ShimQuarantineInfo {
  quarantined_at: string;
  quarantine_until: string;
  reason: string;
  error_code: ShimErrorCode | string;
  trigger_task: string;
  retry_after_sec: number;
  strike_count: number;
}

export interface ShimTierState {
  supported: boolean;
  enabled: boolean;
  quarantined: boolean;
  quarantine: ShimQuarantineInfo | null;
}

export interface ShimTiersMap {
  free: ShimTierState;
  paid: ShimTierState;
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
      code?: "RATE_LIMITED" | "QUOTA_EXCEEDED" | "BUDGET_EXCEEDED";
      hint?: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(message, {
      httpStatus: opts?.code === "BUDGET_EXCEEDED" ? 402 : 429,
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

  if (rawName === "BudgetExceededError" || /budget exceeded|spend cap/i.test(combined)) {
    return {
      httpStatus: 402,
      code: "BUDGET_EXCEEDED",
      errorName: rawName,
      message,
      hint: "Adjust DAILY_SPEND_CAP_USD or MONTHLY_SPEND_CAP_USD in environment settings if you want to raise the limit.",
    };
  }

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
}

export interface ShimManifestTask {
  name: string;
  description?: string;
  when_to_use?: string;
  example_inputs?: Array<{ name: string; mode: string; value?: unknown }>;
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
}

export interface ShimManifestShape {
  runtime?: "amplify_js" | "aws_bridge" | "client_shim";
  ai_policy?: "none" | "hosted_api" | "local_model";
  cost_class?: CostClass;
  approval_rule?: EffectiveApproval;
  description?: string;
  client_protocol?: Record<string, unknown>;
  aws_bridge?: { service?: string };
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
  readonly manifest: ShimManifestShape;
  readonly rawInputs: Array<{ name: string; mode?: string; value?: unknown }>;
  readonly inputs: Record<string, unknown>;
  readonly resolvedTier?: ShimTier;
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
  debitSpend(estimatedCostUsd: number): Promise<string>;
  settleSpend(entryId: string, actualCostUsd: number): Promise<void>;
  refundSpend(entryId: string): Promise<void>;
  log(message: string): void;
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
