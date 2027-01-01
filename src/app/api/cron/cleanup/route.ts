// src/app/api/cron/cleanup/route.ts
// Scheduled run/artifact cleanup endpoint for AWS EventBridge Scheduler (e.g. rate(3 days)).
// Authenticated via CRON_SECRET (Authorization: Bearer <CRON_SECRET> or x-cron-secret).
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cleanupExpiredRuns, getConfiguredRunRetentionDays } from "@/core/housekeeping";
import { errorResponse } from "@/core/http";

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

export async function POST(request: Request) {
  try {
    const auth = isAuthorizedCronRequest(request);
    if (!auth.ok) {
      return NextResponse.json(
        { ok: false, error: auth.reason },
        { status: auth.reason?.includes("not configured") ? 503 : 401, headers: { "Cache-Control": "no-store" } },
      );
    }

    const url = new URL(request.url);
    const queryDays = Number(url.searchParams.get("days") ?? "");
    let bodyDays = Number.NaN;
    try {
      const body = (await request.json()) as Record<string, unknown>;
      if (typeof body?.days === "number") bodyDays = body.days;
    } catch {
      // Empty body is fine
    }

    const retentionDays = Number.isFinite(bodyDays) && bodyDays > 0
      ? bodyDays
      : Number.isFinite(queryDays) && queryDays > 0
        ? queryDays
        : (getConfiguredRunRetentionDays() ?? 3);

    const summary = await cleanupExpiredRuns({
      tenantId: "default",
      retentionDays,
    });

    return NextResponse.json(
      { ok: true, ...summary },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
