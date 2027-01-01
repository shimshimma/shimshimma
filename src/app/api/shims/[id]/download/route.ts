// app/api/shims/[id]/download/route.ts
// Exports an installed shim (manifest + JS entrypoint + README) as a downloadable .zip archive.
// Never includes environment secret values — only the shim's manifest and source code.
import { NextResponse } from "next/server";
import { errorResponse } from "@/core/http";
import { isOperatorPasswordAuthEnabled, isRequestOperatorAuthorized } from "@/core/operator-auth";
import { verifyMcpBearerRequest } from "@/mcp/auth";
import { hasMinimumRole } from "@/mcp/policy";
import { loadInstalledShims } from "@/runtime/store";
import { buildShimExportZip } from "@/runtime/zip";

export const dynamic = "force-dynamic";

const SAFE_SHIM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@/-]{0,120}$/;

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    let authorized = isRequestOperatorAuthorized(request);
    if (!authorized && request.headers.get("authorization")?.trim().toLowerCase().startsWith("bearer ")) {
      const bearer = await verifyMcpBearerRequest(request);
      if (bearer.ok && hasMinimumRole(bearer.principal.roles, "admin")) {
        authorized = true;
      }
    }
    if (!authorized) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      };
      if (isOperatorPasswordAuthEnabled()) {
        headers["WWW-Authenticate"] = 'Basic realm="ShimShimma", charset="UTF-8"';
      }
      return new NextResponse(
        JSON.stringify({ status: "error", error: "Authentication required" }),
        { status: 401, headers },
      );
    }

    const { id: rawId } = await context.params;
    let decodedId = rawId;
    try {
      decodedId = decodeURIComponent(rawId);
    } catch {
      return NextResponse.json({ status: "error", error: "Invalid shim identifier" }, { status: 400 });
    }
    const target = decodedId.trim();
    if (!target || target.includes("..") || !SAFE_SHIM_ID_RE.test(target)) {
      return NextResponse.json({ status: "error", error: "Invalid shim identifier" }, { status: 400 });
    }

    const allShims = await loadInstalledShims({ includeUnpublished: true });
    const shim =
      allShims.find((s) => s.shim_version_id === target) ??
      allShims.find((s) => s.shim_name === target) ??
      null;

    if (!shim) {
      return NextResponse.json({ status: "error", error: `Shim not found: ${target}` }, { status: 404 });
    }

    const { filename, bytes } = buildShimExportZip({
      shimVersionId: shim.shim_version_id,
      shimName: shim.shim_name,
      version: shim.version,
      runtime: shim.runtime,
      manifest: shim.manifest_json,
      entrypoint: shim.entrypoint,
      sourceCode: shim.source_code,
    });

    const safeFilename = filename.replace(/[^0-9A-Za-z._-]/g, "_");
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${safeFilename}"`,
        "Content-Length": String(bytes.length),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
        "X-Shim-Version-Id": shim.shim_version_id,
        "X-Shim-Sha256": shim.sha256,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
