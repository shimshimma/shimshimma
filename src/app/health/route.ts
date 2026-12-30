// app/health/route.ts
import { NextResponse } from "next/server";
import { getRuntimeMode, isAiStudioMode, isShimLabMode } from "@/core/app-config";
import { isUsingAiStudioStore, pool } from "@/aws/db";
import { getRecentErrors } from "@/core/error-log";
import { maybeRunHousekeeping } from "@/core/housekeeping";
import { isMcpOAuthEnabled, isMcpOpenAccessEnabled } from "@/mcp/auth";
import { isRequestOperatorAuthorized } from "@/core/operator-auth";
import { parseShimTiers } from "@/runtime/tiers";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const started = Date.now();
  const authorized = isRequestOperatorAuthorized(request);
  const runtimeMode = getRuntimeMode();
  const labMode = isShimLabMode();
  const modeLabel = isAiStudioMode() ? "aistudio" : "amplify_self_contained";
  const storage = isUsingAiStudioStore() ? "firestore_aistudio" : "postgres";
  const oauthEnabled = isMcpOAuthEnabled();
  const oauthOpenAccess = isMcpOpenAccessEnabled();
  try {
    await pool.query("SELECT 1");
    void maybeRunHousekeeping(60);

    if (!authorized) {
      return NextResponse.json(
        {
          status: "ok",
          mode: modeLabel,
          runtime_mode: runtimeMode,
          lab_mode: labMode,
          storage,
          oauth_enabled: oauthEnabled,
          oauth_open_access: oauthOpenAccess,
          db_latency_ms: Date.now() - started,
          timestamp: new Date().toISOString(),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const recent = getRecentErrors(5);
    const quarantinedShims: Array<{
      shim: string;
      readiness_status: string;
      quarantined_tiers: Array<"free" | "paid">;
    }> = [];
    try {
      const qRes = await pool.query<{
        shim_version_id: string;
        shim_name: string;
        readiness_status: string | null;
        readiness_report_json: Record<string, unknown> | null;
      }>(
        `SELECT shim_version_id, shim_name, readiness_status, readiness_report_json
         FROM public.shim_versions
         WHERE tenant_id = 'default'
           AND status = 'published'
           AND (
             readiness_status = 'quarantined'
             OR COALESCE(readiness_report_json->'tiers'->'free'->>'quarantined', 'false') = 'true'
             OR COALESCE(readiness_report_json->'tiers'->'paid'->>'quarantined', 'false') = 'true'
           )`,
      );
      for (const row of qRes.rows) {
        const tiers = parseShimTiers(row.shim_name, row.readiness_status, row.readiness_report_json);
        const qt: Array<"free" | "paid"> = [];
        if (tiers.free.quarantined) qt.push("free");
        if (tiers.paid.quarantined) qt.push("paid");
        if (qt.length > 0 || row.readiness_status === "quarantined") {
          quarantinedShims.push({
            shim: row.shim_version_id,
            readiness_status: row.readiness_status ?? "quarantined",
            quarantined_tiers: qt,
          });
        }
      }
    } catch {
      // Ignore optional quarantine summary errors on /health
    }

    return NextResponse.json(
      {
        status: "ok",
        mode: modeLabel,
        runtime_mode: runtimeMode,
        lab_mode: labMode,
        storage,
        oauth_enabled: oauthEnabled,
        oauth_open_access: oauthOpenAccess,
        db_latency_ms: Date.now() - started,
        quarantined_shims: quarantinedShims,
        recent_errors: {
          count: recent.length,
          items: recent,
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return NextResponse.json(
      {
        status: "degraded",
        error: authorized ? (err instanceof Error ? err.message : String(err)) : "Service unavailable",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
