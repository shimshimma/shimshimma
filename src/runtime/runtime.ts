// lib/shims/runtime.ts
// Unified, leak-free execution engine for all ShimShimma built-in (aws_bridge)
// and dynamic (amplify_js) shims. Shared by envelope-processor.ts and actions.ts.
import crypto from "node:crypto";
import { ulid } from "ulid";
import { backupAssetToS3, backupTaskToS3, getPresignedAssetUrl, readAssetFromS3 } from "@/aws/s3";
import {
  canClientAccessShimTier,
  inferClientTierFromId,
  resolveClientTier,
} from "@/core/client-roles";
import { pool, withTransaction } from "@/aws/db";
import { recordSystemError } from "@/core/error-log";
import { runJsShimInAmplify } from "@/runtime/js-runner";
import { sanitizeErrorMessage } from "@/core/net-guard";
import {
  detectQuotaOrLimitFailure,
  formatQuarantineRemaining,
  isDefaultPaidTierEnabled,
  quarantineShimTier,
} from "@/runtime/quarantine";
import { verifyAndPersistShimReadiness } from "@/runtime/readiness";
import {
  parseShimTiers,
  resolveShimTaskTier,
  summarizeTierLabel,
} from "@/runtime/tiers";
import {
  debitBudget,
  refundBudget,
  settleBudget,
} from "@/core/spend-guard";
import { getBuiltInShim, listBuiltInShimNames } from "@/runtime/registry";
import { validateTaskInputs } from "@/runtime/schema-validator";
import {
  ShimNotReadyError,
  ShimTimeoutError,
  ShimValidationError,
  classifyShimError,
  type PersistedArtifact,
  type ShimErrorCode,
  type ShimExecutionContext,
  type ShimManifestShape,
  type ShimQuarantineInfo,
  type ShimTaskOutcome,
  type ShimTier,
} from "@/runtime/types";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_DAILY_CAP_USD = Number(process.env.DAILY_SPEND_CAP_USD ?? "5");
const DEFAULT_MONTHLY_CAP_USD = Number(process.env.MONTHLY_SPEND_CAP_USD ?? "25");
const IMAGE_ARTIFACT_ID_RE = /^art_[0-9A-Za-z_-]{6,64}$/;
const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

async function resolveArtifactImageInput(
  tenantId: string,
  params: Record<string, unknown>,
): Promise<{ ok: true; params: Record<string, unknown> } | { ok: false; message: string }> {
  const rawArtId =
    typeof params.image_artifact_id === "string" ? params.image_artifact_id.trim() : "";
  if (!rawArtId) return { ok: true, params };
  if (typeof params.image_data_url === "string" && params.image_data_url.trim()) {
    return { ok: true, params };
  }
  if (!IMAGE_ARTIFACT_ID_RE.test(rawArtId)) {
    return {
      ok: false,
      message: `Invalid image_artifact_id '${rawArtId}'. Pass an artifact_id returned by upload_file.`,
    };
  }
  const { rows } = await pool.query<{
    artifact_id: string;
    mime_type: string;
    s3_backup_key: string | null;
    content_type: string | null;
    data_base64: string | null;
  }>(
    `SELECT a.artifact_id, a.mime_type, a.s3_backup_key, b.content_type, b.data_base64
     FROM public.artifacts a
     LEFT JOIN public.artifact_blobs b ON b.artifact_id = a.artifact_id
     WHERE a.artifact_id = $1 AND a.tenant_id = $2`,
    [rawArtId, tenantId],
  );
  const row = rows[0];
  if (!row) {
    return {
      ok: false,
      message: `Image artifact not found: '${rawArtId}'. Upload it first with MCP upload_file.`,
    };
  }
  const mime = (row.content_type || row.mime_type || "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    return {
      ok: false,
      message: `Artifact '${rawArtId}' has unsupported image MIME type '${mime || "unknown"}'. Use PNG, JPEG, WebP, or GIF.`,
    };
  }
  let base64 = row.data_base64 ?? null;
  let byteSize = base64 ? Math.floor((base64.length * 3) / 4) : 0;
  if (!base64 && row.s3_backup_key) {
    const bytes = await readAssetFromS3(row.s3_backup_key);
    if (bytes) {
      byteSize = bytes.length;
      base64 = bytes.toString("base64");
    }
  }
  if (!base64) {
    return { ok: false, message: `Image artifact '${rawArtId}' content is unavailable.` };
  }
  if (byteSize > MAX_INLINE_IMAGE_BYTES) {
    return {
      ok: false,
      message: `Image artifact '${rawArtId}' exceeds the 4 MB limit for inline vision input.`,
    };
  }
  return {
    ok: true,
    params: {
      ...params,
      image_data_url: `data:${mime === "image/jpg" ? "image/jpeg" : mime};base64,${base64}`,
    },
  };
}

export function extractInputMap(
  inputs: Array<{ name: string; value?: unknown }>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of inputs) {
    out[item.name] = item.value;
  }
  return out;
}

export async function persistShimArtifact(args: {
  tenantId: string;
  namespace: string;
  jobId: string;
  shimVersionId: string;
  taskName: string;
  name: string;
  contentType: string;
  bytes: Buffer;
  attestation?: "bridge_verified" | "client_delegated";
  meta?: Record<string, unknown>;
  includePresignedUrl?: boolean;
  s3Key?: string;
}): Promise<PersistedArtifact> {
  const artifactId = `art_${ulid()}`;
  const sha256 = crypto.createHash("sha256").update(args.bytes).digest("hex");
  const downloadUrl = `/api/artifacts/${artifactId}/download`;
  const inlineUrl = `${downloadUrl}?inline=1`;
  const s3Key = args.s3Key ?? `db://artifact_blobs/${artifactId}`;
  const attestation = args.attestation ?? "bridge_verified";

  const s3BackupKey = await backupAssetToS3({
    artifactId,
    bytes: args.bytes,
    contentType: args.contentType,
    meta: {
      artifact_id: artifactId,
      job_id: args.jobId,
      namespace: args.namespace,
      shim: args.shimVersionId,
      task: args.taskName,
      name: args.name,
      sha256,
      byte_size: args.bytes.length,
      ...(args.meta ?? {}),
    },
  }).catch(() => null);

  const presignedUrl =
    args.includePresignedUrl && s3BackupKey
      ? await getPresignedAssetUrl(s3BackupKey, 3600)
      : null;

  const inlineBlobLimitBytes = 4 * 1024 * 1024;
  const storeBlobInPostgres = !s3BackupKey || args.bytes.length <= inlineBlobLimitBytes;

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.artifacts
         (artifact_id, tenant_id, namespace, sha256, s3_key, s3_backup_key, mime_type, byte_size,
          retention_class, attestation, source_job_id, derived_from)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'keep', $9, $10, ARRAY[]::TEXT[])`,
      [
        artifactId,
        args.tenantId,
        args.namespace,
        sha256,
        s3Key,
        s3BackupKey,
        args.contentType,
        args.bytes.length,
        attestation,
        args.jobId,
      ],
    );
    if (storeBlobInPostgres) {
      await client.query(
        `INSERT INTO public.artifact_blobs (artifact_id, tenant_id, content_type, data_base64)
         VALUES ($1, $2, $3, $4)`,
        [artifactId, args.tenantId, args.contentType, args.bytes.toString("base64")],
      );
    }
  });

  return {
    artifact_id: artifactId,
    name: args.name,
    mime_type: args.contentType,
    byte_size: args.bytes.length,
    sha256,
    download_url: downloadUrl,
    inline_url: inlineUrl,
    s3_backup_key: s3BackupKey,
    ...(args.includePresignedUrl ? { presigned_url: presignedUrl } : {}),
  };
}

function buildErrorResponse(args: {
  requestId: string;
  operation: string;
  httpStatus: number;
  status?: "rejected" | "error";
  error: string;
  errorName?: string;
  errorCode?: string;
  errorHint?: string;
  errorDetails?: Record<string, unknown>;
  repairHint?: { field_path?: string; message: string };
  job?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    status: args.status ?? (args.httpStatus >= 400 && args.httpStatus < 500 && args.httpStatus !== 404 ? "rejected" : "error"),
    request_id: args.requestId,
    operation: args.operation,
    ...(args.errorCode ? { error_code: args.errorCode } : {}),
    ...(args.errorName ? { error_name: args.errorName } : {}),
    error: sanitizeErrorMessage(args.error),
    ...(args.errorHint ? { error_hint: sanitizeErrorMessage(args.errorHint) } : {}),
    ...(args.errorDetails ? { error_details: args.errorDetails } : {}),
    ...(args.repairHint ? { repair_hint: args.repairHint } : {}),
    ...(args.job ? { job: args.job } : {}),
  };
}

async function checkOrRecoverShimTier(args: {
  tenantId: string;
  clientId?: string;
  shimVersionId: string;
  shimName: string;
  taskName: string;
  inputs: Record<string, unknown>;
  costClass?: string | null;
}): Promise<
  | { blocked: false; tier: ShimTier }
  | {
      blocked: true;
      tier: ShimTier;
      httpStatus: number;
      code: ShimErrorCode;
      message: string;
      hint: string;
      quarantine?: ShimQuarantineInfo;
    }
> {
  const { tenantId, clientId, shimVersionId, shimName, taskName, inputs, costClass } = args;
  let row: {
    readiness_status: string | null;
    readiness_report_json: Record<string, unknown> | null;
  } | undefined;
  try {
    const res = await pool.query<{
      readiness_status: string | null;
      readiness_report_json: Record<string, unknown> | null;
    }>(
      `SELECT readiness_status, readiness_report_json
       FROM public.shim_versions
       WHERE tenant_id = $1 AND shim_version_id = $2
       LIMIT 1`,
      [tenantId, shimVersionId],
    );
    row = res.rows[0];
  } catch {
    const fallbackTier = resolveShimTaskTier({
      shimName,
      taskName,
      inputs,
      costClass,
    });
    return { blocked: false, tier: fallbackTier };
  }

  const nowMs = Date.now();
  const tiers = parseShimTiers(
    shimName,
    row?.readiness_status,
    row?.readiness_report_json,
    {
      costClass,
      nowMs,
      defaultPaidEnabled: isDefaultPaidTierEnabled(),
    },
  );
  const tier = resolveShimTaskTier({
    shimName,
    taskName,
    inputs,
    costClass,
    defaultOpenRouterModel: process.env.OPENROUTER_DEFAULT_MODEL?.trim() || undefined,
    paidEnabled: tiers.paid.enabled,
    paidQuarantined: tiers.paid.quarantined,
  });
  const siblingTier: ShimTier = tier === "free" ? "paid" : "free";
  const siblingAvailable =
    tiers[siblingTier].supported &&
    tiers[siblingTier].enabled &&
    !tiers[siblingTier].quarantined;

  if (tiers[tier].supported && !tiers[tier].enabled) {
    const tierLabel = summarizeTierLabel(tier);
    return {
      blocked: true,
      tier,
      httpStatus: 403,
      code: "SHIM_TIER_DISABLED",
      message: `${shimVersionId} ${tierLabel.toLowerCase()} is currently disabled.`,
      hint: siblingAvailable
        ? `Enable ${tierLabel} in Workshop → Details, or switch this call to ${summarizeTierLabel(siblingTier).toLowerCase()}.`
        : `Enable ${tierLabel} in Workshop → Details to run this task.`,
    };
  }

  if (tiers[tier].quarantined && tiers[tier].quarantine) {
    const qInfo = tiers[tier].quarantine;
    const remainingMs = Date.parse(qInfo.quarantine_until) - nowMs;
    const remaining = formatQuarantineRemaining(remainingMs);
    const tierLabel = summarizeTierLabel(tier);
    return {
      blocked: true,
      tier,
      httpStatus: 429,
      code: "SHIM_QUARANTINED",
      message: `${shimVersionId} (${tierLabel.toLowerCase()}) is quarantined after hitting ${qInfo.error_code}. Next automatic check in ${remaining} (${qInfo.quarantine_until}).`,
      hint: siblingAvailable
        ? `${summarizeTierLabel(siblingTier)} is still active. Otherwise wait for the 3-hour re-check or click Test in Workshop → Details.`
        : "Wait for the automatic 3-hour re-check, or click Test in Workshop → Details to check early.",
      quarantine: qInfo,
    };
  }

  const enforcePaidClientGate =
    process.env.REQUIRE_PAID_CLIENT_FOR_PAID_SHIMS?.trim().toLowerCase() === "true";
  if (enforcePaidClientGate && tier === "paid" && clientId && clientId !== "amplify_ui") {
    let profileTierRaw: unknown;
    try {
      const profileRes = await pool.query<{ probe_results_json: Record<string, unknown> | null }>(
        `SELECT probe_results_json
         FROM public.client_profiles
         WHERE tenant_id = $1 AND client_id = $2
         LIMIT 1`,
        [tenantId, clientId],
      );
      profileTierRaw = profileRes.rows[0]?.probe_results_json?.tier;
    } catch {
      profileTierRaw = inferClientTierFromId(clientId);
    }
    const clientTier = resolveClientTier({ tier: profileTierRaw, clientId });
    const accessCheck = canClientAccessShimTier({
      clientId,
      clientTier,
      shimTier: tier,
      enforcePaidClientGate,
    });
    if (!accessCheck.ok) {
      return {
        blocked: true,
        tier,
        httpStatus: 403,
        code: accessCheck.code,
        message: accessCheck.reason,
        hint: accessCheck.hint,
      };
    }
  }

  return { blocked: false, tier };
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new ShimTimeoutError(`${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface ShimExecutionResult {
  httpStatus: number;
  responseBody: Record<string, unknown>;
  jobResult: Record<string, unknown>;
}

export async function executeBuiltInShim(args: {
  tenantId: string;
  clientId: string;
  namespace: string;
  requestId: string;
  idempotencyKey: string;
  operation?: string;
  jobId: string;
  shimVersionId: string;
  shimName: string;
  taskName: string;
  aiPolicy: string;
  manifest: ShimManifestShape;
  rawInputs: Array<{ name: string; mode?: string; value?: unknown }>;
  inputRecord?: Record<string, unknown>;
}): Promise<ShimExecutionResult> {
  const operation = args.operation ?? "submit_job";

  const shimDef = getBuiltInShim(args.shimName);
  if (!shimDef) {
    const supported = listBuiltInShimNames().join(", ");
    throw new ShimNotReadyError(
      `UNKNOWN_BUILTIN_SHIM: '${args.shimName}' is not registered in Amplify. Available built-in shims: ${supported}.`,
    );
  }

  // Validate task existence before inserting a job row
  if (!shimDef.tasks.includes(args.taskName)) {
    const msg = `Unknown task '${args.taskName}' for shim '${args.shimName}'. Valid tasks: ${shimDef.tasks.join(", ")}`;
    return {
      httpStatus: 400,
      jobResult: {},
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: 400,
        status: "rejected",
        error: msg,
        repairHint: { field_path: "task", message: msg },
      }),
    };
  }

  // Extract, normalize, schema-validate, and cross-validate BEFORE inserting a job row
  const rawMap = extractInputMap(args.rawInputs);
  const normalizedMap = shimDef.normalizeInputs
    ? shimDef.normalizeInputs(args.taskName, rawMap)
    : rawMap;

  const manifestTask = args.manifest.tasks?.find((t) => t.name === args.taskName);
  const schemaRes = validateTaskInputs(manifestTask?.input_schema, normalizedMap);
  if (!schemaRes.ok) {
    return {
      httpStatus: 400,
      jobResult: {},
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: 400,
        status: "rejected",
        error: schemaRes.message,
        repairHint: { field_path: schemaRes.field_path, message: schemaRes.message },
      }),
    };
  }

  const validatedInputs = schemaRes.value;
  if (shimDef.validate) {
    try {
      shimDef.validate(args.taskName, validatedInputs);
    } catch (err) {
      if (err instanceof ShimValidationError) {
        return {
          httpStatus: 400,
          jobResult: {},
          responseBody: buildErrorResponse({
            requestId: args.requestId,
            operation,
            httpStatus: 400,
            status: "rejected",
            error: err.message,
            repairHint: err.repairHint,
          }),
        };
      }
      throw err;
    }
  }

  // Enforce per-tier enablement & 3-hour quarantine before running
  const tierCheck = await checkOrRecoverShimTier({
    tenantId: args.tenantId,
    clientId: args.clientId,
    shimVersionId: args.shimVersionId,
    shimName: args.shimName,
    taskName: args.taskName,
    inputs: validatedInputs,
    costClass: args.manifest.cost_class,
  });
  if (tierCheck.blocked) {
    recordSystemError({
      severity: "warn",
      category: "shim",
      code: tierCheck.code,
      message: tierCheck.message,
      hint: tierCheck.hint,
      shim: args.shimVersionId,
      task: args.taskName,
      request_id: args.requestId,
      client_id: args.clientId,
      http_status: tierCheck.httpStatus,
      details: {
        tier: tierCheck.tier,
        ...(tierCheck.quarantine
          ? { quarantine_until: tierCheck.quarantine.quarantine_until }
          : {}),
      },
    });
    return {
      httpStatus: tierCheck.httpStatus,
      jobResult: {
        tier: tierCheck.tier,
        error_code: tierCheck.code,
        error_message: tierCheck.message,
        error_hint: tierCheck.hint,
        ...(tierCheck.quarantine ? { quarantine: tierCheck.quarantine } : {}),
      },
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: tierCheck.httpStatus,
        status: "rejected",
        errorCode: tierCheck.code,
        error: tierCheck.message,
        errorHint: tierCheck.hint,
        errorDetails: {
          tier: tierCheck.tier,
          ...(tierCheck.quarantine
            ? { quarantine_until: tierCheck.quarantine.quarantine_until }
            : {}),
        },
      }),
    };
  }
  const activeTier = tierCheck.tier;

  // Insert running job row (always populating request_id)
  await pool.query(
    `INSERT INTO public.jobs
       (job_id, tenant_id, request_id, idempotency_key, client_id, namespace,
        shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'aws_bridge', $9, 'bridge_verified', 'running', $10::jsonb)`,
    [
      args.jobId,
      args.tenantId,
      args.requestId,
      args.idempotencyKey,
      args.clientId,
      args.namespace,
      args.shimVersionId,
      args.taskName,
      args.aiPolicy,
      JSON.stringify(args.inputRecord ?? { shim: args.shimName, task: args.taskName, inputs: args.rawInputs }),
    ],
  );

  const pendingSpend = new Set<string>();
  const logs: string[] = [];
  const startedAt = Date.now();

  const refundAllPending = async () => {
    for (const entryId of Array.from(pendingSpend)) {
      pendingSpend.delete(entryId);
      await refundBudget(entryId).catch(() => {});
    }
  };

  const ctx: ShimExecutionContext = {
    tenantId: args.tenantId,
    clientId: args.clientId,
    namespace: args.namespace,
    requestId: args.requestId,
    idempotencyKey: args.idempotencyKey,
    jobId: args.jobId,
    shimVersionId: args.shimVersionId,
    shimName: args.shimName,
    taskName: args.taskName,
    runtime: "aws_bridge",
    aiPolicy: args.aiPolicy,
    manifest: args.manifest,
    rawInputs: args.rawInputs,
    inputs: validatedInputs,
    resolvedTier: activeTier,
    async saveArtifact(opts) {
      return persistShimArtifact({
        tenantId: args.tenantId,
        namespace: args.namespace,
        jobId: args.jobId,
        shimVersionId: args.shimVersionId,
        taskName: args.taskName,
        name: opts.name,
        contentType: opts.contentType,
        bytes: opts.bytes,
        attestation: "bridge_verified",
        meta: opts.meta,
        includePresignedUrl: opts.includePresignedUrl,
        s3Key: opts.s3Key,
      });
    },
    async saveJsonArtifact(name, payload, opts) {
      const bytes = Buffer.from(JSON.stringify(payload, null, 2) + "\n", "utf-8");
      return ctx.saveArtifact({
        name,
        contentType: "application/json",
        bytes,
        meta: opts?.meta,
        includePresignedUrl: opts?.includePresignedUrl,
        s3Key: opts?.s3Key,
      });
    },
    async debitSpend(estimatedCostUsd: number) {
      const entryId = await debitBudget({
        jobId: args.jobId,
        shimName: args.shimName,
        estimatedCostUsd,
        dailyCapUsd: DEFAULT_DAILY_CAP_USD,
        monthlyCapUsd: DEFAULT_MONTHLY_CAP_USD,
        tenantId: args.tenantId,
      });
      pendingSpend.add(entryId);
      await pool.query("UPDATE public.jobs SET spend_entry_id = $2 WHERE job_id = $1", [
        args.jobId,
        entryId,
      ]);
      return entryId;
    },
    async settleSpend(entryId: string, actualCostUsd: number) {
      pendingSpend.delete(entryId);
      await settleBudget(entryId, actualCostUsd);
    },
    async refundSpend(entryId: string) {
      if (pendingSpend.has(entryId)) {
        pendingSpend.delete(entryId);
        await refundBudget(entryId).catch(() => {});
      }
    },
    log(message: string) {
      if (logs.length < 200) {
        logs.push(message.slice(0, 500));
      }
    },
  };

  try {
    const outcome: ShimTaskOutcome = await runWithTimeout(
      shimDef.execute(ctx),
      shimDef.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      `${args.shimVersionId}:${args.taskName}`,
    );

    const state = outcome.state === "failed" ? "failed" : "succeeded";
    if (state === "failed") {
      await refundAllPending();
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const errorCode = outcome.errorCode ?? (state === "failed" ? "SHIM_FAILED" : undefined);
    let errorHint = outcome.errorHint ? sanitizeErrorMessage(outcome.errorHint) : undefined;
    const errorMessage =
      state === "failed" ? sanitizeErrorMessage(outcome.error ?? outcome.summary) : undefined;
    let quarantineInfo: ShimQuarantineInfo | null = null;
    if (state === "failed") {
      const qDet = detectQuotaOrLimitFailure({
        httpStatus: outcome.httpStatus,
        errorCode,
        errorName: outcome.errorName,
        message: errorMessage ?? outcome.summary,
      });
      if (qDet.matched) {
        const qRes = await quarantineShimTier({
          tenantId: args.tenantId,
          shimVersionId: args.shimVersionId,
          shimName: args.shimName,
          tier: activeTier,
          taskName: args.taskName,
          code: qDet.code,
          reason: qDet.reason,
        }).catch(() => null);
        quarantineInfo = qRes?.info ?? null;
        if (quarantineInfo) {
          errorHint = `${summarizeTierLabel(activeTier)} quarantined until ${quarantineInfo.quarantine_until} (auto-rechecks in ${formatQuarantineRemaining(quarantineInfo.retry_after_sec * 1000)}).${errorHint ? ` ${errorHint}` : ""}`;
        }
      }
    }
    const jobResult: Record<string, unknown> = {
      summary: sanitizeErrorMessage(outcome.summary).slice(0, 240),
      duration_ms: durationMs,
      tier: activeTier,
      ...(logs.length > 0 ? { logs } : {}),
      ...(errorCode ? { error_code: errorCode } : {}),
      ...(outcome.errorName ? { error_name: outcome.errorName } : {}),
      ...(errorMessage ? { error_message: errorMessage } : {}),
      ...(errorHint ? { error_hint: errorHint } : {}),
      ...(outcome.errorDetails ? { error_details: outcome.errorDetails } : {}),
      ...(quarantineInfo
        ? { quarantined: true, quarantine_until: quarantineInfo.quarantine_until }
        : {}),
      ...(outcome.result ?? {}),
    };

    if (state === "failed") {
      recordSystemError({
        severity: "error",
        category: "shim",
        code: errorCode ?? "SHIM_FAILED",
        message: errorMessage ?? outcome.summary,
        hint: errorHint,
        shim: args.shimVersionId,
        task: args.taskName,
        job_id: args.jobId,
        request_id: args.requestId,
        client_id: args.clientId,
        http_status: outcome.httpStatus ?? 502,
        duration_ms: durationMs,
        details: {
          ...(outcome.errorDetails ?? {}),
          ...(logs.length > 0 ? { logs: logs.slice(-10) } : {}),
        },
      });
    }

    const taskBackupKey = await backupTaskToS3(args.jobId, {
      job_id: args.jobId,
      request_id: args.requestId,
      namespace: args.namespace,
      client_id: args.clientId,
      shim: args.shimVersionId,
      task: args.taskName,
      state,
      ...jobResult,
      ...(outcome.backupExtras ?? {}),
    }).catch(() => null);

    await pool.query(
      `UPDATE public.jobs
       SET state = $2, s3_backup_key = $3, result_json = $4::jsonb, updated_at = now()
       WHERE job_id = $1`,
      [args.jobId, state, taskBackupKey, JSON.stringify(jobResult)],
    );

    const httpStatus = outcome.httpStatus ?? (state === "succeeded" ? 200 : 502);
    const responseBody: Record<string, unknown> =
      state === "succeeded"
        ? {
            status: "ok",
            request_id: args.requestId,
            operation,
            job: {
              job_id: args.jobId,
              state: "succeeded",
              attestation: "bridge_verified",
              ...(taskBackupKey ? { task_backup_key: taskBackupKey } : {}),
              ...jobResult,
              ...(outcome.responseExtras ?? {}),
            },
          }
        : buildErrorResponse({
            requestId: args.requestId,
            operation,
            httpStatus,
            status: "error",
            errorCode,
            errorName: outcome.errorName,
            error: errorMessage ?? outcome.summary,
            errorHint,
            errorDetails: outcome.errorDetails,
            job: {
              job_id: args.jobId,
              state: "failed",
              attestation: "bridge_verified",
              ...(taskBackupKey ? { task_backup_key: taskBackupKey } : {}),
              ...jobResult,
              ...(outcome.responseExtras ?? {}),
            },
          });

    return { httpStatus, responseBody, jobResult };
  } catch (err) {
    await refundAllPending();

    const durationMs = Math.max(0, Date.now() - startedAt);
    const enriched = classifyShimError(err, { shim: args.shimVersionId, task: args.taskName });
    let finalHint = enriched.hint;
    let quarantineInfo: ShimQuarantineInfo | null = null;
    const qDet = detectQuotaOrLimitFailure({
      httpStatus: enriched.httpStatus,
      errorCode: enriched.code,
      errorName: enriched.errorName,
      message: enriched.message,
    });
    if (qDet.matched) {
      const qRes = await quarantineShimTier({
        tenantId: args.tenantId,
        shimVersionId: args.shimVersionId,
        shimName: args.shimName,
        tier: activeTier,
        taskName: args.taskName,
        code: qDet.code,
        reason: qDet.reason,
      }).catch(() => null);
      quarantineInfo = qRes?.info ?? null;
      if (quarantineInfo) {
        finalHint = `${summarizeTierLabel(activeTier)} quarantined until ${quarantineInfo.quarantine_until} (auto-rechecks in ${formatQuarantineRemaining(quarantineInfo.retry_after_sec * 1000)}).${finalHint ? ` ${finalHint}` : ""}`;
      }
    }
    const summary = `${enriched.errorName}: ${enriched.message}`.slice(0, 240);
    const jobResult: Record<string, unknown> = {
      summary,
      duration_ms: durationMs,
      tier: activeTier,
      error_code: enriched.code,
      error_name: enriched.errorName,
      error_message: enriched.message,
      ...(finalHint ? { error_hint: finalHint } : {}),
      ...(enriched.details ? { error_details: enriched.details } : {}),
      ...(quarantineInfo
        ? { quarantined: true, quarantine_until: quarantineInfo.quarantine_until }
        : {}),
      ...(logs.length > 0 ? { logs } : {}),
    };

    recordSystemError({
      severity: "error",
      category: "shim",
      code: enriched.code,
      message: enriched.message,
      hint: finalHint,
      shim: args.shimVersionId,
      task: args.taskName,
      job_id: args.jobId,
      request_id: args.requestId,
      client_id: args.clientId,
      http_status: enriched.httpStatus,
      field: enriched.repairHint?.field_path || undefined,
      duration_ms: durationMs,
      details: {
        error_name: enriched.errorName,
        ...(enriched.details ?? {}),
        ...(quarantineInfo ? { quarantine_until: quarantineInfo.quarantine_until } : {}),
        ...(logs.length > 0 ? { logs: logs.slice(-10) } : {}),
      },
    });

    const failedBackupKey = await backupTaskToS3(args.jobId, {
      job_id: args.jobId,
      request_id: args.requestId,
      namespace: args.namespace,
      client_id: args.clientId,
      shim: args.shimVersionId,
      task: args.taskName,
      state: "failed",
      ...jobResult,
    }).catch(() => null);

    await pool
      .query(
        `UPDATE public.jobs
         SET state = 'failed', s3_backup_key = $2, result_json = $3::jsonb, updated_at = now()
         WHERE job_id = $1`,
        [args.jobId, failedBackupKey, JSON.stringify(jobResult)],
      )
      .catch(() => {});

    return {
      httpStatus: enriched.httpStatus,
      jobResult,
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: enriched.httpStatus,
        errorCode: enriched.code,
        errorName: enriched.errorName,
        error: enriched.message,
        errorHint: finalHint,
        errorDetails: quarantineInfo
          ? { ...(enriched.details ?? {}), quarantine_until: quarantineInfo.quarantine_until }
          : enriched.details,
        repairHint: enriched.repairHint,
        job: {
          job_id: args.jobId,
          state: "failed",
          attestation: "bridge_verified",
          summary,
        },
      }),
    };
  }
}

export async function executeDynamicJsShim(args: {
  tenantId: string;
  clientId: string;
  namespace: string;
  requestId: string;
  idempotencyKey: string;
  operation?: string;
  jobId: string;
  shimVersionId: string;
  taskName: string;
  aiPolicy: string;
  manifest: ShimManifestShape;
  readinessStatus: string | null;
  entrypoint: string;
  sourceCode: string;
  rawInputs: Array<{ name: string; mode?: string; value?: unknown }>;
  inputRecord?: Record<string, unknown>;
}): Promise<ShimExecutionResult> {
  const operation = args.operation ?? "submit_job";

  // Validate declared task & input_schema BEFORE inserting a job row
  const declaredTasks = Array.isArray(args.manifest.tasks) ? args.manifest.tasks : [];
  let validatedParams = extractInputMap(args.rawInputs);
  if (declaredTasks.length > 0) {
    const taskDef = declaredTasks.find((t) => t.name === args.taskName);
    if (!taskDef) {
      const msg = `Unknown task '${args.taskName}' for shim '${args.shimVersionId}'. Valid tasks: ${declaredTasks.map((t) => t.name).join(", ")}`;
      return {
        httpStatus: 400,
        jobResult: {},
        responseBody: buildErrorResponse({
          requestId: args.requestId,
          operation,
          httpStatus: 400,
          status: "rejected",
          error: msg,
          repairHint: { field_path: "task", message: msg },
        }),
      };
    }
    const schemaRes = validateTaskInputs(taskDef.input_schema, validatedParams);
    if (!schemaRes.ok) {
      return {
        httpStatus: 400,
        jobResult: {},
        responseBody: buildErrorResponse({
          requestId: args.requestId,
          operation,
          httpStatus: 400,
          status: "rejected",
          error: schemaRes.message,
          repairHint: { field_path: schemaRes.field_path, message: schemaRes.message },
        }),
      };
    }
    validatedParams = schemaRes.value;
  }

  // Enforce per-tier enablement & 3-hour quarantine before running
  const dynShimName = args.shimVersionId.split("@")[0] ?? args.shimVersionId;
  const dynTierCheck = await checkOrRecoverShimTier({
    tenantId: args.tenantId,
    shimVersionId: args.shimVersionId,
    shimName: dynShimName,
    taskName: args.taskName,
    inputs: validatedParams,
    costClass: args.manifest.cost_class,
  });
  if (dynTierCheck.blocked) {
    recordSystemError({
      severity: "warn",
      category: "shim",
      code: dynTierCheck.code,
      message: dynTierCheck.message,
      hint: dynTierCheck.hint,
      shim: args.shimVersionId,
      task: args.taskName,
      request_id: args.requestId,
      client_id: args.clientId,
      http_status: dynTierCheck.httpStatus,
      details: { tier: dynTierCheck.tier },
    });
    return {
      httpStatus: dynTierCheck.httpStatus,
      jobResult: {
        tier: dynTierCheck.tier,
        error_code: dynTierCheck.code,
        error_message: dynTierCheck.message,
        error_hint: dynTierCheck.hint,
        ...(dynTierCheck.quarantine ? { quarantine: dynTierCheck.quarantine } : {}),
      },
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: dynTierCheck.httpStatus,
        status: "rejected",
        errorCode: dynTierCheck.code,
        error: dynTierCheck.message,
        errorHint: dynTierCheck.hint,
      }),
    };
  }
  const dynActiveTier = dynTierCheck.tier;

  // First-run readiness gate: verify unverified/stale/failed dynamic shims before executing
  if (args.readinessStatus !== "ready") {
    const readiness = await verifyAndPersistShimReadiness(args.tenantId, args.shimVersionId);
    if (!readiness.ready) {
      const msg = `SHIM_NOT_READY: ${readiness.summary}`;
      const hint = "Open Workshop → Details and click Test to see which check or secret needs attention.";
      const failedResult = {
        summary: msg.slice(0, 240),
        error_code: "SHIM_NOT_READY",
        error_message: msg,
        error_hint: hint,
        readiness,
      };
      recordSystemError({
        severity: "error",
        category: "shim",
        code: "SHIM_NOT_READY",
        message: msg,
        hint,
        shim: args.shimVersionId,
        task: args.taskName,
        job_id: args.jobId,
        request_id: args.requestId,
        client_id: args.clientId,
        http_status: 422,
      });
      await pool.query(
        `INSERT INTO public.jobs
           (job_id, tenant_id, request_id, idempotency_key, client_id, namespace,
            shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json, result_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'amplify_js', $9, 'bridge_verified', 'failed', $10::jsonb, $11::jsonb)`,
        [
          args.jobId,
          args.tenantId,
          args.requestId,
          args.idempotencyKey,
          args.clientId,
          args.namespace,
          args.shimVersionId,
          args.taskName,
          args.aiPolicy,
          JSON.stringify(args.inputRecord ?? { task: args.taskName, inputs: args.rawInputs }),
          JSON.stringify(failedResult),
        ],
      );
      return {
        httpStatus: 422,
        jobResult: failedResult,
        responseBody: {
          status: "rejected",
          request_id: args.requestId,
          operation,
          error: msg,
          readiness,
          job: {
            job_id: args.jobId,
            state: "failed",
            runtime: "amplify_js",
            summary: msg.slice(0, 240),
          },
        },
      };
    }
  }

  await pool.query(
    `INSERT INTO public.jobs
       (job_id, tenant_id, request_id, idempotency_key, client_id, namespace,
        shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'amplify_js', $9, 'bridge_verified', 'running', $10::jsonb)`,
    [
      args.jobId,
      args.tenantId,
      args.requestId,
      args.idempotencyKey,
      args.clientId,
      args.namespace,
      args.shimVersionId,
      args.taskName,
      args.aiPolicy,
      JSON.stringify(args.inputRecord ?? { task: args.taskName, inputs: args.rawInputs }),
    ],
  );

  const resolvedImg = await resolveArtifactImageInput(args.tenantId, validatedParams);
  if (!resolvedImg.ok) {
    const msg = resolvedImg.message;
    await pool.query(
      `UPDATE public.jobs
       SET state = 'failed', result_json = $2::jsonb, updated_at = now()
       WHERE job_id = $1`,
      [args.jobId, JSON.stringify({ summary: msg, error_code: "INVALID_INPUT", error_message: msg })],
    );
    return {
      httpStatus: 400,
      jobResult: { summary: msg, error_code: "INVALID_INPUT", error_message: msg },
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: 400,
        status: "rejected",
        errorCode: "INVALID_INPUT",
        error: msg,
        repairHint: { field_path: "image_artifact_id", message: msg },
      }),
    };
  }

  const startedAt = Date.now();
  const jsResult = await runJsShimInAmplify({
    sourceCode: args.sourceCode,
    entrypoint: args.entrypoint,
    manifest: args.manifest as Record<string, unknown>,
    task: args.taskName,
    params: resolvedImg.params,
  });

  const emittedOutputs: PersistedArtifact[] = [];
  for (const out of jsResult.outputs) {
    const bytes = out.data_base64
      ? Buffer.from(out.data_base64, "base64")
      : Buffer.from(
          typeof out.inline_value === "string"
            ? out.inline_value
            : JSON.stringify(out.inline_value ?? {}, null, 2),
          "utf-8",
        );
    const mimeType =
      out.mime_type || (out.data_base64 ? "application/octet-stream" : "application/json");
    const persisted = await persistShimArtifact({
      tenantId: args.tenantId,
      namespace: args.namespace,
      jobId: args.jobId,
      shimVersionId: args.shimVersionId,
      taskName: args.taskName,
      name: out.name,
      contentType: mimeType,
      bytes,
      attestation: "bridge_verified",
    });
    emittedOutputs.push(persisted);
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  const taskBackupKey = await backupTaskToS3(args.jobId, {
    job_id: args.jobId,
    request_id: args.requestId,
    shim: args.shimVersionId,
    task: args.taskName,
    state: jsResult.status,
    duration_ms: durationMs,
    summary: jsResult.summary,
    outputs: emittedOutputs,
    metrics: jsResult.metrics,
    logs: jsResult.logs,
  }).catch(() => null);

  const primary = emittedOutputs[0] ?? null;
  const jobResult: Record<string, unknown> = {
    summary: jsResult.summary,
    duration_ms: durationMs,
    outputs: emittedOutputs,
    metrics: jsResult.metrics,
    logs: jsResult.logs,
    ...(primary
      ? {
          artifact_id: primary.artifact_id,
          download_url: primary.download_url,
          inline_url: primary.inline_url,
          sha256: primary.sha256,
        }
      : {}),
    ...(jsResult.error ? { error_code: "JS_SHIM_ERROR", error_message: sanitizeErrorMessage(jsResult.error) } : {}),
  };

  let dynQuarantineInfo: ShimQuarantineInfo | null = null;
  if (jsResult.status !== "succeeded") {
    const qDet = detectQuotaOrLimitFailure({
      message: jsResult.error ?? jsResult.summary,
    });
    if (qDet.matched) {
      const qRes = await quarantineShimTier({
        tenantId: args.tenantId,
        shimVersionId: args.shimVersionId,
        shimName: dynShimName,
        tier: dynActiveTier,
        taskName: args.taskName,
        code: qDet.code,
        reason: qDet.reason,
      }).catch(() => null);
      dynQuarantineInfo = qRes?.info ?? null;
    }
    recordSystemError({
      severity: "error",
      category: "shim",
      code: qDet.matched ? qDet.code : "JS_SHIM_ERROR",
      message: jsResult.error ?? jsResult.summary,
      hint: dynQuarantineInfo
        ? `Quarantined until ${dynQuarantineInfo.quarantine_until} (auto-rechecks in ${formatQuarantineRemaining(dynQuarantineInfo.retry_after_sec * 1000)}).`
        : "Review the custom shim's logs and code in Workshop.",
      shim: args.shimVersionId,
      task: args.taskName,
      job_id: args.jobId,
      request_id: args.requestId,
      client_id: args.clientId,
      http_status: qDet.matched ? 429 : 502,
      duration_ms: durationMs,
      details: {
        ...(dynQuarantineInfo ? { quarantine_until: dynQuarantineInfo.quarantine_until } : {}),
        ...(jsResult.logs.length > 0 ? { logs: jsResult.logs.slice(-10) } : {}),
      },
    });
  }

  if (dynQuarantineInfo) {
    jobResult.quarantined = true;
    jobResult.quarantine_until = dynQuarantineInfo.quarantine_until;
  }

  await pool.query(
    `UPDATE public.jobs
     SET state = $2, s3_backup_key = $3, result_json = $4::jsonb, updated_at = now()
     WHERE job_id = $1`,
    [args.jobId, jsResult.status, taskBackupKey, JSON.stringify(jobResult)],
  );

  const httpStatus = jsResult.status === "succeeded" ? 200 : 502;
  const responseBody: Record<string, unknown> = {
    status: jsResult.status === "succeeded" ? "ok" : "error",
    request_id: args.requestId,
    operation,
    ...(jsResult.status !== "succeeded"
      ? { error: sanitizeErrorMessage(jsResult.error || jsResult.summary || "Custom shim failed.") }
      : {}),
    job: {
      job_id: args.jobId,
      state: jsResult.status,
      runtime: "amplify_js",
      attestation: "bridge_verified",
      s3_backup_key: taskBackupKey,
      ...jobResult,
    },
  };

  return { httpStatus, responseBody, jobResult };
}

export async function runDirectBuiltInTask(args: {
  shimName: string;
  version?: string;
  taskName: string;
  inputs: Record<string, unknown>;
  inputSummary?: Record<string, unknown>;
  tenantId?: string;
  clientId?: string;
  namespace?: string;
}): Promise<{
  ok: boolean;
  jobId: string;
  state: "succeeded" | "failed";
  summary: string;
  error?: string;
  jobResult: Record<string, unknown>;
}> {
  const tenantId = args.tenantId ?? "default";
  const version = args.version ?? "1.0.0";
  const shimVersionId = `${args.shimName}@${version}`;
  const jobId = `job_${ulid()}`;
  const requestId = `req_${ulid()}`;
  const idempotencyKey = crypto.randomUUID();

  // Pull authoritative manifest/ai_policy from DB if available, otherwise fall back gracefully
  let manifest: ShimManifestShape = { runtime: "aws_bridge" };
  let aiPolicy = "none";
  try {
    const { rows } = await pool.query<{
      ai_policy: string;
      manifest_json: ShimManifestShape;
    }>(
      `SELECT ai_policy, manifest_json
       FROM public.shim_versions
       WHERE shim_version_id = $1 AND tenant_id = $2
       LIMIT 1`,
      [shimVersionId, tenantId],
    );
    if (rows[0]) {
      aiPolicy = rows[0].ai_policy;
      manifest = rows[0].manifest_json ?? manifest;
    }
  } catch {
    // Let executeBuiltInShim surface DB errors consistently
  }

  const rawInputs = Object.entries(args.inputs)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ({ name, mode: "inline", value }));

  const execRes = await executeBuiltInShim({
    tenantId,
    clientId: args.clientId ?? "amplify_ui",
    namespace: args.namespace ?? "demo",
    requestId,
    idempotencyKey,
    operation: "direct_action",
    jobId,
    shimVersionId,
    shimName: args.shimName,
    taskName: args.taskName,
    aiPolicy,
    manifest,
    rawInputs,
    inputRecord: args.inputSummary ?? args.inputs,
  });

  const jobObj = execRes.responseBody.job as Record<string, unknown> | undefined;
  const ok = execRes.httpStatus < 400 && execRes.responseBody.status === "ok";
  const summary =
    typeof jobObj?.summary === "string"
      ? jobObj.summary
      : typeof execRes.responseBody.error === "string"
        ? execRes.responseBody.error
        : ok
          ? `${shimVersionId}:${args.taskName} succeeded`
          : `${shimVersionId}:${args.taskName} failed`;

  return {
    ok,
    jobId,
    state: ok ? "succeeded" : "failed",
    summary,
    error: typeof execRes.responseBody.error === "string" ? execRes.responseBody.error : undefined,
    jobResult: execRes.jobResult,
  };
}
