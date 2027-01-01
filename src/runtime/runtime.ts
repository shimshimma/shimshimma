// lib/shims/runtime.ts
// Unified, leak-free execution engine for all ShimShimma built-in (aws_bridge)
// and dynamic (amplify_js) shims. Shared by envelope-processor.ts and actions.ts.
import crypto from "node:crypto";
import { ulid } from "ulid";
import {
  backupAssetToS3,
  backupTaskToS3,
  getPresignedAssetUrl,
  headAssetInS3,
  isValidStagedS3Key,
  readAssetFromS3,
} from "@/aws/s3";
import { pool, withTransaction } from "@/aws/db";
import { recordSystemError } from "@/core/error-log";
import { logDebug, logError, logInfo, logWarn } from "@/core/logger";
import { runJsShimInAmplify } from "@/runtime/js-runner";
import { runPythonShimInVenv } from "@/runtime/python-runner";
import type { IocRoutingConfig } from "@/runtime/ioc-mailbox-proxy";
import { sanitizeErrorMessage } from "@/core/net-guard";
import {
  detectQuotaOrLimitFailure,
  formatQuarantineRemaining,
  parseShimQuarantine,
  quarantineShim,
} from "@/runtime/quarantine";
import { verifyAndPersistShimReadiness } from "@/runtime/readiness";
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
  type ShimAiTicket,
  ShimAiTicketYield,
  isShimAiTicketYield,
  type ShimManifestShape,
  type ShimQuarantineInfo,
  type ShimTaskOutcome,
} from "@/runtime/types";

const DEFAULT_TIMEOUT_MS = 120_000;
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

export function guessMimeFromFilename(filename: string): string {
  const low = filename.toLowerCase();
  if (low.endsWith(".mp4")) return "video/mp4";
  if (low.endsWith(".webm")) return "video/webm";
  if (low.endsWith(".mov")) return "video/quicktime";
  if (low.endsWith(".mkv")) return "video/x-matroska";
  if (low.endsWith(".mp3")) return "audio/mpeg";
  if (low.endsWith(".wav")) return "audio/wav";
  if (low.endsWith(".ogg")) return "audio/ogg";
  if (low.endsWith(".m4a")) return "audio/mp4";
  if (low.endsWith(".png")) return "image/png";
  if (low.endsWith(".jpg") || low.endsWith(".jpeg")) return "image/jpeg";
  if (low.endsWith(".webp")) return "image/webp";
  if (low.endsWith(".gif")) return "image/gif";
  if (low.endsWith(".svg")) return "image/svg+xml";
  if (low.endsWith(".pdf")) return "application/pdf";
  if (low.endsWith(".html") || low.endsWith(".htm")) return "text/html";
  if (low.endsWith(".json")) return "application/json";
  if (low.endsWith(".md")) return "text/markdown";
  if (low.endsWith(".txt") || low.endsWith(".toml") || low.endsWith(".lock") || low.endsWith(".mod")) {
    return "text/plain";
  }
  if (low.endsWith(".zip")) return "application/zip";
  return "application/octet-stream";
}

function isGenericMime(mime?: string | null): boolean {
  const ct = (mime ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  return !ct || ct === "application/octet-stream";
}

export async function registerS3Artifact(args: {
  tenantId: string;
  namespace: string;
  jobId: string | null;
  name: string;
  s3Key: string;
  contentType?: string;
  attestation?: "bridge_verified";
  includePresignedUrl?: boolean;
}): Promise<PersistedArtifact | null> {
  const s3Key = args.s3Key.trim();
  if (!isValidStagedS3Key(s3Key)) return null;

  const head = await headAssetInS3(s3Key);
  if (!head) return null;

  const guessedMime = guessMimeFromFilename(args.name || s3Key);
  const mimeType =
    !isGenericMime(args.contentType)
      ? args.contentType!.trim()
      : !isGenericMime(head.contentType)
        ? head.contentType
        : guessedMime;

  const artifactId = `art_${ulid()}`;
  const sha256 = crypto
    .createHash("sha256")
    .update(`${s3Key}:${head.etag ?? head.byteSize}`)
    .digest("hex");
  const downloadUrl = `/api/artifacts/${artifactId}/download`;
  const inlineUrl = `${downloadUrl}?inline=1`;
  const attestation = args.attestation ?? "client_delegated";

  await pool.query(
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
      s3Key,
      mimeType,
      head.byteSize,
      attestation,
      args.jobId,
    ],
  );

  const presignedUrl = await getPresignedAssetUrl(s3Key, 3600).catch(() => null);

  return {
    artifact_id: artifactId,
    name: args.name || s3Key.split("/").pop() || artifactId,
    mime_type: mimeType,
    byte_size: head.byteSize,
    sha256,
    download_url: downloadUrl,
    inline_url: inlineUrl,
    s3_backup_key: s3Key,
    ...(presignedUrl ? { presigned_url: presignedUrl, s3_download_url: presignedUrl } : {}),
  };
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
  attestation?: "bridge_verified";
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

  const presignedUrl = s3BackupKey
    ? await getPresignedAssetUrl(s3BackupKey, 3600).catch(() => null)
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
    ...(presignedUrl ? { presigned_url: presignedUrl, s3_download_url: presignedUrl } : {}),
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

async function checkShimQuarantine(args: {
  tenantId: string;
  shimVersionId: string;
}): Promise<
  | { blocked: false }
  | {
      blocked: true;
      httpStatus: number;
      code: ShimErrorCode;
      message: string;
      hint: string;
      quarantine?: ShimQuarantineInfo;
    }
> {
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
      [args.tenantId, args.shimVersionId],
    );
    row = res.rows[0];
  } catch {
    return { blocked: false };
  }

  const parsed = parseShimQuarantine(row?.readiness_status, row?.readiness_report_json, Date.now());
  if (parsed.active && parsed.info) {
    const remaining = formatQuarantineRemaining(parsed.remainingMs);
    return {
      blocked: true,
      httpStatus: 429,
      code: "SHIM_QUARANTINED",
      message: `${args.shimVersionId} is quarantined after hitting ${parsed.info.error_code}. Next automatic check in ${remaining} (${parsed.info.quarantine_until}).`,
      hint: "Wait for the automatic 3-hour re-check, or run a readiness check in Shims → Access & Health.",
      quarantine: parsed.info,
    };
  }

  return { blocked: false };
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
  aiMode?: "api" | "custom_ai";
  aiAnswers?: string[];
  aiRunId?: string;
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

  // Enforce shim-level quarantine before running
  const qCheck = await checkShimQuarantine({
    tenantId: args.tenantId,
    shimVersionId: args.shimVersionId,
  });
  if (qCheck.blocked) {
    recordSystemError({
      severity: "warn",
      category: "shim",
      code: qCheck.code,
      message: qCheck.message,
      hint: qCheck.hint,
      shim: args.shimVersionId,
      task: args.taskName,
      request_id: args.requestId,
      client_id: args.clientId,
      http_status: qCheck.httpStatus,
      details: qCheck.quarantine
        ? { quarantine_until: qCheck.quarantine.quarantine_until }
        : undefined,
    });
    return {
      httpStatus: qCheck.httpStatus,
      jobResult: {
        error_code: qCheck.code,
        error_message: qCheck.message,
        error_hint: qCheck.hint,
        ...(qCheck.quarantine ? { quarantine: qCheck.quarantine } : {}),
      },
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: qCheck.httpStatus,
        status: "rejected",
        errorCode: qCheck.code,
        error: qCheck.message,
        errorHint: qCheck.hint,
        errorDetails: qCheck.quarantine
          ? { quarantine_until: qCheck.quarantine.quarantine_until }
          : undefined,
      }),
    };
  }

  // Insert running job row (always populating request_id)
  await pool.query(
    `INSERT INTO public.jobs
       (job_id, tenant_id, request_id, idempotency_key, client_id, namespace,
        shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'aws_bridge', $9, 'bridge_verified', 'running', $10::jsonb)
     ON CONFLICT (job_id) DO UPDATE SET state = 'running', result_json = NULL, updated_at = now()`,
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

  const logs: string[] = [];
  const startedAt = Date.now();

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
    aiMode: args.aiMode ?? "api",
    manifest: args.manifest,
    rawInputs: args.rawInputs,
    inputs: validatedInputs,
    async requestAI(request, apiCall) {
      if ((args.aiMode ?? "api") === "api") return apiCall();
      const answerIndex = aiAnswerIndex++;
      const supplied = args.aiAnswers?.[answerIndex];
      if (typeof supplied === "string") return supplied;
      const runId = args.aiRunId ?? args.jobId;
      const ticket: ShimAiTicket = {
        ticket_id: `tkt_${runId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-24)}_${answerIndex + 1}`,
        model_hint: request.model.slice(0, 120),
        required_format: request.requiredFormat ?? "text",
        messages: request.messages.slice(0, 24).map((message) => ({
          role: message.role,
          content: message.content.slice(0, 24_000),
        })),
        step_index: answerIndex + 1,
      };
      throw new ShimAiTicketYield(ticket);
    },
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
    log(message: string) {
      const clean = message.slice(0, 500);
      if (logs.length < 200) {
        logs.push(clean);
      }
      logDebug("shim.builtin.log", {
        component: "shim.runtime",
        shim: args.shimVersionId,
        task: args.taskName,
        job_id: args.jobId,
        message: clean,
      });
    },
  };
  let aiAnswerIndex = 0;

  logInfo("shim.run.start", {
    component: "shim.runtime",
    runtime: "aws_bridge",
    shim: args.shimVersionId,
    task: args.taskName,
    job_id: args.jobId,
    client_id: args.clientId,
  });

  try {
    let outcome: ShimTaskOutcome;
    try {
      outcome = await runWithTimeout(
        shimDef.execute(ctx),
        shimDef.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        `${args.shimVersionId}:${args.taskName}`,
      );
    } catch (err) {
      if (!isShimAiTicketYield(err)) throw err;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const ticketResult = {
        summary: "Waiting for the connected chat model to complete this AI step.",
        ai_mode: "custom_ai",
        status: "NEEDS_AI",
        ticket: err.ticket,
        duration_ms: durationMs,
      };
      await pool.query(
        `UPDATE public.jobs SET state = 'running', result_json = $2::jsonb, updated_at = now() WHERE job_id = $1`,
        [args.jobId, JSON.stringify(ticketResult)],
      );
      return {
        httpStatus: 200,
        jobResult: ticketResult,
        responseBody: {
          status: "ok",
          request_id: args.requestId,
          operation,
          job: {
            job_id: args.jobId,
            state: "running",
            attestation: "bridge_verified",
            ...ticketResult,
          },
        },
      };
    }

    const state = outcome.state === "failed" ? "failed" : "succeeded";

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
        const qRes = await quarantineShim({
          tenantId: args.tenantId,
          shimVersionId: args.shimVersionId,
          taskName: args.taskName,
          code: qDet.code,
          reason: qDet.reason,
        }).catch(() => null);
        quarantineInfo = qRes?.info ?? null;
        if (quarantineInfo) {
          logWarn("shim.quarantine.triggered", {
            component: "shim.runtime",
            shim: args.shimVersionId,
            task: args.taskName,
            code: qDet.code,
            until: quarantineInfo.quarantine_until,
          });
          errorHint = `Quarantined until ${quarantineInfo.quarantine_until} (auto-rechecks in ${formatQuarantineRemaining(quarantineInfo.retry_after_sec * 1000)}).${errorHint ? ` ${errorHint}` : ""}`;
        }
      }
      logError("shim.run.failed", errorMessage ?? outcome.summary, {
        component: "shim.runtime",
        runtime: "aws_bridge",
        shim: args.shimVersionId,
        task: args.taskName,
        job_id: args.jobId,
        client_id: args.clientId,
        error_code: errorCode,
        duration_ms: durationMs,
      });
    } else {
      logInfo("shim.run.complete", {
        component: "shim.runtime",
        runtime: "aws_bridge",
        shim: args.shimVersionId,
        task: args.taskName,
        job_id: args.jobId,
        client_id: args.clientId,
        status: state,
        output_count: Array.isArray(outcome.result?.outputs) ? outcome.result.outputs.length : 0,
        log_count: logs.length,
        duration_ms: durationMs,
      });
    }
    const jobResult: Record<string, unknown> = {
      summary: sanitizeErrorMessage(outcome.summary).slice(0, 240),
      duration_ms: durationMs,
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
      const qRes = await quarantineShim({
        tenantId: args.tenantId,
        shimVersionId: args.shimVersionId,
        taskName: args.taskName,
        code: qDet.code,
        reason: qDet.reason,
      }).catch(() => null);
      quarantineInfo = qRes?.info ?? null;
      if (quarantineInfo) {
        finalHint = `Quarantined until ${quarantineInfo.quarantine_until} (auto-rechecks in ${formatQuarantineRemaining(quarantineInfo.retry_after_sec * 1000)}).${finalHint ? ` ${finalHint}` : ""}`;
      }
    }
    const summary = `${enriched.errorName}: ${enriched.message}`.slice(0, 240);
    const jobResult: Record<string, unknown> = {
      summary,
      duration_ms: durationMs,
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
  aiMode?: "api" | "custom_ai";
  aiAnswers?: string[];
  aiRunId?: string;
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

  // Enforce shim-level quarantine before running
  const dynQCheck = await checkShimQuarantine({
    tenantId: args.tenantId,
    shimVersionId: args.shimVersionId,
  });
  if (dynQCheck.blocked) {
    recordSystemError({
      severity: "warn",
      category: "shim",
      code: dynQCheck.code,
      message: dynQCheck.message,
      hint: dynQCheck.hint,
      shim: args.shimVersionId,
      task: args.taskName,
      request_id: args.requestId,
      client_id: args.clientId,
      http_status: dynQCheck.httpStatus,
    });
    return {
      httpStatus: dynQCheck.httpStatus,
      jobResult: {
        error_code: dynQCheck.code,
        error_message: dynQCheck.message,
        error_hint: dynQCheck.hint,
        ...(dynQCheck.quarantine ? { quarantine: dynQCheck.quarantine } : {}),
      },
      responseBody: buildErrorResponse({
        requestId: args.requestId,
        operation,
        httpStatus: dynQCheck.httpStatus,
        status: "rejected",
        errorCode: dynQCheck.code,
        error: dynQCheck.message,
        errorHint: dynQCheck.hint,
      }),
    };
  }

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
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'amplify_js', $9, 'bridge_verified', 'running', $10::jsonb)
     ON CONFLICT (job_id) DO UPDATE SET state = 'running', result_json = NULL, updated_at = now()`,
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
  logInfo("shim.run.start", {
    component: "shim.runtime",
    runtime: "amplify_js",
    shim: args.shimVersionId,
    task: args.taskName,
    job_id: args.jobId,
    client_id: args.clientId,
  });
  let aiAnswerIndex = 0;
  let jsResult: Awaited<ReturnType<typeof runJsShimInAmplify>>;
  try {
    jsResult = await runJsShimInAmplify({
      shimVersionId: args.shimVersionId,
      sourceCode: args.sourceCode,
      entrypoint: args.entrypoint,
      manifest: args.manifest as Record<string, unknown>,
      task: args.taskName,
      params: resolvedImg.params,
      aiMode: args.aiMode ?? "api",
      aiRequest: async (rawRequest, rawApiCall) => {
        if (!rawRequest || typeof rawRequest !== "object" || Array.isArray(rawRequest)) {
          throw new ShimValidationError("AI request must be an object.");
        }
        const request = rawRequest as Record<string, unknown>;
        const rawMessages = Array.isArray(request.messages) ? request.messages : [];
        const messages: ShimAiTicket["messages"] = [];
        for (const raw of rawMessages.slice(0, 24)) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const item = raw as Record<string, unknown>;
          if (!["system", "user", "assistant"].includes(String(item.role))) continue;
          if (typeof item.content === "string") {
            messages.push({ role: item.role as "system" | "user" | "assistant", content: item.content.slice(0, 24_000) });
            continue;
          }
          if (!Array.isArray(item.content) || item.content.length > 16) continue;
          const content: Array<Record<string, unknown>> = [];
          for (const part of item.content) {
            if (!part || typeof part !== "object" || Array.isArray(part)) continue;
            const value = part as Record<string, unknown>;
            if (value.type === "text" && typeof value.text === "string") {
              content.push({ type: "text", text: value.text.slice(0, 24_000) });
            } else if (value.type === "image_url" && value.image_url && typeof value.image_url === "object") {
              const imageUrl = (value.image_url as Record<string, unknown>).url;
              if (typeof imageUrl === "string" && imageUrl.length <= 5_500_000 && /^(https:\/\/|data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(imageUrl)) {
                content.push({ type: "image_url", image_url: { url: imageUrl } });
              }
            }
          }
          if (content.length > 0) messages.push({ role: item.role as "system" | "user" | "assistant", content });
        }
        if (messages.length === 0) throw new ShimValidationError("AI request requires messages.");
        if ((args.aiMode ?? "api") === "api") {
          if (typeof rawApiCall !== "function") throw new ShimValidationError("API mode requires a native provider callback.");
          const value = await (rawApiCall as () => Promise<unknown>)();
          if (typeof value !== "string") throw new ShimValidationError("Native AI callback must return text.");
          return value;
        }
        const answerIndex = aiAnswerIndex++;
        const supplied = args.aiAnswers?.[answerIndex];
        if (typeof supplied === "string") return supplied;
        throw new ShimAiTicketYield({
          ticket_id: `tkt_${(args.aiRunId ?? args.jobId).replace(/[^a-zA-Z0-9_-]/g, "").slice(-24)}_${answerIndex + 1}`,
          model_hint: typeof request.model === "string" ? request.model.slice(0, 120) : "chat_bot",
          required_format: request.required_format === "json" ? "json" : "text",
          messages,
          step_index: answerIndex + 1,
        });
      },
    });
  } catch (err) {
    if (!isShimAiTicketYield(err)) throw err;
    const ticketResult = {
      summary: "Waiting for the connected chat model to complete this AI step.",
      ai_mode: "custom_ai",
      status: "NEEDS_AI",
      ticket: err.ticket,
      duration_ms: Math.max(0, Date.now() - startedAt),
    };
    await pool.query(
      `UPDATE public.jobs SET state = 'running', result_json = $2::jsonb, updated_at = now() WHERE job_id = $1`,
      [args.jobId, JSON.stringify(ticketResult)],
    );
    return {
      httpStatus: 200,
      jobResult: ticketResult,
      responseBody: {
        status: "ok",
        request_id: args.requestId,
        operation,
        job: { job_id: args.jobId, state: "running", runtime: "amplify_js", ...ticketResult },
      },
    };
  }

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
      const qRes = await quarantineShim({
        tenantId: args.tenantId,
        shimVersionId: args.shimVersionId,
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


export async function executeDynamicPythonShim(args: {
  tenantId: string;
  clientId: string;
  namespace: string;
  requestId: string;
  idempotencyKey: string;
  operation: string;
  jobId: string;
  shimVersionId: string;
  taskName: string;
  aiPolicy: string;
  manifest: ShimManifestShape;
  readinessStatus?: string | null;
  entrypoint: string;
  sourceCode: string;
  rawInputs: Array<{ name: string; mode?: string; value?: unknown }>;
  inputRecord: Record<string, unknown>;
  aiMode?: "api" | "custom_ai";
  aiAnswers?: string[];
  aiRunId?: string;
  routing?: IocRoutingConfig;
}): Promise<ShimExecutionResult> {
  const startedAt = Date.now();
  const operation = args.operation || "submit_job";
  const params: Record<string, unknown> = {};
  for (const item of args.rawInputs) {
    if (item && typeof item.name === "string") {
      params[item.name] = item.value;
    }
  }

  await pool.query(
    `INSERT INTO public.jobs
       (job_id, tenant_id, request_id, idempotency_key, client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'python_venv', $9, 'bridge_verified', 'running', $10::jsonb)
     ON CONFLICT (job_id) DO UPDATE SET state = 'running', updated_at = now()`,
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
      JSON.stringify(args.inputRecord),
    ],
  );

  let pyResult: Awaited<ReturnType<typeof runPythonShimInVenv>>;
  try {
    pyResult = await runPythonShimInVenv({
      shimVersionId: args.shimVersionId,
      sourceCode: args.sourceCode,
      entrypoint: args.entrypoint,
      manifest: args.manifest as Record<string, unknown>,
      task: args.taskName,
      params,
      aiMode: args.aiMode ?? "api",
      aiAnswers: args.aiAnswers,
      aiRunId: args.aiRunId ?? args.jobId,
      routing: args.routing,
    });
  } catch (err) {
    if (isShimAiTicketYield(err)) {
      const ticketResult = {
        summary: "Waiting for the connected chat model to complete this AI step.",
        ai_mode: "custom_ai",
        status: "NEEDS_AI",
        ticket: err.ticket,
        duration_ms: Math.max(0, Date.now() - startedAt),
      };
      await pool.query(
        `UPDATE public.jobs SET state = 'running', result_json = $2::jsonb, updated_at = now() WHERE job_id = $1`,
        [args.jobId, JSON.stringify(ticketResult)],
      );
      return {
        httpStatus: 200,
        jobResult: ticketResult,
        responseBody: {
          status: "ok",
          request_id: args.requestId,
          operation,
          job: { job_id: args.jobId, state: "running", runtime: "python_venv", ...ticketResult },
        },
      };
    }
    const errMsg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    const failResult = {
      summary: errMsg.slice(0, 240),
      error_message: errMsg,
      error_code: "PYTHON_SHIM_ERROR",
      duration_ms: Math.max(0, Date.now() - startedAt),
    };
    await pool.query(
      `UPDATE public.jobs SET state = 'failed', result_json = $2::jsonb, updated_at = now() WHERE job_id = $1`,
      [args.jobId, JSON.stringify(failResult)],
    );
    return {
      httpStatus: 500,
      jobResult: failResult,
      responseBody: {
        status: "error",
        request_id: args.requestId,
        operation,
        error: errMsg,
        error_code: "PYTHON_SHIM_ERROR",
        job: { job_id: args.jobId, state: "failed", runtime: "python_venv", ...failResult },
      },
    };
  }

  const emittedOutputs: PersistedArtifact[] = [];
  for (const out of pyResult.outputs) {
    const bytes = out.data_base64
      ? Buffer.from(out.data_base64, "base64")
      : Buffer.from(
          typeof out.inline_value === "string"
            ? out.inline_value
            : JSON.stringify(out.inline_value ?? {}, null, 2),
          "utf-8",
        );
    emittedOutputs.push(
      await persistShimArtifact({
        tenantId: args.tenantId,
        namespace: args.namespace,
        jobId: args.jobId,
        shimVersionId: args.shimVersionId,
        taskName: args.taskName,
        name: out.name || "result.json",
        contentType: out.mime_type || "application/json",
        bytes,
        attestation: "bridge_verified",
      }),
    );
  }

  const finalState = pyResult.status === "succeeded" ? "succeeded" : "failed";
  const primaryPy = emittedOutputs[0] ?? null;
  const jobResult: Record<string, unknown> = {
    summary: pyResult.summary,
    outputs: emittedOutputs,
    artifacts: emittedOutputs,
    metrics: pyResult.metrics ?? {},
    logs: pyResult.logs,
    duration_ms: pyResult.duration_ms,
    ...(primaryPy
      ? {
          artifact_id: primaryPy.artifact_id,
          download_url: primaryPy.download_url,
          inline_url: primaryPy.inline_url,
          sha256: primaryPy.sha256,
        }
      : {}),
  };
  await pool.query(
    `UPDATE public.jobs SET state = $2, result_json = $3::jsonb, updated_at = now() WHERE job_id = $1`,
    [args.jobId, finalState, JSON.stringify(jobResult)],
  );
  return {
    httpStatus: finalState === "succeeded" ? 200 : 500,
    jobResult,
    responseBody: {
      status: finalState === "succeeded" ? "ok" : "error",
      request_id: args.requestId,
      operation,
      job: {
        job_id: args.jobId,
        state: finalState,
        runtime: "python_venv",
        attestation: "bridge_verified",
        ...jobResult,
      },
    },
  };
}
