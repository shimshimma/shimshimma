// lib/shim-quarantine.ts
// Automatic per-tier (free vs. paid) quarantine & 3-hour recovery scheduler
// for shims that hit upstream quotas, rate limits, throttling, or spend caps.
import { pool } from "@/aws/db";
import { recordSystemError } from "@/core/error-log";
import { sanitizeErrorMessage } from "@/core/net-guard";
import {
  persistShimReadiness,
  verifyAndPersistShimReadiness,
  type ShimReadinessReport,
  type ShimReadinessState,
} from "@/runtime/readiness";
import {
  areAllEnabledTiersQuarantined,
  parseShimTiers,
  summarizeTierLabel,
} from "@/runtime/tiers";
import type { ShimQuarantineInfo, ShimTier, ShimTiersMap } from "@/runtime/types";

export const DEFAULT_SHIM_QUARANTINE_MS = 3 * 60 * 60 * 1000; // 3 hours
const MIN_QUARANTINE_HOURS = 0.05; // 3 minutes
const MAX_QUARANTINE_HOURS = 72;

export type QuarantineTriggerCode = "RATE_LIMITED" | "QUOTA_EXCEEDED" | "BUDGET_EXCEEDED";

export interface QuotaFailureDetection {
  matched: boolean;
  code: QuarantineTriggerCode;
  reason: string;
}

export function isDefaultPaidTierEnabled(): boolean {
  return process.env.SHIM_PAID_TIER_DEFAULT?.trim().toLowerCase() !== "disabled";
}

export function getShimQuarantineDurationMs(): number {
  const raw = process.env.SHIM_QUARANTINE_HOURS?.trim();
  if (!raw) return DEFAULT_SHIM_QUARANTINE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SHIM_QUARANTINE_MS;
  const clamped = Math.min(Math.max(parsed, MIN_QUARANTINE_HOURS), MAX_QUARANTINE_HOURS);
  return Math.round(clamped * 60 * 60 * 1000);
}

export function formatQuarantineRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "<1m";
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 2) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}

export function detectQuotaOrLimitFailure(args: {
  httpStatus?: number;
  errorCode?: string | null;
  errorName?: string | null;
  message?: string | null;
}): QuotaFailureDetection {
  const code = (args.errorCode ?? "").trim().toUpperCase();
  const combined = `${args.errorName ?? ""} ${args.message ?? ""}`.trim();
  const reason = sanitizeErrorMessage(
    args.message || args.errorName || code || "Quota or rate limit hit.",
  );

  if (
    code === "BUDGET_EXCEEDED" ||
    args.httpStatus === 402 ||
    /budget exceeded|spend cap/i.test(combined)
  ) {
    return { matched: true, code: "BUDGET_EXCEEDED", reason };
  }

  if (
    code === "QUOTA_EXCEEDED" ||
    /quota.?exceed|servicequota|limitexceeded|insufficient_quota|insufficient_credits|daily.?limit|usage.?limit|credit limit|exceeded your current quota/i.test(
      combined,
    )
  ) {
    return { matched: true, code: "QUOTA_EXCEEDED", reason };
  }

  if (
    code === "RATE_LIMITED" ||
    args.httpStatus === 429 ||
    /\b429\b|too many requests|rate.?limit|throttl/i.test(combined)
  ) {
    return { matched: true, code: "RATE_LIMITED", reason };
  }

  return { matched: false, code: "RATE_LIMITED", reason: "" };
}

export function parseShimQuarantine(
  readinessStatus: string | null | undefined,
  readinessReport: Record<string, unknown> | null | undefined,
  nowMs = Date.now(),
): {
  active: boolean;
  expired: boolean;
  remainingMs: number;
  info: ShimQuarantineInfo | null;
} {
  if (readinessStatus !== "quarantined") {
    return { active: false, expired: false, remainingMs: 0, info: null };
  }
  const rawQ = readinessReport?.quarantine;
  if (!rawQ || typeof rawQ !== "object" || Array.isArray(rawQ)) {
    return { active: false, expired: true, remainingMs: 0, info: null };
  }
  const q = rawQ as Partial<ShimQuarantineInfo>;
  const untilRaw = typeof q.quarantine_until === "string" ? q.quarantine_until : "";
  const untilMs = Date.parse(untilRaw);
  if (!Number.isFinite(untilMs)) {
    return { active: false, expired: true, remainingMs: 0, info: null };
  }
  const remainingMs = untilMs - nowMs;
  const info: ShimQuarantineInfo = {
    quarantined_at:
      typeof q.quarantined_at === "string" ? q.quarantined_at : new Date(nowMs).toISOString(),
    quarantine_until: new Date(untilMs).toISOString(),
    reason: typeof q.reason === "string" ? q.reason : "Upstream quota or rate limit reached.",
    error_code: typeof q.error_code === "string" ? q.error_code : "QUOTA_EXCEEDED",
    trigger_task: typeof q.trigger_task === "string" ? q.trigger_task : "unknown",
    retry_after_sec: Math.max(0, Math.round(remainingMs / 1000)),
    strike_count:
      typeof q.strike_count === "number" && Number.isFinite(q.strike_count)
        ? Math.max(1, Math.floor(q.strike_count))
        : 1,
  };
  if (remainingMs > 0) {
    return { active: true, expired: false, remainingMs, info };
  }
  return { active: false, expired: true, remainingMs: 0, info };
}

export async function quarantineShimTier(args: {
  tenantId: string;
  shimVersionId: string;
  shimName?: string;
  tier: ShimTier;
  taskName: string;
  code: QuarantineTriggerCode;
  reason: string;
  durationMs?: number;
}): Promise<{
  info: ShimQuarantineInfo;
  tiers: ShimTiersMap;
  overallState: ShimReadinessState;
}> {
  const durationMs = args.durationMs ?? getShimQuarantineDurationMs();
  const nowMs = Date.now();
  const quarantinedAt = new Date(nowMs).toISOString();
  const quarantineUntil = new Date(nowMs + durationMs).toISOString();
  const cleanReason = sanitizeErrorMessage(args.reason).slice(0, 280);

  let shimName = args.shimName ?? args.shimVersionId.split("@")[0] ?? args.shimVersionId;
  let costClass: string | null = null;
  let prevStatus: string | null = null;
  let prevReport: Record<string, unknown> | null = null;

  try {
    const existing = await pool.query<{
      shim_name: string;
      manifest_json: { cost_class?: string } | null;
      readiness_status: string | null;
      readiness_report_json: Record<string, unknown> | null;
    }>(
      `SELECT shim_name, manifest_json, readiness_status, readiness_report_json
       FROM public.shim_versions
       WHERE tenant_id = $1 AND shim_version_id = $2
       LIMIT 1`,
      [args.tenantId, args.shimVersionId],
    );
    const row = existing.rows[0];
    if (row) {
      shimName = row.shim_name;
      costClass = row.manifest_json?.cost_class ?? null;
      prevStatus = row.readiness_status;
      prevReport = row.readiness_report_json;
    }
  } catch {
    // Proceed with defaults if lookup fails
  }

  const tiers = parseShimTiers(shimName, prevStatus, prevReport, {
    costClass,
    nowMs,
    defaultPaidEnabled: isDefaultPaidTierEnabled(),
  });

  const prevStrike = tiers[args.tier].quarantine?.strike_count;
  const strikeCount =
    typeof prevStrike === "number" && Number.isFinite(prevStrike) && prevStrike >= 1
      ? Math.floor(prevStrike) + 1
      : 1;

  const info: ShimQuarantineInfo = {
    quarantined_at: quarantinedAt,
    quarantine_until: quarantineUntil,
    reason: cleanReason,
    error_code: args.code,
    trigger_task: args.taskName,
    retry_after_sec: Math.round(durationMs / 1000),
    strike_count: strikeCount,
  };

  if (tiers[args.tier].supported) {
    tiers[args.tier] = {
      ...tiers[args.tier],
      quarantined: true,
      quarantine: info,
    };
  }

  const siblingTier: ShimTier = args.tier === "free" ? "paid" : "free";
  const siblingActive =
    tiers[siblingTier].supported &&
    tiers[siblingTier].enabled &&
    !tiers[siblingTier].quarantined;
  const allBlocked = areAllEnabledTiersQuarantined(tiers) || !siblingActive;

  const overallState: ShimReadinessState = allBlocked
    ? "quarantined"
    : prevStatus === "needs_secrets" || prevStatus === "failed" || prevStatus === "unsupported_runtime"
      ? prevStatus
      : "ready";

  const remainingLabel = formatQuarantineRemaining(durationMs);
  const tierLabel = summarizeTierLabel(args.tier);
  const summary = allBlocked
    ? `${tierLabel} quarantined (${args.code}) — auto-recheck in ${remainingLabel}: ${cleanReason}`
    : `${tierLabel} quarantined (${args.code}) for ${remainingLabel}; ${summarizeTierLabel(siblingTier).toLowerCase()} remains active.`;

  const report: ShimReadinessReport = {
    shim_version_id: args.shimVersionId,
    ready: overallState === "ready",
    state: overallState,
    summary: summary.slice(0, 280),
    checked_at: quarantinedAt,
    duration_ms: 0,
    checks: [
      {
        name: `quota_quarantine:${args.tier}`,
        ok: false,
        detail: `${tierLabel} hit ${args.code} on '${args.taskName}'. Next automatic check at ${quarantineUntil} (strike ${strikeCount}).`,
      },
    ],
    missing_secrets: [],
    setup_commands: [],
    ...(allBlocked ? { quarantine: info } : {}),
    tiers,
  };

  await persistShimReadiness(args.tenantId, args.shimVersionId, report);

  recordSystemError({
    severity: "warn",
    category: "shim",
    code: "SHIM_QUARANTINED",
    message: `${args.shimVersionId} (${args.tier}) quarantined for ${remainingLabel} after ${args.code}: ${cleanReason}`,
    hint: `Automatic re-check scheduled for ${quarantineUntil}.${siblingActive ? ` ${summarizeTierLabel(siblingTier)} is still active.` : ""} Click Test in Workshop to re-check earlier.`,
    shim: args.shimVersionId,
    task: args.taskName,
    http_status: 429,
    details: {
      tier: args.tier,
      trigger_code: args.code,
      quarantine_until: quarantineUntil,
      strike_count: strikeCount,
    },
  });

  return { info, tiers, overallState };
}

export async function setShimTierEnabled(args: {
  tenantId?: string;
  shimVersionId: string;
  tier: ShimTier;
  enabled: boolean;
}): Promise<{ tiers: ShimTiersMap; summary: string }> {
  const tenantId = args.tenantId ?? "default";
  const res = await pool.query<{
    shim_version_id: string;
    shim_name: string;
    manifest_json: { cost_class?: string } | null;
    readiness_status: string | null;
    readiness_report_json: Record<string, unknown> | null;
  }>(
    `SELECT shim_version_id, shim_name, manifest_json, readiness_status, readiness_report_json
     FROM public.shim_versions
     WHERE tenant_id = $1 AND shim_version_id = $2
     LIMIT 1`,
    [tenantId, args.shimVersionId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error(`Tool not found: ${args.shimVersionId}`);
  }

  const tiers = parseShimTiers(row.shim_name, row.readiness_status, row.readiness_report_json, {
    costClass: row.manifest_json?.cost_class,
    defaultPaidEnabled: isDefaultPaidTierEnabled(),
  });

  if (!tiers[args.tier].supported) {
    throw new Error(
      `${args.shimVersionId} does not support a separate ${summarizeTierLabel(args.tier).toLowerCase()}.`,
    );
  }

  tiers[args.tier] = {
    ...tiers[args.tier],
    enabled: args.enabled,
  };

  const nextReport: Record<string, unknown> = {
    ...(row.readiness_report_json ?? {}),
    tiers,
  };

  await pool.query(
    `UPDATE public.shim_versions
     SET readiness_report_json = $3::jsonb,
         readiness_checked_at = now()
     WHERE tenant_id = $1 AND shim_version_id = $2`,
    [tenantId, args.shimVersionId, JSON.stringify(nextReport)],
  );

  const label = summarizeTierLabel(args.tier);
  const summary = `${args.shimVersionId}: ${label} ${args.enabled ? "enabled" : "disabled"}.`;
  return { tiers, summary };
}

function getExpiredTierQuarantines(
  rawReport: Record<string, unknown> | null | undefined,
  readinessStatus: string | null | undefined,
  nowMs: number,
): { expiredTiers: ShimTier[]; triggerTask: string | null } {
  const rawTiers = rawReport?.tiers;
  if (rawTiers && typeof rawTiers === "object" && !Array.isArray(rawTiers)) {
    const tObj = rawTiers as Record<string, unknown>;
    const expiredTiers: ShimTier[] = [];
    let triggerTask: string | null = null;
    for (const tierKey of ["free", "paid"] as const) {
      const entry = tObj[tierKey];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const t = entry as {
        quarantined?: unknown;
        quarantine?: { quarantine_until?: unknown; trigger_task?: unknown } | null;
      };
      if (t.quarantined === true) {
        const untilRaw = typeof t.quarantine?.quarantine_until === "string" ? t.quarantine.quarantine_until : "";
        const untilMs = Date.parse(untilRaw);
        if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
          expiredTiers.push(tierKey);
          if (!triggerTask && typeof t.quarantine?.trigger_task === "string") {
            triggerTask = t.quarantine.trigger_task;
          }
        }
      }
    }
    return { expiredTiers, triggerTask };
  }
  const legacy = parseShimQuarantine(readinessStatus, rawReport, nowMs);
  return {
    expiredTiers: legacy.expired ? ["free"] : [],
    triggerTask: legacy.info?.trigger_task ?? null,
  };
}

export async function recheckExpiredQuarantinedShims(
  tenantId = "default",
  limit = 10,
): Promise<{
  checked: number;
  recovered: string[];
  requarantined: string[];
  still_failing: string[];
  errors: string[];
}> {
  const recovered: string[] = [];
  const requarantined: string[] = [];
  const stillFailing: string[] = [];
  const errors: string[] = [];
  let checked = 0;

  const res = await pool.query<{
    shim_version_id: string;
    readiness_status: string | null;
    readiness_report_json: Record<string, unknown> | null;
  }>(
    `SELECT shim_version_id, readiness_status, readiness_report_json
     FROM public.shim_versions
     WHERE tenant_id = $1
       AND status = 'published'
       AND (
         readiness_status = 'quarantined'
         OR COALESCE(readiness_report_json->'tiers'->'free'->>'quarantined', 'false') = 'true'
         OR COALESCE(readiness_report_json->'tiers'->'paid'->>'quarantined', 'false') = 'true'
       )
     ORDER BY readiness_checked_at ASC NULLS FIRST
     LIMIT $2`,
    [tenantId, Math.max(1, Math.min(limit, 50))],
  );

  const nowMs = Date.now();
  for (const row of res.rows) {
    const exp = getExpiredTierQuarantines(row.readiness_report_json, row.readiness_status, nowMs);
    if (exp.expiredTiers.length === 0) continue;
    checked += 1;
    try {
      const report = await verifyAndPersistShimReadiness(tenantId, row.shim_version_id, {
        clearExpiredTiers: true,
        liveQuotaCheck: true,
      });
      if (report.ready) {
        recovered.push(row.shim_version_id);
        continue;
      }
      const det = detectQuotaOrLimitFailure({
        errorCode: report.state,
        message: report.summary,
      });
      if (det.matched) {
        for (const tierKey of exp.expiredTiers) {
          await quarantineShimTier({
            tenantId,
            shimVersionId: row.shim_version_id,
            tier: tierKey,
            taskName: exp.triggerTask ?? "readiness_recheck",
            code: det.code,
            reason: det.reason,
          });
        }
        requarantined.push(row.shim_version_id);
      } else {
        stillFailing.push(row.shim_version_id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const det = detectQuotaOrLimitFailure({ message: msg });
      if (det.matched) {
        for (const tierKey of exp.expiredTiers) {
          await quarantineShimTier({
            tenantId,
            shimVersionId: row.shim_version_id,
            tier: tierKey,
            taskName: exp.triggerTask ?? "readiness_recheck",
            code: det.code,
            reason: det.reason,
          }).catch(() => {});
        }
        requarantined.push(row.shim_version_id);
      } else {
        errors.push(`quarantine_recheck/${row.shim_version_id}: ${msg}`);
        stillFailing.push(row.shim_version_id);
      }
    }
  }

  return {
    checked,
    recovered,
    requarantined,
    still_failing: stillFailing,
    errors,
  };
}
