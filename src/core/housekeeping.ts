// src/core/housekeeping.ts
// Lightweight background housekeeping + scheduled demo run cleanup (Postgres + S3):
//   - Re-checks expired 3-hour shim quarantines
//   - Purges runs, IoC checkpoints, artifacts, and S3 backups older than RUN_RETENTION_DAYS
//     (defaults to 3 days when MCP_OAUTH_ENABLED=false; configurable via RUN_RETENTION_DAYS)
import { pool } from "@/aws/db";
import { deleteAssetFromS3, isS3BackupConfigured, isValidStagedS3Key } from "@/aws/s3";
import { logInfo, logWarn } from "@/core/logger";
import { isMcpOAuthEnabled } from "@/mcp/auth";
import { recheckExpiredQuarantinedShims } from "@/runtime/quarantine";

interface HousekeepingState {
  lastRunMs: number;
  lastCleanupMs: number;
  running: Promise<void> | null;
}

const g = globalThis as typeof globalThis & { __shimshimmaHousekeeping?: HousekeepingState };

function getState(): HousekeepingState {
  if (!g.__shimshimmaHousekeeping) {
    g.__shimshimmaHousekeeping = { lastRunMs: 0, lastCleanupMs: 0, running: null };
  }
  return g.__shimshimmaHousekeeping;
}

export function getConfiguredRunRetentionDays(): number | null {
  const raw = process.env.RUN_RETENTION_DAYS?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return Math.min(Math.max(Math.round(parsed), 1), 365);
  }
  // Demo / no-OAuth servers automatically default to 3-day run retention
  if (!isMcpOAuthEnabled()) {
    return 3;
  }
  return null;
}

export interface RunCleanupResult {
  retention_days: number;
  cutoff_iso: string;
  deleted_jobs: number;
  deleted_artifacts: number;
  deleted_s3_objects: number;
}

export async function cleanupExpiredRuns(args?: {
  tenantId?: string;
  retentionDays?: number;
}): Promise<RunCleanupResult> {
  const tenantId = args?.tenantId ?? "default";
  const retentionDays = Math.min(
    Math.max(Math.round(args?.retentionDays ?? getConfiguredRunRetentionDays() ?? 3), 1),
    365,
  );
  const cutoffIso = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

  // 1. Collect S3 keys for jobs and artifacts about to be purged
  const s3Keys = new Set<string>();
  const oldJobsRes = await pool.query<{ job_id: string; s3_backup_key: string | null }>(
    `SELECT job_id, s3_backup_key
     FROM public.jobs
     WHERE tenant_id = $1 AND created_at < $2::timestamptz`,
    [tenantId, cutoffIso],
  );
  const oldJobIds = oldJobsRes.rows.map((r) => r.job_id);
  for (const r of oldJobsRes.rows) {
    if (r.s3_backup_key) s3Keys.add(r.s3_backup_key);
  }

  let deletedArtifacts = 0;
  if (oldJobIds.length > 0) {
    const oldArtsRes = await pool.query<{
      artifact_id: string;
      s3_key: string | null;
      s3_backup_key: string | null;
    }>(
      `SELECT artifact_id, s3_key, s3_backup_key
       FROM public.artifacts
       WHERE tenant_id = $1 AND (source_job_id = ANY($2::text[]) OR created_at < $3::timestamptz)`,
      [tenantId, oldJobIds, cutoffIso],
    );
    const oldArtIds = oldArtsRes.rows.map((a) => a.artifact_id);
    for (const a of oldArtsRes.rows) {
      if (a.s3_backup_key) s3Keys.add(a.s3_backup_key);
      if (a.s3_key && isValidStagedS3Key(a.s3_key)) s3Keys.add(a.s3_key);
    }

    if (oldArtIds.length > 0) {
      await pool.query(
        `DELETE FROM public.artifact_blobs WHERE tenant_id = $1 AND artifact_id = ANY($2::text[])`,
        [tenantId, oldArtIds],
      );
      const delArt = await pool.query(
        `DELETE FROM public.artifacts WHERE tenant_id = $1 AND artifact_id = ANY($2::text[])`,
        [tenantId, oldArtIds],
      );
      deletedArtifacts = delArt.rowCount ?? oldArtIds.length;
    }

    // Cascade deletes public.ioc_runs & public.ioc_deltas referencing old jobs
    await pool.query(
      `DELETE FROM public.jobs WHERE tenant_id = $1 AND job_id = ANY($2::text[])`,
      [tenantId, oldJobIds],
    );
  }

  // Best-effort S3 object cleanup
  let deletedS3 = 0;
  if (s3Keys.size > 0 && isS3BackupConfigured()) {
    for (const key of s3Keys) {
      const ok = await deleteAssetFromS3(key).catch(() => false);
      if (ok) deletedS3 += 1;
    }
  }

  logInfo("housekeeping.runs_cleaned", {
    component: "housekeeping",
    tenant_id: tenantId,
    retention_days: retentionDays,
    deleted_jobs: oldJobIds.length,
    deleted_artifacts: deletedArtifacts,
    deleted_s3_objects: deletedS3,
  });

  return {
    retention_days: retentionDays,
    cutoff_iso: cutoffIso,
    deleted_jobs: oldJobIds.length,
    deleted_artifacts: deletedArtifacts,
    deleted_s3_objects: deletedS3,
  };
}

export async function maybeRunHousekeeping(minIntervalSec = 60): Promise<void> {
  const st = getState();
  if (st.running) return st.running;

  const minMs = Math.max(5, minIntervalSec) * 1000;
  const now = Date.now();
  if (now - st.lastRunMs < minMs) return;

  st.lastRunMs = now;
  const retentionDays = getConfiguredRunRetentionDays();
  const shouldRunCleanup =
    retentionDays !== null && now - st.lastCleanupMs >= 60 * 60 * 1000;
  if (shouldRunCleanup) {
    st.lastCleanupMs = now;
  }

  const tasks: Array<Promise<unknown>> = [
    recheckExpiredQuarantinedShims("default", 10),
  ];
  if (shouldRunCleanup && retentionDays !== null) {
    tasks.push(
      cleanupExpiredRuns({ tenantId: "default", retentionDays }).catch((err) => {
        logWarn("housekeeping.cleanup_failed", {
          component: "housekeeping",
          error: err instanceof Error ? err.message : String(err),
        });
      }),
    );
  }

  const task = Promise.allSettled(tasks)
    .then(() => undefined)
    .finally(() => {
      st.running = null;
    });

  st.running = task;
  return task;
}
