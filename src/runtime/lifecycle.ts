// lib/shim-lifecycle.ts
// Authoritative shim customization detection, revision history, and lifecycle
// operations (upsert/create, update, unpublish, republish/rollback, and revoke).
import { ulid } from "ulid";
import { pool, withTransaction } from "@/aws/db";
import { backupShimToS3, readShimFromS3, safeShimKey } from "@/aws/s3";
import {
  buildSecretsAudit,
  computeShimContentSha256,
  computeShimDiff,
  type SecretsAudit,
  type ShimDiff,
  type ShimManifestLike,
} from "@/runtime/hash";
import {
  isJsShimEntrypoint,
  validateShimNetworkPolicy,
  validateShimSecretsPolicy,
} from "@/runtime/js-runner";
import {
  evaluateShimReadiness,
  type ShimReadinessReport,
} from "@/runtime/readiness";
import { UploadShimManifestSchema } from "@/core/zod-schemas";
import { isPythonShimEntrypoint } from "@/runtime/python-runner";
import { classifyShimCategory, friendlyShimCategoryLabel, type ShimCategoryId } from "@/core/ui-labels";

function computeProvisionStatus(runtime: string, entrypoint: string | null): string {
  if (runtime === "aws_bridge" || runtime === "client_shim") return "ready";
  if (runtime === "python_venv" || isPythonShimEntrypoint(entrypoint)) return "ready";
  return isJsShimEntrypoint(entrypoint) ? "ready" : "unsupported_runtime";
}

export interface ShimDeployStage {
  stage: "validate" | "policy" | "readiness" | "persist";
  ok: boolean;
  detail: string;
}

export async function dryRunShimDeployment(args: {
  tenantId: string;
  manifest: Record<string, unknown>;
  entrypoint?: string | null;
  sourceCode?: string | null;
}): Promise<{
  ok: boolean;
  stages: ShimDeployStage[];
  readiness: ShimReadinessReport | null;
  error?: string;
}> {
  const stages: ShimDeployStage[] = [];
  const validated = UploadShimManifestSchema.safeParse(args.manifest);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const msg = `Invalid manifest (${issue?.path.join(".") || "manifest"}): ${issue?.message ?? "validation failed"}`;
    stages.push({ stage: "validate", ok: false, detail: msg });
    return { ok: false, stages, readiness: null, error: msg };
  }
  const m = validated.data as Record<string, unknown> & ShimManifestLike;
  stages.push({
    stage: "validate",
    ok: true,
    detail: `Validated ${m.name}@${m.version} (${m.tasks?.length ?? 0} task(s)).`,
  });

  const secPolicy = validateShimSecretsPolicy(m.secrets);
  const netPolicy = validateShimNetworkPolicy(m.network);
  if (!secPolicy.valid || !netPolicy.valid) {
    const parts: string[] = [];
    if (secPolicy.deniedSecrets.length) parts.push(`denied secrets: ${secPolicy.deniedSecrets.join(", ")}`);
    if (secPolicy.invalidNames.length) parts.push(`invalid secret names: ${secPolicy.invalidNames.join(", ")}`);
    if (netPolicy.blockedHosts.length) parts.push(`blocked hosts: ${netPolicy.blockedHosts.join(", ")}`);
    if (netPolicy.invalidEntries.length) parts.push(`invalid network hosts: ${netPolicy.invalidEntries.join(", ")}`);
    const msg = `Policy check failed (${parts.join("; ")}).`;
    stages.push({ stage: "policy", ok: false, detail: msg });
    return { ok: false, stages, readiness: null, error: msg };
  }
  stages.push({
    stage: "policy",
    ok: true,
    detail: `Secrets (${m.secrets?.length ?? 0}) & network (${m.network?.length ?? 0}) policies passed.`,
  });

  const shimVersionId = `${String(m.name).trim()}@${String(m.version).trim()}`;
  const runtime = String(m.runtime ?? "amplify_js");
  const effectiveEntrypoint =
    runtime === "aws_bridge" || runtime === "client_shim"
      ? args.entrypoint ?? null
      : args.entrypoint?.trim() || (runtime === "python_venv" ? "main.py" : "index.mjs");

  const readiness = await evaluateShimReadiness({
    shimVersionId,
    shimName: String(m.name).trim(),
    manifest: m,
    entrypoint: effectiveEntrypoint,
    sourceCode: args.sourceCode ?? null,
    tenantId: args.tenantId,
  });

  const ok = readiness.state === "ready" || readiness.state === "needs_secrets";
  stages.push({
    stage: "readiness",
    ok,
    detail: `${readiness.state}: ${readiness.summary}`,
  });

  return {
    ok,
    stages,
    readiness,
    ...(ok ? {} : { error: readiness.summary }),
  };
}

export class ShimLifecycleError extends Error {
  httpStatus: number;
  constructor(message: string, httpStatus = 400) {
    super(message);
    this.name = "ShimLifecycleError";
    this.httpStatus = httpStatus;
  }
}

export type ShimRevisionAction =
  | "create"
  | "update"
  | "unpublish"
  | "republish"
  | "revoke"
  | "rollback";

interface ExistingShimRow {
  shim_version_id: string;
  shim_name: string;
  version: string;
  status: string;
  ai_policy: string;
  zip_sha256: string;
  manifest_json: Record<string, unknown>;
  s3_bundle_key: string | null;
  origin: "builtin" | "custom";
  is_customized: boolean;
  baseline_sha256: string | null;
  revision: number;
  entrypoint: string | null;
  source_code: string | null;
  uploaded_by: string | null;
}

async function loadExistingShim(tenantId: string, shimVersionId: string): Promise<ExistingShimRow | null> {
  const { rows } = await pool.query<ExistingShimRow>(
    `SELECT sv.shim_version_id, sv.shim_name, sv.version, sv.status, sv.ai_policy,
            sv.zip_sha256, sv.manifest_json, sv.s3_bundle_key,
            sv.origin, sv.is_customized, sv.baseline_sha256, sv.revision,
            sb.entrypoint, sb.source_code, sb.uploaded_by
     FROM public.shim_versions sv
     LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
     WHERE sv.shim_version_id = $1 AND sv.tenant_id = $2
     LIMIT 1`,
    [shimVersionId, tenantId],
  );
  return rows[0] ?? null;
}


async function loadLatestShimByName(tenantId: string, shimName: string): Promise<ExistingShimRow | null> {
  const { rows } = await pool.query<ExistingShimRow>(
    `SELECT sv.shim_version_id, sv.shim_name, sv.version, sv.status, sv.ai_policy,
            sv.zip_sha256, sv.manifest_json, sv.s3_bundle_key,
            sv.origin, sv.is_customized, sv.baseline_sha256, sv.revision,
            sb.entrypoint, sb.source_code, sb.uploaded_by
     FROM public.shim_versions sv
     LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
     WHERE sv.shim_name = $1 AND sv.tenant_id = $2
     ORDER BY CASE WHEN sv.status = 'published' THEN 0 ELSE 1 END,
              sv.revision DESC,
              sv.modified_at DESC NULLS LAST
     LIMIT 1`,
    [shimName, tenantId],
  );
  return rows[0] ?? null;
}

async function getMaxRevisionForShim(tenantId: string, shimName: string): Promise<number> {
  const { rows } = await pool.query<{ max_rev: number | string | null }>(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(revision) FROM public.shim_versions WHERE tenant_id = $1 AND shim_name = $2), 0),
       COALESCE((SELECT MAX(sr.revision) FROM public.shim_revisions sr
                 JOIN public.shim_versions sv ON sv.shim_version_id = sr.shim_version_id
                 WHERE sr.tenant_id = $1 AND sv.shim_name = $2), 0)
     ) AS max_rev`,
    [tenantId, shimName],
  );
  return Number(rows[0]?.max_rev ?? 0) || 0;
}

async function backupRevisionToS3(
  shimVersionId: string,
  revision: number,
  payload: Record<string, unknown>,
): Promise<string | null> {
  const key = `revisions/${safeShimKey(shimVersionId)}_r${revision}`;
  return backupShimToS3(key, payload).catch(() => null);
}

export async function upsertShimVersion(args: {
  tenantId: string;
  manifest: Record<string, unknown> & ShimManifestLike;
  entrypoint?: string | null;
  sourceCode?: string | null;
  uploadedBy: string;
  action?: ShimRevisionAction;
  reason?: string;
  requireReady?: boolean;
}): Promise<{
  shim_version_id: string;
  version: string;
  category: ShimCategoryId;
  category_label: string;
  shim_status: string;
  origin: "builtin" | "custom";
  is_customized: boolean;
  revision: number;
  change_detected: boolean;
  action: ShimRevisionAction;
  sha256: string;
  baseline_sha256: string;
  diff: ShimDiff;
  provisioning_status: string;
  s3_backup_key: string | null;
  secrets_audit: SecretsAudit;
  readiness: ShimReadinessReport;
  deploy_stages: ShimDeployStage[];
}> {
  const name = String(args.manifest.name ?? "").trim();
  const version = String(args.manifest.version ?? "").trim();
  const shimVersionId = `${name}@${version}`;
  const existing = await loadExistingShim(args.tenantId, shimVersionId);
  const priorLatest = existing ? null : await loadLatestShimByName(args.tenantId, name);
  const prevRecord = existing ?? priorLatest;

  const defaultEntrypoint = String(args.manifest.runtime ?? "amplify_js") === "python_venv" ? "main.py" : "index.mjs";
  const nextEntrypoint = args.entrypoint !== undefined ? args.entrypoint : (prevRecord?.entrypoint ?? defaultEntrypoint);
  const nextSourceCode = args.sourceCode !== undefined ? args.sourceCode : (prevRecord?.source_code ?? null);
  const contentSha = computeShimContentSha256({
    manifest: args.manifest,
    entrypoint: nextEntrypoint,
    sourceCode: nextSourceCode,
  });

  const existingContentSha = existing
    ? computeShimContentSha256({
        manifest: existing.manifest_json,
        entrypoint: existing.entrypoint,
        sourceCode: existing.source_code,
      })
    : null;

  const secretsAudit = buildSecretsAudit(args.manifest);
  const categoryHints = {
    category: typeof (args.manifest as Record<string, unknown>).category === "string" ? String((args.manifest as Record<string, unknown>).category) : null,
    description: typeof args.manifest.description === "string" ? args.manifest.description : null,
    ai_policy: typeof args.manifest.ai_policy === "string" ? args.manifest.ai_policy : null,
    runtime: typeof args.manifest.runtime === "string" ? args.manifest.runtime : null,
    tasks: Array.isArray(args.manifest.tasks) ? args.manifest.tasks : [],
    packages: Array.isArray((args.manifest as Record<string, unknown>).packages) ? ((args.manifest as Record<string, unknown>).packages as string[]) : [],
  };
  const resolvedCategory = classifyShimCategory(name, categoryHints);
  const resolvedCategoryLabel = friendlyShimCategoryLabel(name, categoryHints);
  const runtime = String(args.manifest.runtime ?? "amplify_js");
  const deployStages: ShimDeployStage[] = [
    { stage: "validate", ok: true, detail: `Validated ${shimVersionId}.` },
  ];

  // Enforce secret & network security policy before persisting dynamic shims
  const secPolicy = validateShimSecretsPolicy(args.manifest.secrets);
  const netPolicy = validateShimNetworkPolicy(args.manifest.network);
  if (runtime !== "aws_bridge" && runtime !== "client_shim" && (!secPolicy.valid || !netPolicy.valid)) {
    const parts: string[] = [];
    if (secPolicy.deniedSecrets.length) parts.push(`denied secrets: ${secPolicy.deniedSecrets.join(", ")}`);
    if (secPolicy.invalidNames.length) parts.push(`invalid secret names: ${secPolicy.invalidNames.join(", ")}`);
    if (netPolicy.blockedHosts.length) parts.push(`blocked hosts: ${netPolicy.blockedHosts.join(", ")}`);
    if (netPolicy.invalidEntries.length) parts.push(`invalid network hosts: ${netPolicy.invalidEntries.join(", ")}`);
    throw new ShimLifecycleError(`Policy check failed (${parts.join("; ")}).`, 400);
  }
  deployStages.push({
    stage: "policy",
    ok: true,
    detail: `Secrets (${args.manifest.secrets?.length ?? 0}) & network (${args.manifest.network?.length ?? 0}) policies passed.`,
  });

  // First-run readiness check before committing to Postgres
  const readiness = await evaluateShimReadiness({
    shimVersionId,
    shimName: name,
    manifest: args.manifest,
    entrypoint: nextEntrypoint,
    sourceCode: nextSourceCode,
    tenantId: args.tenantId,
  });
  const requireReady = args.requireReady ?? (runtime !== "aws_bridge" && runtime !== "client_shim");
  if (
    requireReady &&
    (readiness.state === "failed" || readiness.state === "unsupported_runtime")
  ) {
    throw new ShimLifecycleError(
      `Readiness check failed (${readiness.state}): ${readiness.summary}`,
      400,
    );
  }
  deployStages.push({
    stage: "readiness",
    ok: readiness.state === "ready" || readiness.state === "needs_secrets",
    detail: `${readiness.state}: ${readiness.summary}`,
  });

  const initialProvisionStatus =
    readiness.state === "unsupported_runtime"
      ? "unsupported_runtime"
      : readiness.state === "ready"
        ? "ready"
        : computeProvisionStatus(runtime, nextEntrypoint);

  if (existing && existingContentSha === contentSha && existing.status === "published") {
    return {
      shim_version_id: shimVersionId,
      version,
      category: resolvedCategory,
      category_label: resolvedCategoryLabel,
      shim_status: existing.status,
      origin: existing.origin,
      is_customized: existing.is_customized,
      revision: existing.revision,
      change_detected: false,
      action: args.action ?? "update",
      sha256: existing.zip_sha256,
      baseline_sha256: existing.baseline_sha256 ?? existing.zip_sha256,
      diff: computeShimDiff(
        { manifest: existing.manifest_json, entrypoint: existing.entrypoint, sourceCode: existing.source_code },
        { manifest: args.manifest, entrypoint: nextEntrypoint, sourceCode: nextSourceCode },
      ),
      provisioning_status: initialProvisionStatus,
      s3_backup_key: existing.s3_bundle_key,
      secrets_audit: secretsAudit,
      readiness,
      deploy_stages: deployStages,
    };
  }

  const origin: "builtin" | "custom" =
    prevRecord?.origin ?? (args.uploadedBy === "system" ? "builtin" : "custom");
  const baselineSha = prevRecord?.baseline_sha256 ?? contentSha;
  const isCustomized = origin === "custom" || contentSha !== baselineSha;
  const priorMaxRev = await getMaxRevisionForShim(args.tenantId, name);
  const revision = prevRecord
    ? Math.max(priorMaxRev, prevRecord.revision) + 1
    : priorMaxRev > 0
      ? priorMaxRev + 1
      : 1;
  const effectiveAction: ShimRevisionAction =
    args.action ?? (prevRecord ? "update" : "create");

  const diff = computeShimDiff(
    prevRecord
      ? { manifest: prevRecord.manifest_json, entrypoint: prevRecord.entrypoint, sourceCode: prevRecord.source_code }
      : null,
    { manifest: args.manifest, entrypoint: nextEntrypoint, sourceCode: nextSourceCode },
  );

  const bundlePayload = {
    shim_version_id: shimVersionId,
    tenant_id: args.tenantId,
    revision,
    action: effectiveAction,
    origin,
    is_customized: isCustomized,
    manifest: args.manifest,
    entrypoint: nextEntrypoint,
    source_code: nextSourceCode,
    uploaded_by: args.uploadedBy,
    reason: args.reason ?? null,
    sha256: contentSha,
    readiness,
    diff,
  };

  const s3BackupKey = await backupShimToS3(shimVersionId, bundlePayload).catch(() => null);
  const revS3Key = await backupRevisionToS3(shimVersionId, revision, bundlePayload);

  const shouldResetProvision =
    !existing || diff.code_changed || diff.dependencies_changed || diff.entrypoint_changed;

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.shim_versions
         (shim_version_id, tenant_id, shim_name, version, zip_sha256, ai_policy, status,
          manifest_json, permission_diff_json, s3_bundle_key, published_at,
          origin, is_customized, baseline_sha256, revision, last_modified_by, last_diff_json, modified_at, unpublished_at,
          readiness_status, readiness_report_json, readiness_checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'published', $7::jsonb, $8::jsonb, $9, now(),
               $10, $11, $12, $13, $14, $15::jsonb, now(), NULL,
               $16, $17::jsonb, now())
       ON CONFLICT (shim_version_id) DO UPDATE
         SET version = EXCLUDED.version,
             zip_sha256 = EXCLUDED.zip_sha256,
             ai_policy = EXCLUDED.ai_policy,
             status = 'published',
             manifest_json = EXCLUDED.manifest_json,
             permission_diff_json = EXCLUDED.permission_diff_json,
             s3_bundle_key = COALESCE(EXCLUDED.s3_bundle_key, public.shim_versions.s3_bundle_key),
             published_at = now(),
             is_customized = EXCLUDED.is_customized,
             baseline_sha256 = COALESCE(public.shim_versions.baseline_sha256, EXCLUDED.baseline_sha256),
             revision = EXCLUDED.revision,
             last_modified_by = EXCLUDED.last_modified_by,
             last_diff_json = EXCLUDED.last_diff_json,
             modified_at = now(),
             unpublished_at = NULL,
             readiness_status = EXCLUDED.readiness_status,
             readiness_report_json = EXCLUDED.readiness_report_json,
             readiness_checked_at = EXCLUDED.readiness_checked_at`,
      [
        shimVersionId,
        args.tenantId,
        name,
        version,
        contentSha,
        String(args.manifest.ai_policy ?? "none"),
        JSON.stringify(args.manifest),
        JSON.stringify({
          network_added: diff.network_added,
          secrets_added: diff.secrets_added,
          aws_bridge_changed: runtime === "aws_bridge",
        }),
        s3BackupKey,
        origin,
        isCustomized,
        baselineSha,
        revision,
        args.uploadedBy,
        JSON.stringify(diff),
        readiness.state,
        JSON.stringify(readiness),
      ],
    );

    // Supersede any other currently published version of this shim so only the updated version is active
    await client.query(
      `UPDATE public.shim_versions
       SET status = 'unpublished',
           unpublished_at = now(),
           modified_at = now()
       WHERE tenant_id = $1 AND shim_name = $2 AND shim_version_id <> $3 AND status = 'published'`,
      [args.tenantId, name, shimVersionId],
    );

    if (nextSourceCode !== null) {
      await client.query(
        `INSERT INTO public.shim_bundles
           (shim_version_id, tenant_id, entrypoint, source_code, uploaded_by, s3_backup_key, provisioning_status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (shim_version_id) DO UPDATE
           SET entrypoint = EXCLUDED.entrypoint,
               source_code = EXCLUDED.source_code,
               uploaded_by = EXCLUDED.uploaded_by,
               s3_backup_key = COALESCE(EXCLUDED.s3_backup_key, public.shim_bundles.s3_backup_key),
               provisioning_status = CASE WHEN $8 THEN EXCLUDED.provisioning_status ELSE public.shim_bundles.provisioning_status END,
               updated_at = now()`,
        [
          shimVersionId,
          args.tenantId,
          nextEntrypoint || "index.mjs",
          nextSourceCode,
          args.uploadedBy,
          s3BackupKey,
          initialProvisionStatus,
          shouldResetProvision,
        ],
      );
    }

    await client.query(
      `INSERT INTO public.shim_revisions
         (revision_id, tenant_id, shim_version_id, revision, action, sha256,
          manifest_json, entrypoint, source_code, diff_json, changed_by, reason, s3_backup_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb, $11, $12, $13)`,
      [
        `rev_${ulid()}`,
        args.tenantId,
        shimVersionId,
        revision,
        effectiveAction,
        contentSha,
        JSON.stringify(args.manifest),
        nextSourceCode !== null ? (nextEntrypoint || "index.mjs") : null,
        nextSourceCode,
        JSON.stringify(diff),
        args.uploadedBy,
        args.reason ?? null,
        revS3Key,
      ],
    );
  });

  deployStages.push({
    stage: "persist",
    ok: true,
    detail: `Saved revision ${revision} to Postgres${s3BackupKey ? " + S3" : ""}.`,
  });

  return {
    shim_version_id: shimVersionId,
    version,
    category: resolvedCategory,
    category_label: resolvedCategoryLabel,
    shim_status: "published",
    origin,
    is_customized: isCustomized,
    revision,
    change_detected: true,
    action: effectiveAction,
    sha256: contentSha,
    baseline_sha256: baselineSha,
    diff,
    provisioning_status: initialProvisionStatus,
    s3_backup_key: s3BackupKey,
    secrets_audit: secretsAudit,
    readiness,
    deploy_stages: deployStages,
  };
}

export async function updateShimVersion(args: {
  tenantId: string;
  shimVersionId: string;
  manifest?: Record<string, unknown>;
  patch?: Record<string, unknown>;
  entrypoint?: string;
  sourceCode?: string;
  updatedBy: string;
  reason?: string;
  action?: ShimRevisionAction;
}) {
  const existing = await loadExistingShim(args.tenantId, args.shimVersionId);
  if (!existing) {
    throw new ShimLifecycleError(`Shim not found: ${args.shimVersionId}`, 404);
  }

  const mergedManifest: Record<string, unknown> = args.manifest
    ? { ...args.manifest }
    : { ...existing.manifest_json, ...(args.patch ?? {}) };

  // Always preserve shim name; honor an explicitly bumped manifest/patch version or keep existing.version
  mergedManifest.name = existing.shim_name;
  const requestedVersion =
    typeof mergedManifest.version === "string" && mergedManifest.version.trim()
      ? mergedManifest.version.trim()
      : existing.version;
  mergedManifest.version = requestedVersion;

  const validated = UploadShimManifestSchema.safeParse(mergedManifest);
  if (!validated.success) {
    throw new ShimLifecycleError(
      `Invalid updated manifest (${validated.error.issues[0]?.path.join(".")}): ${validated.error.issues[0]?.message}`,
      400,
    );
  }

  return upsertShimVersion({
    tenantId: args.tenantId,
    manifest: validated.data as Record<string, unknown> & ShimManifestLike,
    entrypoint: args.entrypoint !== undefined ? args.entrypoint : existing.entrypoint,
    sourceCode: args.sourceCode !== undefined ? args.sourceCode : existing.source_code,
    uploadedBy: args.updatedBy,
    action: args.action ?? "update",
    reason: args.reason,
  });
}

export async function unpublishShimVersion(args: {
  tenantId: string;
  shimVersionId: string;
  actor: string;
  reason?: string;
}) {
  const existing = await loadExistingShim(args.tenantId, args.shimVersionId);
  if (!existing) {
    throw new ShimLifecycleError(`Shim not found: ${args.shimVersionId}`, 404);
  }

  const revision = existing.revision + 1;
  const diff: ShimDiff = {
    manifest_changed: false,
    code_changed: false,
    entrypoint_changed: false,
    tasks_added: [],
    tasks_removed: [],
    tasks_modified: [],
    secrets_added: [],
    secrets_removed: [],
    network_added: [],
    network_removed: [],
    dependencies_changed: false,
    summary: `Unpublished from '${existing.status}'${args.reason ? `: ${args.reason}` : ""}`,
  };

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE public.shim_versions
       SET status = 'unpublished',
           unpublished_at = now(),
           last_modified_by = $2,
           last_diff_json = $3::jsonb,
           revision = $4,
           modified_at = now()
       WHERE shim_version_id = $1 AND tenant_id = $5`,
      [args.shimVersionId, args.actor, JSON.stringify(diff), revision, args.tenantId],
    );
    await client.query(
      `INSERT INTO public.shim_revisions
         (revision_id, tenant_id, shim_version_id, revision, action, sha256,
          manifest_json, entrypoint, source_code, diff_json, changed_by, reason)
       VALUES ($1, $2, $3, $4, 'unpublish', $5, $6::jsonb, $7, $8, $9::jsonb, $10, $11)`,
      [
        `rev_${ulid()}`,
        args.tenantId,
        args.shimVersionId,
        revision,
        existing.zip_sha256,
        JSON.stringify(existing.manifest_json),
        existing.entrypoint,
        existing.source_code,
        JSON.stringify(diff),
        args.actor,
        args.reason ?? null,
      ],
    );
  });

  return {
    shim_version_id: args.shimVersionId,
    previous_status: existing.status,
    shim_status: "unpublished",
    revision,
    bundle_preserved: Boolean(existing.source_code),
    ...(args.reason ? { reason: args.reason } : {}),
    unpublished_at: new Date().toISOString(),
  };
}

export async function republishShimVersion(args: {
  tenantId: string;
  shimVersionId: string;
  actor: string;
  targetRevision?: number;
  reason?: string;
}) {
  const existing = await loadExistingShim(args.tenantId, args.shimVersionId);
  if (!existing) {
    throw new ShimLifecycleError(`Shim not found: ${args.shimVersionId}`, 404);
  }

  let targetManifest: Record<string, unknown> = existing.manifest_json;
  let targetEntrypoint: string | null = existing.entrypoint;
  let targetSourceCode: string | null = existing.source_code;
  let action: ShimRevisionAction = "republish";

  if (args.targetRevision !== undefined) {
    const revRes = await pool.query<{
      revision: number;
      manifest_json: Record<string, unknown>;
      entrypoint: string | null;
      source_code: string | null;
    }>(
      `SELECT revision, manifest_json, entrypoint, source_code
       FROM public.shim_revisions
       WHERE shim_version_id = $1 AND tenant_id = $2 AND revision = $3
       LIMIT 1`,
      [args.shimVersionId, args.tenantId, args.targetRevision],
    );
    const snap = revRes.rows[0];
    if (!snap) {
      throw new ShimLifecycleError(
        `Revision ${args.targetRevision} not found for shim ${args.shimVersionId}`,
        404,
      );
    }
    targetManifest = snap.manifest_json;
    targetEntrypoint = snap.entrypoint;
    targetSourceCode = snap.source_code;
    action = "rollback";
  } else if (targetSourceCode === null && existing.s3_bundle_key) {
    const fromS3 = await readShimFromS3(existing.s3_bundle_key).catch(() => null);
    if (fromS3 && typeof fromS3.source_code === "string") {
      targetSourceCode = fromS3.source_code;
      targetEntrypoint = typeof fromS3.entrypoint === "string" ? fromS3.entrypoint : "index.mjs";
    }
  }

  const contentSha = computeShimContentSha256({
    manifest: targetManifest,
    entrypoint: targetEntrypoint,
    sourceCode: targetSourceCode,
  });
  const baselineSha = existing.baseline_sha256 ?? contentSha;
  const isCustomized = existing.origin === "custom" || contentSha !== baselineSha;
  const revision = existing.revision + 1;
  const runtime = String((targetManifest as ShimManifestLike).runtime ?? "amplify_js");

  const diff = computeShimDiff(
    { manifest: existing.manifest_json, entrypoint: existing.entrypoint, sourceCode: existing.source_code },
    { manifest: targetManifest, entrypoint: targetEntrypoint, sourceCode: targetSourceCode },
  );
  if (action === "rollback") {
    diff.summary = `Rolled back to rev ${args.targetRevision} (${diff.summary})`;
  } else if (!diff.manifest_changed && !diff.code_changed) {
    diff.summary = `Republished from '${existing.status}'${args.reason ? `: ${args.reason}` : ""}`;
  }

  const bundlePayload = {
    shim_version_id: args.shimVersionId,
    tenant_id: args.tenantId,
    revision,
    action,
    origin: existing.origin,
    is_customized: isCustomized,
    manifest: targetManifest,
    entrypoint: targetEntrypoint,
    source_code: targetSourceCode,
    uploaded_by: args.actor,
    reason: args.reason ?? null,
    sha256: contentSha,
    diff,
  };
  const s3BackupKey = await backupShimToS3(args.shimVersionId, bundlePayload).catch(() => null);
  const revS3Key = await backupRevisionToS3(args.shimVersionId, revision, bundlePayload);

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE public.shim_versions
       SET status = 'published',
           zip_sha256 = $2,
           manifest_json = $3::jsonb,
           ai_policy = $4,
           is_customized = $5,
           revision = $6,
           last_modified_by = $7,
           last_diff_json = $8::jsonb,
           s3_bundle_key = COALESCE($9, s3_bundle_key),
           published_at = now(),
           unpublished_at = NULL,
           modified_at = now()
       WHERE shim_version_id = $1 AND tenant_id = $10`,
      [
        args.shimVersionId,
        contentSha,
        JSON.stringify(targetManifest),
        String((targetManifest as ShimManifestLike).ai_policy ?? existing.ai_policy),
        isCustomized,
        revision,
        args.actor,
        JSON.stringify(diff),
        s3BackupKey,
        args.tenantId,
      ],
    );

    if (targetSourceCode !== null) {
      await client.query(
        `INSERT INTO public.shim_bundles
           (shim_version_id, tenant_id, entrypoint, source_code, uploaded_by, s3_backup_key, provisioning_status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (shim_version_id) DO UPDATE
           SET entrypoint = EXCLUDED.entrypoint,
               source_code = EXCLUDED.source_code,
               uploaded_by = EXCLUDED.uploaded_by,
               s3_backup_key = COALESCE(EXCLUDED.s3_backup_key, public.shim_bundles.s3_backup_key),
               provisioning_status = EXCLUDED.provisioning_status,
               updated_at = now()`,
        [
          args.shimVersionId,
          args.tenantId,
          targetEntrypoint || "index.mjs",
          targetSourceCode,
          args.actor,
          s3BackupKey,
          computeProvisionStatus(runtime, targetEntrypoint),
        ],
      );
    }

    await client.query(
      `INSERT INTO public.shim_revisions
         (revision_id, tenant_id, shim_version_id, revision, action, sha256,
          manifest_json, entrypoint, source_code, diff_json, changed_by, reason, s3_backup_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb, $11, $12, $13)`,
      [
        `rev_${ulid()}`,
        args.tenantId,
        args.shimVersionId,
        revision,
        action,
        contentSha,
        JSON.stringify(targetManifest),
        targetSourceCode !== null ? (targetEntrypoint || "index.mjs") : null,
        targetSourceCode,
        JSON.stringify(diff),
        args.actor,
        args.reason ?? null,
        revS3Key,
      ],
    );
  });

  return {
    shim_version_id: args.shimVersionId,
    previous_status: existing.status,
    shim_status: "published",
    action,
    ...(args.targetRevision !== undefined ? { restored_from_revision: args.targetRevision } : {}),
    revision,
    is_customized: isCustomized,
    sha256: contentSha,
    diff,
    provisioning_status: computeProvisionStatus(runtime, targetEntrypoint),
    secrets_audit: buildSecretsAudit(targetManifest as ShimManifestLike),
    republished_at: new Date().toISOString(),
  };
}

export async function uninstallShimVersion(args: {
  tenantId: string;
  shimVersionId: string;
  actor: string;
  purgeBundle?: boolean;
  reason?: string;
}) {
  const existing = await loadExistingShim(args.tenantId, args.shimVersionId);
  if (!existing) {
    throw new ShimLifecycleError(`Shim not found: ${args.shimVersionId}`, 404);
  }

  let purgedBundle = false;
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE public.shim_versions
       SET status = 'revoked',
           unpublished_at = now(),
           modified_at = now()
       WHERE shim_version_id = $1 AND tenant_id = $2`,
      [args.shimVersionId, args.tenantId],
    );
    if (args.purgeBundle) {
      const del = await client.query(
        `DELETE FROM public.shim_bundles
         WHERE shim_version_id = $1 AND tenant_id = $2`,
        [args.shimVersionId, args.tenantId],
      );
      purgedBundle = (del.rowCount ?? 0) > 0;
    }
  });

  const revision = await recordRevokeRevision({
    tenantId: args.tenantId,
    shimVersionId: args.shimVersionId,
    actor: args.actor,
    reason: args.reason,
  });

  return {
    shim_version_id: args.shimVersionId,
    previous_status: existing.status,
    shim_status: "revoked",
    revision,
    bundle_purged: purgedBundle,
    ...(args.reason ? { reason: args.reason } : {}),
  };
}

export async function recordRevokeRevision(args: {
  tenantId: string;
  shimVersionId: string;
  actor: string;
  reason?: string;
}): Promise<number> {
  const existing = await loadExistingShim(args.tenantId, args.shimVersionId);
  if (!existing) return 1;
  const revision = existing.revision + 1;
  const diff: ShimDiff = {
    manifest_changed: false,
    code_changed: false,
    entrypoint_changed: false,
    tasks_added: [],
    tasks_removed: [],
    tasks_modified: [],
    secrets_added: [],
    secrets_removed: [],
    network_added: [],
    network_removed: [],
    dependencies_changed: false,
    summary: `Revoked from '${existing.status}'${args.reason ? `: ${args.reason}` : ""}`,
  };
  await pool.query(
    `UPDATE public.shim_versions
     SET revision = $2, last_modified_by = $3, last_diff_json = $4::jsonb, modified_at = now()
     WHERE shim_version_id = $1 AND tenant_id = $5`,
    [args.shimVersionId, revision, args.actor, JSON.stringify(diff), args.tenantId],
  );
  await pool.query(
    `INSERT INTO public.shim_revisions
       (revision_id, tenant_id, shim_version_id, revision, action, sha256,
        manifest_json, entrypoint, source_code, diff_json, changed_by, reason)
     VALUES ($1, $2, $3, $4, 'revoke', $5, $6::jsonb, $7, $8, $9::jsonb, $10, $11)`,
    [
      `rev_${ulid()}`,
      args.tenantId,
      args.shimVersionId,
      revision,
      existing.zip_sha256,
      JSON.stringify(existing.manifest_json),
      existing.entrypoint,
      existing.source_code,
      JSON.stringify(diff),
      args.actor,
      args.reason ?? null,
    ],
  );
  return revision;
}
