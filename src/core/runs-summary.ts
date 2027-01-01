// lib/runs-summary.ts
// Read-only, sanitized query helper returning recent executions
// and registered clients for the dashboard.
// Never selects delegation_token, raw input_json, or any credentials.
import { parseAliasedClientId } from "@/core/client-alias";
import { pool } from "@/aws/db";
import { getPresignedAssetUrl, isS3BackupConfigured, isValidStagedS3Key } from "@/aws/s3";
import { isHtmlMime } from "@/core/media";
import { isMcpOAuthEnabled } from "@/mcp/auth";
import { classifyAssetCategory } from "@/core/library";
import { sanitizeErrorMessage } from "@/core/net-guard";
import { formatBadgeFromMime } from "@/core/ui-labels";

export interface RunsCounts {
  total: number;
  succeeded: number;
  delegated: number;
  failed: number;
  active: number;
  expired: number;
  last_24h: number;
}

export interface ClientSummary {
  client_id: string;
  display_name: string;
  family: string;
  alias: string | null;
  status: "online" | "idle" | "offline";
  capabilities: string[];
  last_seen_at: string | null;
}

export interface RunArtifactSummary {
  artifact_id: string;
  mime_type: string;
  byte_size: number;
  download_url: string;
  inline_url: string;
  s3_download_url?: string | null;
  label: string;
}

export interface RunRecord {
  job_id: string;
  parent_job_id: string | null;
  client_id: string;
  target_client_id: string | null;
  namespace: string;
  shim_version_id: string;
  task_name: string;
  runtime: string;
  attestation: string;
  state: string;
  attempt_count: number;
  created_at: string;
  updated_at: string;
  duration_ms: number;
  has_s3_backup: boolean;
  artifact_count: number;
  summary: string | null;
  error_code: string | null;
  error_message: string | null;
  error_hint: string | null;
  watch_url: string | null;
  download_url: string | null;
  artifact_id: string | null;
  artifacts: RunArtifactSummary[];
  completed_by: string | null;
  video_id: string | null;
  action_type: string | null;
  target_action: string | null;
  outcome: string | null;
  missing_inputs: string[];
  logs: string[];
  output_preview: string | null;
}

export interface RunsSummaryResponse {
  counts: RunsCounts;
  clients: ClientSummary[];
  runs: RunRecord[];
  held_jobs: RunRecord[];
}

function safeHttpsUrl(val: unknown): string | null {
  return typeof val === "string" && val.startsWith("https://") ? val : null;
}

function safeDownloadUrl(val: unknown): string | null {
  return typeof val === "string" && val.startsWith("/api/artifacts/") ? val : null;
}

export async function getRunsSummary(options?: {
  limit?: number;
  state?: string;
  clientId?: string;
  shim?: string;
}): Promise<RunsSummaryResponse> {
  const limit = Math.min(Math.max(Math.floor(options?.limit ?? 30), 1), 100);
  const stateFilter = options?.state?.trim().toLowerCase() || "";
  const clientFilter = options?.clientId?.trim() || "";
  const shimFilter = options?.shim?.trim() || "";

  const countsPromise = pool.query<{
    total: string;
    succeeded: string;
    delegated: string;
    failed: string;
    active: string;
    expired: string;
    last_24h: string;
  }>(
    `SELECT
       COUNT(*)::text AS total,
       COUNT(*) FILTER (WHERE state = 'succeeded')::text AS succeeded,
       COUNT(*) FILTER (WHERE state = 'delegated')::text AS delegated,
       COUNT(*) FILTER (WHERE state = 'failed')::text AS failed,
       COUNT(*) FILTER (WHERE state IN ('queued', 'leased', 'running', 'held'))::text AS active,
       COUNT(*) FILTER (WHERE state = 'expired')::text AS expired,
       COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::text AS last_24h
     FROM public.jobs
     WHERE tenant_id = 'default'`,
  );

  const clientsPromise = pool.query<{
    client_id: string;
    verified_capabilities: string[] | null;
    probe_results_json: Record<string, unknown> | null;
    last_probed_at: string | Date | null;
  }>(
    `SELECT client_id, verified_capabilities, probe_results_json, last_probed_at
     FROM public.client_profiles
     WHERE tenant_id = 'default'
     ORDER BY client_id ASC`,
  );

  const whereClauses = ["j.tenant_id = 'default'"];
  const params: unknown[] = [];
  if (stateFilter === "active") {
    whereClauses.push("j.state IN ('queued', 'leased', 'running', 'held')");
  } else if (stateFilter && stateFilter !== "all") {
    params.push(stateFilter);
    whereClauses.push(`j.state = $${params.length}`);
  }
  if (clientFilter) {
    params.push(clientFilter);
    whereClauses.push(`(j.client_id = $${params.length} OR j.target_client_id = $${params.length})`);
  }
  if (shimFilter) {
    params.push(shimFilter);
    whereClauses.push(`j.shim_version_id = $${params.length}`);
  }

  params.push(limit);
  const runsPromise = pool.query<{
    job_id: string;
    parent_job_id: string | null;
    client_id: string;
    target_client_id: string | null;
    namespace: string;
    shim_version_id: string;
    task_name: string;
    runtime: string;
    attestation: string;
    state: string;
    attempt_count: number;
    created_at: string | Date;
    updated_at: string | Date;
    s3_backup_key: string | null;
    result_json: Record<string, unknown> | null;
    artifact_count: string;
  }>(
    `SELECT
       j.job_id,
       j.parent_job_id,
       j.client_id,
       j.target_client_id,
       j.namespace,
       j.shim_version_id,
       j.task_name,
       j.runtime,
       j.attestation,
       j.state,
       j.attempt_count,
       j.created_at,
       j.updated_at,
       j.s3_backup_key,
       j.result_json,
       COUNT(a.artifact_id)::text AS artifact_count
     FROM public.jobs j
     LEFT JOIN public.artifacts a ON a.source_job_id = j.job_id AND a.tenant_id = j.tenant_id
     WHERE ${whereClauses.join(" AND ")}
     GROUP BY j.job_id
     ORDER BY j.updated_at DESC
     LIMIT $${params.length}`,
    params,
  );

  const heldPromise = pool.query<{
    job_id: string;
    parent_job_id: string | null;
    client_id: string;
    target_client_id: string | null;
    namespace: string;
    shim_version_id: string;
    task_name: string;
    runtime: string;
    attestation: string;
    state: string;
    attempt_count: number;
    created_at: string | Date;
    updated_at: string | Date;
    s3_backup_key: string | null;
    result_json: Record<string, unknown> | null;
    artifact_count: string;
  }>(
    `SELECT
       j.job_id,
       j.parent_job_id,
       j.client_id,
       j.target_client_id,
       j.namespace,
       j.shim_version_id,
       j.task_name,
       j.runtime,
       j.attestation,
       j.state,
       j.attempt_count,
       j.created_at,
       j.updated_at,
       j.s3_backup_key,
       j.result_json,
       COUNT(a.artifact_id)::text AS artifact_count
     FROM public.jobs j
     LEFT JOIN public.artifacts a ON a.source_job_id = j.job_id AND a.tenant_id = j.tenant_id
     WHERE j.tenant_id = 'default' AND j.state = 'held'
     GROUP BY j.job_id
     ORDER BY j.created_at ASC
     LIMIT 20`,
  );

  const [countsRes, clientsRes, runsRes, heldRes] = await Promise.all([
    countsPromise,
    clientsPromise,
    runsPromise,
    heldPromise,
  ]);

  const cRow = countsRes.rows[0];
  const counts: RunsCounts = {
    total: Number(cRow?.total ?? "0"),
    succeeded: Number(cRow?.succeeded ?? "0"),
    delegated: Number(cRow?.delegated ?? "0"),
    failed: Number(cRow?.failed ?? "0"),
    active: Number(cRow?.active ?? "0"),
    expired: Number(cRow?.expired ?? "0"),
    last_24h: Number(cRow?.last_24h ?? "0"),
  };

  const clients: ClientSummary[] = clientsRes.rows.map((r) => {
    const probe = r.probe_results_json ?? {};
    const status = probe.status === "idle" || probe.status === "offline" ? probe.status : "online";
    const caps = r.verified_capabilities ?? [];
    const parsedId = parseAliasedClientId(r.client_id);
    const alias =
      typeof probe.alias === "string" && probe.alias.trim()
        ? probe.alias.trim()
        : parsedId.alias;
    const family =
      typeof probe.family === "string" && probe.family.trim()
        ? probe.family.trim()
        : parsedId.family;
    return {
      client_id: r.client_id,
      display_name: typeof probe.display_name === "string" && probe.display_name ? probe.display_name : r.client_id,
      family,
      alias,
      status,
      capabilities: caps,
      last_seen_at: r.last_probed_at ? new Date(r.last_probed_at).toISOString() : null,
    };
  });

  const allJobIds = Array.from(
    new Set([
      ...runsRes.rows.map((r) => r.job_id),
      ...heldRes.rows.map((r) => r.job_id),
    ]),
  );

  const artifactsByJob = new Map<
    string,
    Array<{ artifact_id: string; mime_type: string; byte_size: number; s3_download_url: string | null }>
  >();

  if (allJobIds.length > 0) {
    const artRes = await pool.query<{
      artifact_id: string;
      mime_type: string;
      byte_size: string;
      source_job_id: string | null;
      s3_key?: string | null;
      s3_backup_key?: string | null;
    }>(
      `SELECT artifact_id, mime_type, byte_size::text, source_job_id, s3_key, s3_backup_key
       FROM public.artifacts
       WHERE tenant_id = $1 AND source_job_id = ANY($2::text[])
       ORDER BY created_at ASC`,
      ["default", allJobIds],
    );

    const s3Enabled = isS3BackupConfigured();
    const resolvedArts = await Promise.all(
      artRes.rows.map(async (artRow) => {
        const s3Key =
          artRow.s3_backup_key ||
          (artRow.s3_key && isValidStagedS3Key(artRow.s3_key) ? artRow.s3_key : null);
        const s3Url =
          s3Enabled && s3Key
            ? await getPresignedAssetUrl(s3Key, 3600).catch(() => null)
            : null;
        return { artRow, s3Url };
      }),
    );

    for (const { artRow, s3Url } of resolvedArts) {
      if (!artRow.source_job_id) continue;
      const list = artifactsByJob.get(artRow.source_job_id) ?? [];
      list.push({
        artifact_id: artRow.artifact_id,
        mime_type: artRow.mime_type || "application/octet-stream",
        byte_size: Number(artRow.byte_size ?? "0"),
        s3_download_url: s3Url,
      });
      artifactsByJob.set(artRow.source_job_id, list);
    }
  }

  const mapRunRow = (r: {
    job_id: string;
    parent_job_id: string | null;
    client_id: string;
    target_client_id: string | null;
    namespace: string;
    shim_version_id: string;
    task_name: string;
    runtime: string;
    attestation: string;
    state: string;
    attempt_count: number;
    created_at: string | Date;
    updated_at: string | Date;
    s3_backup_key: string | null;
    result_json: Record<string, unknown> | null;
    artifact_count: string;
  }): RunRecord => {
    const res = r.result_json ?? {};
    const createdIso = new Date(r.created_at).toISOString();
    const updatedIso = new Date(r.updated_at).toISOString();
    const durationMs = Math.max(0, new Date(updatedIso).getTime() - new Date(createdIso).getTime());
    const errMsg =
      typeof res.error_message === "string"
        ? res.error_message
        : typeof res.error_name === "string"
          ? res.error_name
          : null;
    const missingInputs = Array.isArray(res.missing_inputs)
      ? res.missing_inputs.filter((m): m is string => typeof m === "string")
      : [];
    const logs = Array.isArray(res.logs)
      ? res.logs
          .filter((l): l is string => typeof l === "string")
          .slice(-10)
          .map((l) => sanitizeErrorMessage(l).slice(0, 300))
      : [];
    const rawPreview = (() => {
      if (Array.isArray(res.results) && res.results[0] && typeof res.results[0] === "object") {
        const first = res.results[0] as Record<string, unknown>;
        if (typeof first.reply === "string" && first.reply.trim()) return first.reply;
      }
      if (Array.isArray(res.outputs) && res.outputs[0] && typeof res.outputs[0] === "object") {
        const first = res.outputs[0] as Record<string, unknown>;
        if (typeof first.value === "string" && first.value.trim()) return first.value;
      }
      if (typeof res.content === "string" && res.content.trim()) return res.content;
      if (typeof res.stdout === "string" && res.stdout.trim()) return res.stdout;
      return null;
    })();
    const outputPreview = rawPreview ? sanitizeErrorMessage(rawPreview).slice(0, 2000) : null;

    const outputNameByArtifactId = new Map<string, string>();
    if (Array.isArray(res.outputs)) {
      for (const out of res.outputs) {
        if (!out || typeof out !== "object") continue;
        const rec = out as Record<string, unknown>;
        if (typeof rec.artifact_id === "string" && typeof rec.name === "string" && rec.name.trim()) {
          outputNameByArtifactId.set(rec.artifact_id, rec.name.trim());
        }
      }
    }

    const preferS3Presigned = !isMcpOAuthEnabled();
    const rawArts = artifactsByJob.get(r.job_id) ?? [];
    const artifacts: RunArtifactSummary[] = rawArts.map((a) => {
      const cat = classifyAssetCategory(a.mime_type);
      const badge = formatBadgeFromMime(a.mime_type, cat);
      const apiDownloadUrl = `/api/artifacts/${a.artifact_id}/download`;
      const usePresignedDirectly = Boolean(preferS3Presigned && a.s3_download_url);
      const downloadUrl = usePresignedDirectly ? a.s3_download_url! : apiDownloadUrl;
      const inlineUrl =
        usePresignedDirectly && !isHtmlMime(a.mime_type)
          ? a.s3_download_url!
          : `${apiDownloadUrl}?inline=1`;
      return {
        artifact_id: a.artifact_id,
        mime_type: a.mime_type,
        byte_size: a.byte_size,
        download_url: downloadUrl,
        inline_url: inlineUrl,
        ...(a.s3_download_url ? { s3_download_url: a.s3_download_url } : {}),
        label: outputNameByArtifactId.get(a.artifact_id) ?? badge,
      };
    });

    const preferredDownloadUrl =
      (preferS3Presigned ? artifacts[0]?.s3_download_url : null) ??
      safeDownloadUrl(res.download_url) ??
      artifacts[0]?.download_url ??
      null;

    return {
      job_id: r.job_id,
      parent_job_id: r.parent_job_id ?? null,
      client_id: r.client_id,
      target_client_id: r.target_client_id,
      namespace: r.namespace,
      shim_version_id: r.shim_version_id,
      task_name: r.task_name,
      runtime: r.runtime,
      attestation: r.attestation,
      state: r.state,
      attempt_count: r.attempt_count,
      created_at: createdIso,
      updated_at: updatedIso,
      duration_ms: durationMs,
      has_s3_backup: Boolean(r.s3_backup_key),
      artifact_count: Math.max(Number(r.artifact_count ?? "0"), artifacts.length),
      summary: typeof res.summary === "string" ? res.summary : null,
      error_code: typeof res.error_code === "string" ? res.error_code : null,
      error_message: errMsg,
      error_hint: typeof res.error_hint === "string" ? res.error_hint : null,
      watch_url: safeHttpsUrl(res.watch_url),
      download_url: preferredDownloadUrl,
      artifact_id: typeof res.artifact_id === "string" ? res.artifact_id : artifacts[0]?.artifact_id ?? null,
      artifacts,
      completed_by: typeof res.completed_by === "string" ? res.completed_by : null,
      video_id: typeof res.video_id === "string" ? res.video_id : null,
      action_type: typeof res.action_type === "string" ? res.action_type : null,
      target_action: typeof res.target_action === "string" ? res.target_action : null,
      outcome: typeof res.outcome === "string" ? res.outcome : null,
      missing_inputs: missingInputs,
      logs,
      output_preview: outputPreview,
    };
  };

  const runs: RunRecord[] = runsRes.rows.map(mapRunRow);
  const held_jobs: RunRecord[] = heldRes.rows.map(mapRunRow);

  return { counts, clients, runs, held_jobs };
}
