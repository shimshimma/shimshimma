// src/app/api/cron/cleanup/route.ts
// Scheduled run/artifact cleanup endpoint for AWS EventBridge Scheduler (e.g. rate(3 days)).
// Authenticated via CRON_SECRET (Authorization: Bearer <CRON_SECRET> or x-cron-secret).
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cleanupExpiredRuns, getConfiguredRunRetentionDays } from "@/core/housekeeping";
import { errorResponse } from "@/core/http";
import { createLogger, extractRequestLogContext } from "@/core/logger";

export const dynamic = "force-dynamic";

function timingSafeMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf-8");
  const bb = Buffer.from(b, "utf-8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAuthorizedCronRequest(request: Request): { ok: boolean; reason?: string } {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) {
    return { ok: false, reason: "CRON_SECRET is not configured on this server." };
  }
  const auth = request.headers.get("authorization")?.trim() ?? "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const headerSecret = request.headers.get("x-cron-secret")?.trim() ?? "";
  const provided = bearer || headerSecret;
  if (!provided || !timingSafeMatch(provided, expected)) {
    return { ok: false, reason: "Invalid or missing cron secret." };
  }
  return { ok: true };
}

function isValidRetentionDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 365;
}

export async function POST(request: Request) {
  const log = createLogger("cron.cleanup", extractRequestLogContext(request));
  try {
    const auth = isAuthorizedCronRequest(request);
    if (!auth.ok) {
      const notConfigured = Boolean(auth.reason?.includes("not configured"));
      log.warn("cron.cleanup.rejected", {
        reason: notConfigured ? "not_configured" : "unauthorized",
        status: notConfigured ? 503 : 401,
      });
      return NextResponse.json(
        { ok: false, error: auth.reason },
        { status: notConfigured ? 503 : 401, headers: { "Cache-Control": "no-store" } },
      );
    }

    const url = new URL(request.url);
    const rawQueryDays = url.searchParams.get("days");
    const hasQueryDays = rawQueryDays !== null && rawQueryDays.trim() !== "";
    let hasBodyDays = false;
    let bodyDays: unknown = undefined;
    try {
      const body = (await request.json()) as Record<string, unknown>;
      if (body && typeof body === "object" && body.days !== undefined) {
        hasBodyDays = true;
        bodyDays = body.days;
      }
    } catch {
      // Empty body is fine
    }

    let retentionDays: number;
    if (hasBodyDays) {
      if (!isValidRetentionDays(bodyDays)) {
        return NextResponse.json(
          { ok: false, error: "days must be an integer between 1 and 365." },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      retentionDays = bodyDays;
    } else if (hasQueryDays) {
      const parsed = Number(rawQueryDays);
      if (!isValidRetentionDays(parsed)) {
        return NextResponse.json(
          { ok: false, error: "days must be an integer between 1 and 365." },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      retentionDays = parsed;
    } else {
      retentionDays = getConfiguredRunRetentionDays() ?? 3;
    }

    const summary = await cleanupExpiredRuns({
      tenantId: "default",
      retentionDays,
    });
    log.info("cron.cleanup.complete", {
      retention_days: summary.retention_days,
      deleted_jobs: summary.deleted_jobs,
      deleted_artifacts: summary.deleted_artifacts,
      deleted_s3_objects: summary.deleted_s3_objects,
    });

    return NextResponse.json(
      { ok: true, ...summary },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
