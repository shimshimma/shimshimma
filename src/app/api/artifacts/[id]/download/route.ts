// app/api/artifacts/[id]/download/route.ts
// Streams stored artifact bytes (MP3, MP4, WebM, PNG, PDF, SVG, JSON) with SHA-256 header.
// Supports `?inline=1` and HTTP Range requests (206 Partial Content) for smooth
// HTML5 `<video>` playback & scrubbing. Serves from Postgres first, S3 backup second.
import { NextResponse } from "next/server";
import { pool } from "@/aws/db";
import { extensionForContentType, getPresignedAssetUrl, isValidStagedS3Key, readAssetFromS3 } from "@/aws/s3";
import { errorResponse } from "@/core/http";
import { createLogger, extractRequestLogContext } from "@/core/logger";
import { isOperatorPasswordAuthEnabled, isRequestOperatorAuthorized } from "@/core/operator-auth";
import { isMcpOAuthEnabled } from "@/mcp/auth";

export const dynamic = "force-dynamic";

function parseRangeHeader(rangeHeader: string | null, totalLength: number): {
  start: number;
  end: number;
} | null {
  if (totalLength <= 0 || !rangeHeader || !rangeHeader.startsWith("bytes=")) return null;
  const spec = rangeHeader.slice(6).split(",")[0]?.trim();
  if (!spec) return null;
  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return null;

  if (!rawStart && rawEnd) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, totalLength - suffix);
    return { start, end: totalLength - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd ? Math.min(Number(rawEnd), totalLength - 1) : totalLength - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalLength) {
    return null;
  }
  return { start, end };
}

const ARTIFACT_ID_RE = /^art_[0-9A-Za-z_-]{6,64}$/;

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const startedAt = Date.now();
  const log = createLogger("artifact.download", extractRequestLogContext(request));
  try {
    const { id } = await context.params;
    if (!id || !ARTIFACT_ID_RE.test(id)) {
      log.warn("artifact.download.invalid_id", { status: 400 });
      return NextResponse.json({ status: "error", error: "Invalid artifact_id" }, { status: 400 });
    }
    if (!isRequestOperatorAuthorized(request, id)) {
      log.warn("artifact.download.unauthorized", { artifact_id: id, status: 401 });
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

    const { rows } = await pool.query<{
      artifact_id: string;
      sha256: string;
      mime_type: string;
      s3_key: string | null;
      s3_backup_key: string | null;
      content_type: string | null;
      data_base64: string | null;
    }>(
      `SELECT a.artifact_id, a.sha256, a.mime_type, a.s3_key, a.s3_backup_key,
              b.content_type, b.data_base64
       FROM public.artifacts a
       LEFT JOIN public.artifact_blobs b ON b.artifact_id = a.artifact_id
       WHERE a.artifact_id = $1 AND a.tenant_id = 'default'`,
      [id],
    );

    const row = rows[0];
    if (!row) {
      log.warn("artifact.download.not_found", { artifact_id: id, status: 404 });
      return NextResponse.json({ status: "error", error: `Artifact not found: ${id}` }, { status: 404 });
    }

    const contentType = row.content_type || row.mime_type || "application/octet-stream";
    const ctLow = contentType.toLowerCase();
    const isActiveContent =
      ctLow.includes("html") || ctLow.includes("javascript") || ctLow.includes("ecmascript");
    const isInlineSvgOrXml = ctLow.includes("svg") || ctLow.includes("xml");
    const ext = extensionForContentType(contentType);
    const url = new URL(request.url);
    const wantsInline = url.searchParams.get("inline") === "1" || url.searchParams.get("inline") === "true";
    const serveInline = wantsInline && !isActiveContent;
    const safeFilename = `${row.artifact_id}.${ext}`.replace(/[^0-9A-Za-z._-]/g, "_");
    const disposition = `${serveInline ? "inline" : "attachment"}; filename="${safeFilename}"`;

    const s3Key =
      row.s3_backup_key || (row.s3_key && isValidStagedS3Key(row.s3_key) ? row.s3_key : null);

    // Redirect S3-backed media directly to a disposition-aware presigned URL so
    // large videos (>6 MB Amplify compute response cap) and HTTP Range scrubbing work.
    if ((!row.data_base64 || !isMcpOAuthEnabled()) && s3Key && !isActiveContent) {
      const presigned = await getPresignedAssetUrl(s3Key, 300, {
        responseContentType: contentType,
        responseContentDisposition: disposition,
      });
      if (presigned) {
        log.info("artifact.download", {
          artifact_id: id,
          mode: "s3_redirect",
          inline: serveInline,
          content_type: contentType,
          status: 302,
          duration_ms: Math.max(0, Date.now() - startedAt),
        });
        return NextResponse.redirect(presigned, {
          status: 302,
          headers: {
            "Cache-Control": "no-store",
            "X-Artifact-Source": "s3_redirect",
          },
        });
      }
    }

    let bytes: Buffer | null = row.data_base64 ? Buffer.from(row.data_base64, "base64") : null;
    let source = "postgres";
    if (!bytes && s3Key) {
      bytes = await readAssetFromS3(s3Key);
      source = "s3_backup";
    }
    if (!bytes) {
      log.warn("artifact.download.missing_bytes", { artifact_id: id, status: 404 });
      return NextResponse.json({ status: "error", error: `Artifact content unavailable: ${id}` }, { status: 404 });
    }

    const etag = `"sha256:${row.sha256}"`;
    const rangeHeader = request.headers.get("range");
    const ifNoneMatch = request.headers.get("if-none-match");
    if (
      !rangeHeader &&
      ifNoneMatch &&
      ifNoneMatch
        .split(",")
        .map((v) => v.trim())
        .some((v) => v === "*" || v === etag)
    ) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const baseHeaders: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Disposition": disposition,
      "Accept-Ranges": "bytes",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "X-Content-Sha256": row.sha256,
      "X-Artifact-Source": source,
      "Cache-Control": "private, max-age=3600",
    };
    if (serveInline && isInlineSvgOrXml) {
      baseHeaders["Content-Security-Policy"] =
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";
    }

    if (rangeHeader) {
      const range = parseRangeHeader(rangeHeader, bytes.length);
      if (!range) {
        return new NextResponse(null, {
          status: 416,
          headers: {
            "Content-Range": `bytes */${bytes.length}`,
            "Accept-Ranges": "bytes",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      const chunk = bytes.subarray(range.start, range.end + 1);
      log.info("artifact.download", {
        artifact_id: id,
        mode: source,
        inline: serveInline,
        content_type: contentType,
        bytes: chunk.length,
        status: 206,
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
      return new NextResponse(new Uint8Array(chunk), {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${range.start}-${range.end}/${bytes.length}`,
          "Content-Length": String(chunk.length),
        },
      });
    }

    log.info("artifact.download", {
      artifact_id: id,
      mode: source,
      inline: serveInline,
      content_type: contentType,
      bytes: bytes.length,
      status: 200,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(bytes.length),
      },
    });
  } catch (err) {
    log.error("artifact.download.error", err, { duration_ms: Math.max(0, Date.now() - startedAt) });
    return errorResponse(err);
  }
}
