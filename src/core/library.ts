// lib/library.ts
// Read-only gallery query returning created files (videos, voice clips, PDFs,
// images, notes) with plain-English titles and safe inline preview URLs.
// Never selects raw bytes, delegation tokens, or credentials.
import { pool } from "@/aws/db";
import { getPresignedAssetUrl, isS3BackupConfigured, isValidStagedS3Key } from "@/aws/s3";
import { isHtmlMime } from "@/core/media";
import { isMcpOAuthEnabled } from "@/mcp/auth";
import { classifyAssetCategory, type AssetCategory } from "@/core/media";
import { friendlyClientName, friendlyShimName, friendlyTaskName } from "@/core/ui-labels";

export { classifyAssetCategory, type AssetCategory };

export interface LibraryAsset {
  artifact_id: string;
  title: string;
  category: AssetCategory;
  mime_type: string;
  byte_size: number;
  created_at: string;
  retention_class: string;
  inline_url: string;
  download_url: string;
  s3_download_url?: string | null;
  source_tool: string;
  source_task: string;
  source_client: string;
  target_client: string | null;
  summary: string | null;
  watch_url: string | null;
}

function categoryNoun(category: AssetCategory): string {
  switch (category) {
    case "video":
      return "Video clip";
    case "audio":
      return "Voice clip";
    case "document":
      return "Document";
    case "image":
      return "Image";
    case "note":
      return "Note";
    default:
      return "File";
  }
}

export function buildFriendlyAssetTitle(args: {
  summary?: string | null;
  shimVersionId?: string | null;
  taskName?: string | null;
  category: AssetCategory;
  artifactId?: string;
  s3Key?: string | null;
  outputs?: unknown;
}): string {
  const rawSummary = (args.summary ?? "").trim();
  const isGenericSummary =
    rawSummary.length < 4 ||
    /^(job_|art_|req_)/i.test(rawSummary) ||
    /^delegated to /i.test(rawSummary) ||
    /^delegation completed$/i.test(rawSummary);
  if (rawSummary && !isGenericSummary && rawSummary.length <= 72) {
    return rawSummary.replace(/[.]+$/, "");
  }
  if (args.artifactId && Array.isArray(args.outputs)) {
    const matched = args.outputs.find(
      (o): o is Record<string, unknown> =>
        Boolean(o && typeof o === "object" && (o as Record<string, unknown>).artifact_id === args.artifactId),
    );
    if (matched && typeof matched.name === "string" && matched.name.trim()) {
      const name = matched.name.trim();
      if (name !== "reply" && name !== "output_1") return name;
    }
  }
  if (args.s3Key && args.s3Key.startsWith("uploads/")) {
    const base = args.s3Key.split("/").pop()?.trim();
    if (base) return base;
  }
  const tool = args.shimVersionId ? friendlyShimName(args.shimVersionId) : "";
  const task = args.taskName ? friendlyTaskName(args.taskName) : "";
  if (tool && task) return `${tool} · ${categoryNoun(args.category)}`;
  if (tool) return `${tool} · ${categoryNoun(args.category)}`;
  return categoryNoun(args.category);
}

function safeHttpsUrl(val: unknown): string | null {
  return typeof val === "string" && val.startsWith("https://") ? val : null;
}

export async function loadLibraryAssets(options?: {
  limit?: number;
  tenantId?: string;
}): Promise<LibraryAsset[]> {
  const tenantId = options?.tenantId ?? "default";
  const limit = Math.min(Math.max(Math.floor(options?.limit ?? 80), 1), 120);

  const { rows } = await pool.query<{
    artifact_id: string;
    mime_type: string;
    byte_size: string;
    retention_class: string;
    s3_key: string | null;
    s3_backup_key?: string | null;
    created_at: string | Date;
    shim_version_id: string | null;
    task_name: string | null;
    client_id: string | null;
    target_client_id: string | null;
    result_json: Record<string, unknown> | null;
  }>(
    `SELECT
       a.artifact_id,
       a.mime_type,
       a.byte_size::text,
       a.retention_class,
       a.s3_key,
       a.s3_backup_key,
       a.created_at,
       j.shim_version_id,
       j.task_name,
       j.client_id,
       j.target_client_id,
       j.result_json
     FROM public.artifacts a
     LEFT JOIN public.jobs j
       ON j.job_id = a.source_job_id AND j.tenant_id = a.tenant_id
     WHERE a.tenant_id = $1
     ORDER BY a.created_at DESC
     LIMIT $2`,
    [tenantId, limit],
  );

  const s3Enabled = isS3BackupConfigured();
  const preferS3Presigned = !isMcpOAuthEnabled();
  return Promise.all(
    rows.map(async (r) => {
      const resolvedKey =
        r.s3_backup_key || (r.s3_key && isValidStagedS3Key(r.s3_key) ? r.s3_key : null);
      const s3Url =
        s3Enabled && resolvedKey
          ? await getPresignedAssetUrl(resolvedKey, 3600).catch(() => null)
          : null;
    const category = classifyAssetCategory(r.mime_type);
    const res = r.result_json ?? {};
    const summary = typeof res.summary === "string" ? res.summary : null;
    const apiDownloadUrl = `/api/artifacts/${r.artifact_id}/download`;
    const usePresignedDirectly = Boolean(preferS3Presigned && s3Url);
    const downloadUrl = usePresignedDirectly ? s3Url! : apiDownloadUrl;
    const inlineUrl =
      usePresignedDirectly && !isHtmlMime(r.mime_type)
        ? s3Url!
        : `${apiDownloadUrl}?inline=1`;
    return {
      artifact_id: r.artifact_id,
      title: buildFriendlyAssetTitle({
        summary,
        shimVersionId: r.shim_version_id,
        taskName: r.task_name,
        category,
        artifactId: r.artifact_id,
        s3Key: r.s3_key,
        outputs: res.outputs,
      }),
      category,
      mime_type: r.mime_type || "application/octet-stream",
      byte_size: Number(r.byte_size ?? "0"),
      created_at: new Date(r.created_at).toISOString(),
      retention_class: r.retention_class,
      inline_url: inlineUrl,
      download_url: downloadUrl,
      ...(s3Url ? { s3_download_url: s3Url } : {}),
      source_tool: r.shim_version_id ? friendlyShimName(r.shim_version_id) : "ShimShimma",
      source_task: r.task_name ? friendlyTaskName(r.task_name) : "Created file",
      source_client: r.client_id ? friendlyClientName(r.client_id) : "Dashboard",
      target_client: r.target_client_id ? friendlyClientName(r.target_client_id) : null,
      summary,
      watch_url: safeHttpsUrl(res.watch_url),
    };
    }),
  );
}
