// src/app/api/lab/download/route.ts
// Exports a disk-backed shim from shims/<slug>/ as a portable v2.0 .zip package
// when SHIMSHIMMA_LAB_MODE is enabled (defaults ON in AI Studio, OFF in Amplify).
import { NextResponse } from "next/server";
import { LAB_SLUG_RE, buildLabShimZipFromDisk } from "@/aistudio/lab";
import { isShimLabMode } from "@/core/app-config";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!isShimLabMode()) {
    return NextResponse.json(
      { ok: false, error: "Shim Lab mode is disabled." },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  const url = new URL(request.url);
  const slug = (url.searchParams.get("shim") ?? "").trim().toLowerCase();
  if (!slug || !LAB_SLUG_RE.test(slug)) {
    return NextResponse.json(
      { ok: false, error: "Invalid or missing shim query parameter." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const { filename, bytes, shimVersionId } = buildLabShimZipFromDisk(slug);
    const safeFilename = filename.replace(/[^0-9A-Za-z._-]/g, "_");
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${safeFilename}"`,
        "Content-Length": String(bytes.length),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
        "X-Shim-Version-Id": shimVersionId,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to package shim ZIP." },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
}
