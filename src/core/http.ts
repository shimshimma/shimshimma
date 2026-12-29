// lib/http.ts
// Maps typed domain errors to consistent JSON HTTP error responses.
import { NextResponse } from "next/server";
import { recordSystemError } from "@/core/error-log";
import { sanitizeErrorMessage } from "@/core/net-guard";
import { BudgetExceededError } from "@/core/spend-guard";

export function errorResponse(err: unknown): NextResponse {
  if (err instanceof BudgetExceededError) {
    return NextResponse.json(
      { status: "error", error: sanitizeErrorMessage(err.message) },
      { status: err.httpStatus, headers: { "Cache-Control": "no-store" } },
    );
  }

  const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
  const maybeStatus =
    typeof err === "object" && err !== null && "httpStatus" in err && typeof err.httpStatus === "number"
      ? err.httpStatus
      : 500;

  if (maybeStatus >= 500) {
    recordSystemError({
      severity: "error",
      category: "system",
      code: `HTTP_${maybeStatus}`,
      message,
      http_status: maybeStatus,
    });
  }

  const publicMessage =
    maybeStatus >= 500 && process.env.NODE_ENV === "production"
      ? "Internal server error"
      : message;

  return NextResponse.json(
    { status: "error", error: publicMessage },
    { status: maybeStatus, headers: { "Cache-Control": "no-store" } },
  );
}
