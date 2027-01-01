// lib/shim-store.ts
// Server-only query helper returning installed shims, customization state,
// source/manifest data for in-app editing, provisioning status, and recent
// revision metadata for Server Components.
import { isBedrockConfigured, isPollyBridgeConfigured } from "@/aws/bridge";
import { pool } from "@/aws/db";
import { getResolvedSecretSync, hydrateAppSecretsCache } from "@/core/secrets-store";
import { classifyShimCategory, friendlyShimCategoryLabel, type ShimCategoryId } from "@/core/ui-labels";
import { getMissingCloudflareEnvVars } from "@/runtime/engines/cloudflare";
import { getMissingCodeBuildVars } from "@/runtime/engines/codebuild";
import { isOpenRouterConfigured } from "@/runtime/engines/openrouter";
import { getMissingYouTubeEnvVars } from "@/runtime/engines/youtube";

export function detectMissingShimEnvVars(shimName: string, declaredSecrets: string[] = []): string[] {
  const missing = new Set<string>();
  for (const key of declaredSecrets) {
    const trimmed = key.trim();
    if (trimmed && !getResolvedSecretSync(trimmed)) {
      missing.add(trimmed);
    }
  }
  const base = shimName.split("@")[0]?.trim().toLowerCase() ?? "";
  if (base === "cloudflare-ai" || base === "cloudflare-workers") {
    for (const key of getMissingCloudflareEnvVars()) {
      missing.add(key);
    }
  } else if (base === "openrouter" && !isOpenRouterConfigured()) {
    missing.add("OPENROUTER_API_KEY");
  } else if (base === "bedrock" && !isBedrockConfigured()) {
    missing.add("BEDROCK_REGION");
  } else if (base === "polly" && !isPollyBridgeConfigured()) {
    missing.add("POLLY_BRIDGE_ACCESS_KEY_ID");
    missing.add("POLLY_BRIDGE_SECRET_ACCESS_KEY");
  } else if (base === "codebuild-verify") {
    for (const key of getMissingCodeBuildVars()) {
      missing.add(key);
    }
  } else if (base === "youtube-upload") {
    for (const key of getMissingYouTubeEnvVars()) {
      missing.add(key);
    }
  }
  return Array.from(missing);
}

export interface ShimRevisionMeta {
  revision: number;
  action: string;
  sha256: string;
  changed_by: string;
  reason: string | null;
  diff_summary: string | null;
  created_at: string;
}

export interface InstalledShim {
  shim_version_id: string;
  shim_name: string;
  version: string;
  status: string;
  origin: "builtin" | "custom" | string;
  is_customized: boolean;
  revision: number;
  baseline_sha256: string;
  last_modified_by: string;
  last_diff: { summary?: string };
  modified_at: string | null;
  unpublished_at: string | null;
  runtime: string;
  ai_policy: string;
  cost_class: string;
  approval_rule: string;
  category: ShimCategoryId;
  category_label: string;
  description: string | null;
  secrets: string[];
  sha256: string;
  tasks: Array<{ name: string; description?: string }>;
  manifest_json: Record<string, unknown>;
  has_bundle: boolean;
  entrypoint: string | null;
  source_code: string | null;
  uploaded_by: string;
  s3_backup_key: string | null;
  provisioning_status: string;
  readiness_status: string;
  readiness_report: Record<string, unknown>;
  readiness_checked_at: string | null;
  published_at: string | null;
  recent_revisions: ShimRevisionMeta[];
}

interface ShimManifest {
  runtime?: string;
  ai_policy?: string;
  cost_class?: string;
  approval_rule?: string;
  category?: string;
  packages?: string[];
  description?: string;
  secrets?: string[];
  tasks?: Array<{ name: string; description?: string }>;
}

export async function loadInstalledShims(options?: {
  includeUnpublished?: boolean;
  includeRevoked?: boolean;
}): Promise<InstalledShim[]> {
  await hydrateAppSecretsCache();
  const allowedStatuses = ["published"];
  if (options?.includeUnpublished ?? true) allowedStatuses.push("unpublished");
  if (options?.includeRevoked) allowedStatuses.push("revoked");

  const { rows } = await pool.query<{
    shim_version_id: string;
    shim_name: string;
    version: string;
    status: string;
    ai_policy: string;
    zip_sha256: string;
    manifest_json: Record<string, unknown>;
    published_at: string | Date | null;
    origin: string | null;
    is_customized: boolean | null;
    baseline_sha256: string | null;
    revision: number | null;
    last_modified_by: string | null;
    last_diff_json: { summary?: string } | null;
    modified_at: string | Date | null;
    unpublished_at: string | Date | null;
    entrypoint: string | null;
    source_code: string | null;
    uploaded_by: string | null;
    bundle_s3_backup_key: string | null;
    provisioning_status: string | null;
    readiness_status: string | null;
    readiness_report_json: Record<string, unknown> | null;
    readiness_checked_at: string | Date | null;
  }>(
    `SELECT sv.shim_version_id, sv.shim_name, sv.version, sv.status, sv.ai_policy, sv.zip_sha256,
            sv.manifest_json, sv.published_at,
            sv.origin, sv.is_customized, sv.baseline_sha256, sv.revision,
            sv.last_modified_by, sv.last_diff_json, sv.modified_at, sv.unpublished_at,
            sv.readiness_status, sv.readiness_report_json, sv.readiness_checked_at,
            sb.entrypoint, sb.source_code, sb.uploaded_by, sb.s3_backup_key AS bundle_s3_backup_key,
            sb.provisioning_status
     FROM public.shim_versions sv
     LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
     WHERE sv.status = ANY($1::text[])
     ORDER BY sv.shim_name ASC, sv.version DESC`,
    [allowedStatuses],
  );

  const shimIds = rows.map((r) => r.shim_version_id);
  const revMap = new Map<string, ShimRevisionMeta[]>();

  if (shimIds.length > 0) {
    const { rows: revRows } = await pool.query<{
      shim_version_id: string;
      revision: number;
      action: string;
      sha256: string;
      changed_by: string;
      reason: string | null;
      diff_json: Record<string, unknown> | null;
      created_at: string | Date;
    }>(
      `SELECT shim_version_id, revision, action, sha256, changed_by, reason, diff_json, created_at
       FROM (
         SELECT shim_version_id, revision, action, sha256, changed_by, reason, diff_json, created_at,
                ROW_NUMBER() OVER (PARTITION BY shim_version_id ORDER BY revision DESC) AS rn
         FROM public.shim_revisions
         WHERE shim_version_id = ANY($1::text[])
       ) sub
       WHERE rn <= 10
       ORDER BY shim_version_id ASC, revision DESC`,
      [shimIds],
    );
    for (const rr of revRows) {
      const list = revMap.get(rr.shim_version_id) ?? [];
      list.push({
        revision: rr.revision,
        action: rr.action,
        sha256: rr.sha256,
        changed_by: rr.changed_by,
        reason: rr.reason,
        diff_summary: typeof rr.diff_json?.summary === "string" ? rr.diff_json.summary : null,
        created_at: new Date(rr.created_at).toISOString(),
      });
      revMap.set(rr.shim_version_id, list);
    }
  }

  return rows.map((r) => {
    const m = (r.manifest_json ?? {}) as ShimManifest;
    const categoryHints = {
      category: m.category ?? null,
      description: m.description ?? null,
      ai_policy: m.ai_policy ?? r.ai_policy,
      runtime: m.runtime ?? "amplify_js",
      tasks: m.tasks ?? [],
      packages: Array.isArray(m.packages) ? m.packages : [],
    };
    const resolvedCategory = classifyShimCategory(r.shim_name, categoryHints);
    const resolvedCategoryLabel = friendlyShimCategoryLabel(r.shim_name, categoryHints);
    const secrets = Array.isArray(m.secrets) ? m.secrets : [];
    const missingEnv = detectMissingShimEnvVars(r.shim_name, secrets);
    const rawStatus = r.readiness_status ?? "unverified";
    const effectiveReadinessStatus =
      missingEnv.length > 0 &&
      rawStatus !== "quarantined" &&
      rawStatus !== "failed" &&
      rawStatus !== "unsupported_runtime"
        ? "needs_secrets"
        : rawStatus;
    const baseReport = r.readiness_report_json ?? {};
    const effectiveReport =
      missingEnv.length > 0 && !Array.isArray(baseReport.missing_secrets)
        ? { ...baseReport, missing_secrets: missingEnv }
        : baseReport;
    return {
      shim_version_id: r.shim_version_id,
      shim_name: r.shim_name,
      version: r.version,
      status: r.status,
      origin: r.origin ?? "builtin",
      is_customized: Boolean(r.is_customized),
      revision: r.revision ?? 1,
      baseline_sha256: r.baseline_sha256 ?? r.zip_sha256,
      last_modified_by: r.last_modified_by ?? r.uploaded_by ?? "system",
      last_diff: r.last_diff_json ?? {},
      modified_at: r.modified_at ? new Date(r.modified_at).toISOString() : null,
      unpublished_at: r.unpublished_at ? new Date(r.unpublished_at).toISOString() : null,
      category: resolvedCategory,
      category_label: resolvedCategoryLabel,
      runtime: m.runtime ?? "amplify_js",
      ai_policy: m.ai_policy ?? r.ai_policy,
      cost_class: m.cost_class ?? "free",
      approval_rule: m.approval_rule ?? "auto",
      description: m.description ?? null,
      secrets,
      sha256: r.zip_sha256,
      tasks: m.tasks ?? [],
      manifest_json: r.manifest_json ?? {},
      has_bundle: Boolean(r.entrypoint),
      entrypoint: r.entrypoint ?? null,
      source_code: r.source_code ?? null,
      uploaded_by: r.uploaded_by ?? "system",
      s3_backup_key: r.bundle_s3_backup_key ?? null,
      readiness_status: effectiveReadinessStatus,
      readiness_report: effectiveReport,
      readiness_checked_at: r.readiness_checked_at
        ? new Date(r.readiness_checked_at).toISOString()
        : null,
      provisioning_status: r.provisioning_status ?? "ready",
      published_at: r.published_at ? new Date(r.published_at).toISOString() : null,
      recent_revisions: revMap.get(r.shim_version_id) ?? [],
    };
  });
}
