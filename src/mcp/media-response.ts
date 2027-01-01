// src/mcp/media-response.ts
// Multi-artifact, MIME-aware MCP 2025-06-18 content block builder.
// Properly handles images, SVGs, audio, video, interactive Three.js / HTML,
// JS/Python/JSON/Markdown code artifacts, 3D models (glTF/GLB/STL), and PDFs
// across single- and multi-output shims with per-item and total response budgets.
import { pool } from "@/aws/db";
import { getPresignedAssetUrl, isS3BackupConfigured } from "@/aws/s3";
import { detectThreeJsHtml, normalizeMime, prepareHtmlForExternalMcpClient } from "@/core/media";

export const MCP_INLINE_MEDIA_MAX_BYTES = 1024 * 1024; // 1 MiB per binary media item (image/audio/video)
export const MCP_INLINE_TEXT_RESOURCE_MAX_BYTES = 512 * 1024; // 512 KiB per inline text/code/HTML/SVG resource
export const MCP_TOTAL_INLINE_BUDGET_BYTES = 2 * 1024 * 1024; // 2 MiB total inline payload per tool response
export const MCP_MAX_ARTIFACT_BLOCKS = 12;

export interface McpContentAnnotations {
  audience?: Array<"user" | "assistant">;
  priority?: number;
}

export type McpContentBlock =
  | { type: "text"; text: string; annotations?: McpContentAnnotations }
  | { type: "image" | "audio"; data: string; mimeType: string; annotations?: McpContentAnnotations }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      mimeType: string;
      description: string;
      size?: number;
      annotations?: McpContentAnnotations;
    }
  | {
      type: "resource";
      resource:
        | { uri: string; mimeType: string; text: string }
        | { uri: string; mimeType: string; blob: string };
      annotations?: McpContentAnnotations;
    };

export interface ArtifactCandidate {
  artifactId: string;
  name?: string | null;
  mimeType?: string | null;
  downloadUrl?: string | null;
  s3DownloadUrl?: string | null;
  s3BackupKey?: string | null;
}

export interface LoadedArtifactBlob {
  artifact_id: string;
  mime_type: string;
  byte_size: number;
  s3_key?: string | null;
  s3_backup_key?: string | null;
  data_base64: string | null;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/webm": ".weba",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "text/html": ".html",
  "application/xhtml+xml": ".html",
  "text/javascript": ".mjs",
  "application/javascript": ".mjs",
  "application/ecmascript": ".mjs",
  "text/css": ".css",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/plain": ".txt",
  "text/x-python": ".py",
  "application/json": ".json",
  "application/ld+json": ".json",
  "application/xml": ".xml",
  "text/xml": ".xml",
  "application/pdf": ".pdf",
  "model/gltf-binary": ".glb",
  "model/gltf+json": ".gltf",
  "model/stl": ".stl",
  "application/zip": ".zip",
};

export function extensionForMime(mimeType: string): string {
  const m = normalizeMime(mimeType);
  if (MIME_TO_EXT[m]) return MIME_TO_EXT[m];
  if (m.startsWith("image/")) return `.${m.slice(6).replace(/[^a-z0-9]/g, "") || "png"}`;
  if (m.startsWith("audio/")) return `.${m.slice(6).replace(/[^a-z0-9]/g, "") || "mp3"}`;
  if (m.startsWith("video/")) return `.${m.slice(6).replace(/[^a-z0-9]/g, "") || "mp4"}`;
  if (m.startsWith("text/")) return ".txt";
  return ".bin";
}

export function resolveArtifactFilename(
  artifactId: string,
  mimeType: string,
  explicitName?: string | null,
  s3Key?: string | null,
): string {
  const cleanName = explicitName?.trim();
  if (cleanName && !cleanName.includes("/") && !cleanName.includes("\\")) {
    return cleanName;
  }
  if (s3Key) {
    const base = s3Key.split("/").pop()?.trim() ?? "";
    // Strip leading artifact_id_ prefix if present (e.g. art_01XYZ_model.html -> model.html)
    const stripped = base.replace(/^art_[0-9A-Za-z_-]+_/, "");
    if (stripped && stripped.includes(".")) return stripped;
    if (base && base.includes(".")) return base;
  }
  return `${artifactId}${extensionForMime(mimeType)}`;
}

export function isInlineTextResourceMime(mimeType: string): boolean {
  const m = normalizeMime(mimeType);
  return (
    m === "text/html" ||
    m === "application/xhtml+xml" ||
    m === "image/svg+xml" ||
    m === "text/javascript" ||
    m === "application/javascript" ||
    m === "application/ecmascript" ||
    m === "text/css" ||
    m === "text/markdown" ||
    m === "text/csv" ||
    m === "text/plain" ||
    m === "text/x-python" ||
    m === "application/json" ||
    m === "application/ld+json" ||
    m === "application/xml" ||
    m === "text/xml" ||
    m === "application/yaml" ||
    m === "application/x-yaml" ||
    m === "model/gltf+json"
  );
}

function isRasterImageMime(mimeType: string): boolean {
  const m = normalizeMime(mimeType);
  return m.startsWith("image/") && m !== "image/svg+xml";
}

function extractArtIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.match(/\/api\/artifacts\/(art_[0-9A-Za-z_-]+)\/download/);
  return m?.[1] ?? null;
}

function makeDownloadUrl(origin: string, artifactId: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const path = `/api/artifacts/${encodeURIComponent(artifactId)}/download`;
  return cleanOrigin ? `${cleanOrigin}${path}` : path;
}

/**
 * Extracts ALL unique artifact references from any MCP tool response payload,
 * supporting single-artifact responses (polly, playwright, youtube),
 * multi-artifact arrays (claymation, dynamic JS/Python shims, get_result),
 * and nested `result.outputs` / `result.artifacts` shapes.
 */
export function extractArtifactCandidatesFromPayload(
  payload: Record<string, unknown>,
  origin: string,
): ArtifactCandidate[] {
  const byId = new Map<string, ArtifactCandidate>();

  const register = (raw: Partial<ArtifactCandidate> & { artifactId?: string | null }) => {
    const id =
      raw.artifactId && raw.artifactId.startsWith("art_")
        ? raw.artifactId
        : extractArtIdFromUrl(raw.downloadUrl);
    if (!id) return;
    const prev = byId.get(id);
    const dlUrl =
      raw.downloadUrl?.startsWith("http")
        ? raw.downloadUrl
        : prev?.downloadUrl ?? makeDownloadUrl(origin, id);
    byId.set(id, {
      artifactId: id,
      name: raw.name ?? prev?.name ?? null,
      mimeType: raw.mimeType ?? prev?.mimeType ?? null,
      downloadUrl: dlUrl,
      s3DownloadUrl: raw.s3DownloadUrl ?? prev?.s3DownloadUrl ?? null,
      s3BackupKey: raw.s3BackupKey ?? prev?.s3BackupKey ?? null,
    });
  };

  const inspectArray = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const id =
        typeof obj.artifact_id === "string"
          ? obj.artifact_id
          : extractArtIdFromUrl(typeof obj.download_url === "string" ? obj.download_url : null);
      if (!id) continue;
      register({
        artifactId: id,
        name: typeof obj.name === "string" ? obj.name : null,
        mimeType: typeof obj.mime_type === "string" ? obj.mime_type : null,
        downloadUrl: typeof obj.download_url === "string" ? obj.download_url : null,
        s3DownloadUrl:
          typeof obj.s3_download_url === "string"
            ? obj.s3_download_url
            : typeof obj.presigned_url === "string"
              ? obj.presigned_url
              : null,
        s3BackupKey: typeof obj.s3_backup_key === "string" ? obj.s3_backup_key : null,
      });
    }
  };

  // 1. Top-level artifacts / outputs arrays
  inspectArray(payload.artifacts);
  inspectArray(payload.outputs);

  // 2. Nested result object (submit_task / step_run)
  const result =
    payload.result && typeof payload.result === "object" && !Array.isArray(payload.result)
      ? (payload.result as Record<string, unknown>)
      : null;
  if (result) {
    inspectArray(result.artifacts);
    inspectArray(result.outputs);
    const resArtId =
      typeof result.artifact_id === "string"
        ? result.artifact_id
        : extractArtIdFromUrl(typeof result.download_url === "string" ? result.download_url : null);
    if (resArtId) {
      register({
        artifactId: resArtId,
        name: typeof result.name === "string" ? result.name : null,
        mimeType: typeof result.mime_type === "string" ? result.mime_type : null,
        downloadUrl:
          typeof payload.download_url === "string"
            ? payload.download_url
            : typeof result.download_url === "string"
              ? result.download_url
              : null,
        s3DownloadUrl:
          typeof payload.s3_download_url === "string"
            ? payload.s3_download_url
            : typeof result.s3_download_url === "string"
              ? result.s3_download_url
              : typeof result.presigned_url === "string"
                ? result.presigned_url
                : null,
        s3BackupKey: typeof result.s3_backup_key === "string" ? result.s3_backup_key : null,
      });
    }
  }

  // 3. Top-level single artifact_id / download_url fallback
  const topArtId =
    typeof payload.artifact_id === "string"
      ? payload.artifact_id
      : extractArtIdFromUrl(typeof payload.download_url === "string" ? payload.download_url : null);
  if (topArtId) {
    register({
      artifactId: topArtId,
      downloadUrl: typeof payload.download_url === "string" ? payload.download_url : null,
      s3DownloadUrl: typeof payload.s3_download_url === "string" ? payload.s3_download_url : null,
    });
  }

  return Array.from(byId.values()).slice(0, MCP_MAX_ARTIFACT_BLOCKS);
}

/**
 * Pure block builder (easy to unit-test without DB): converts loaded artifacts
 * into standards-compliant MCP 2025-06-18 content blocks while respecting per-item
 * and total inline byte budgets.
 */
export function buildMcpMediaBlocks(
  items: Array<{
    candidate: ArtifactCandidate;
    blob: LoadedArtifactBlob;
    resolvedUrl: string | null;
  }>,
  opts?: {
    maxBinaryBytes?: number;
    maxTextBytes?: number;
    totalBudgetBytes?: number;
    origin?: string;
  },
): McpContentBlock[] {
  const maxBinaryBytes = opts?.maxBinaryBytes ?? MCP_INLINE_MEDIA_MAX_BYTES;
  const maxTextBytes = opts?.maxTextBytes ?? MCP_INLINE_TEXT_RESOURCE_MAX_BYTES;
  const totalBudgetBytes = opts?.totalBudgetBytes ?? MCP_TOTAL_INLINE_BUDGET_BYTES;

  const mimeRank = (mime: string): number => {
    const m = normalizeMime(mime);
    if (m === "text/html" || m === "application/xhtml+xml") return 0;
    if (m.startsWith("video/")) return 1;
    if (m.startsWith("image/") && m !== "image/svg+xml") return 2;
    if (m.startsWith("audio/")) return 3;
    if (m === "image/svg+xml") return 4;
    if (m === "text/markdown" || m === "text/x-markdown") return 5;
    if (m === "application/pdf" || m.startsWith("model/")) return 6;
    if (m === "application/json" || m === "application/ld+json") return 8;
    return 7;
  };
  const ordered = [...items].sort(
    (a, b) =>
      mimeRank(a.blob.mime_type || a.candidate.mimeType || "") -
      mimeRank(b.blob.mime_type || b.candidate.mimeType || ""),
  );

  const blocks: McpContentBlock[] = [];
  let usedInlineBytes = 0;

  for (const { candidate, blob, resolvedUrl } of ordered) {
    const mime = normalizeMime(blob.mime_type || candidate.mimeType || "application/octet-stream");
    const size = Number.isFinite(blob.byte_size) ? blob.byte_size : 0;
    const filename = resolveArtifactFilename(
      blob.artifact_id,
      mime,
      candidate.name,
      blob.s3_key ?? blob.s3_backup_key ?? candidate.s3BackupKey,
    );
    const uri = resolvedUrl || `shimshimma://artifact/${encodeURIComponent(blob.artifact_id)}/${encodeURIComponent(filename)}`;
    const hasLink = Boolean(resolvedUrl);

    const isSecondaryJson = mime === "application/json" || mime === "application/ld+json";
    const annotations: McpContentAnnotations = isSecondaryJson
      ? { audience: ["assistant"], priority: 0.5 }
      : { audience: ["user", "assistant"], priority: 0.9 };

    const makeLink = (extraDesc?: string): McpContentBlock | null => {
      if (!resolvedUrl) return null;
      return {
        type: "resource_link",
        uri: resolvedUrl,
        name: filename,
        mimeType: mime,
        size,
        annotations,
        description: extraDesc
          ? `${extraDesc} (${mime}, ${size} bytes)`
          : `Download or open ${filename} (${mime}, ${size} bytes)`,
      };
    };

    // 1. Raster images (PNG/JPEG/WebP/GIF) -> native MCP image block if within budget
    if (isRasterImageMime(mime)) {
      if (blob.data_base64 && size <= maxBinaryBytes && usedInlineBytes + size <= totalBudgetBytes) {
        blocks.push({ type: "image", data: blob.data_base64, mimeType: mime, annotations });
        usedInlineBytes += size;
      } else {
        const link = makeLink(`Image artifact ${filename}`);
        if (link) blocks.push(link);
      }
      continue;
    }

    // 2. Audio (MP3/WAV/OGG/M4A) -> native MCP audio block if within budget
    if (mime.startsWith("audio/")) {
      if (blob.data_base64 && size <= maxBinaryBytes && usedInlineBytes + size <= totalBudgetBytes) {
        blocks.push({ type: "audio", data: blob.data_base64, mimeType: mime, annotations });
        usedInlineBytes += size;
      } else {
        const link = makeLink(`Audio artifact ${filename}`);
        if (link) blocks.push(link);
      }
      continue;
    }

    // 3. Video (MP4/WebM/MOV) -> ALWAYS include a clean resource_link with real filename + direct URL,
    //    plus an embedded binary resource when <= 1 MiB and within total budget so both link-based
    //    and inline-blob MCP clients work seamlessly.
    if (mime.startsWith("video/")) {
      const link = makeLink(`Video artifact ${filename}`);
      if (link) blocks.push(link);
      if (blob.data_base64 && size <= maxBinaryBytes && usedInlineBytes + size <= totalBudgetBytes) {
        blocks.push({
          type: "resource",
          resource: { uri, mimeType: mime, blob: blob.data_base64 },
          annotations,
        });
        usedInlineBytes += size;
      }
      continue;
    }

    // 4. Text / HTML / Three.js / SVG / JS / Python / JSON / glTF-JSON -> embedded MCP text resource
    //    so chat clients (Claude Artifacts, Gemini Canvas, etc.) can directly read, run, or render the code!
    if (isInlineTextResourceMime(mime)) {
      if (blob.data_base64 && size <= maxTextBytes && usedInlineBytes + size <= totalBudgetBytes) {
        const rawText = Buffer.from(blob.data_base64, "base64").toString("utf-8");
        const isHtml = mime === "text/html" || mime === "application/xhtml+xml";
        const isThreeJs = isHtml && detectThreeJsHtml(rawText);
        const text = isHtml && opts?.origin ? prepareHtmlForExternalMcpClient(rawText, opts.origin) : rawText;
        if (hasLink && isThreeJs) {
          const link = makeLink(`Interactive Three.js 3D viewer (${filename})`);
          if (link) blocks.push(link);
        }
        blocks.push({
          type: "resource",
          resource: { uri, mimeType: mime, text },
          annotations,
        });
        usedInlineBytes += size;
      } else {
        const link = makeLink(`Code/document artifact ${filename}`);
        if (link) blocks.push(link);
      }
      continue;
    }

    // 5. Binary documents, 3D meshes (GLB/STL), PDFs, archives -> resource_link (plus inline blob if small)
    const link = makeLink(`File artifact ${filename}`);
    if (link) blocks.push(link);
    if (
      blob.data_base64 &&
      size <= maxTextBytes &&
      usedInlineBytes + size <= totalBudgetBytes &&
      (mime === "application/pdf" || mime.startsWith("model/"))
    ) {
      blocks.push({
        type: "resource",
        resource: { uri, mimeType: mime, blob: blob.data_base64 },
      });
      usedInlineBytes += size;
    }
  }

  return blocks;
}

export async function buildToolOkWithArtifacts(
  payload: Record<string, unknown>,
  tenantId: string,
  origin: string,
  extraCandidates: ArtifactCandidate[] = [],
): Promise<{ content: McpContentBlock[]; isError: false }> {
  const baseText: McpContentBlock = {
    type: "text",
    text: JSON.stringify(payload, null, 2),
  };

  const candidates = extractArtifactCandidatesFromPayload(payload, origin);
  const seen = new Set(candidates.map((c) => c.artifactId));
  for (const extra of extraCandidates) {
    if (extra.artifactId && extra.artifactId.startsWith("art_") && !seen.has(extra.artifactId)) {
      candidates.push(extra);
      seen.add(extra.artifactId);
    }
  }
  const bounded = candidates.slice(0, MCP_MAX_ARTIFACT_BLOCKS);
  if (bounded.length === 0) {
    return { content: [baseText], isError: false };
  }

  try {
    const ids = bounded.map((c) => c.artifactId);
    const { rows } = await pool.query<{
      artifact_id: string;
      mime_type: string;
      byte_size: string;
      s3_key?: string | null;
      s3_backup_key?: string | null;
      data_base64: string | null;
    }>(
      `SELECT a.artifact_id, a.mime_type, a.byte_size::text, a.s3_key, a.s3_backup_key,
              CASE WHEN a.byte_size <= $3 THEN b.data_base64 ELSE NULL END AS data_base64
       FROM public.artifacts a
       LEFT JOIN public.artifact_blobs b ON b.artifact_id = a.artifact_id AND b.tenant_id = a.tenant_id
       WHERE a.artifact_id = ANY($1::text[]) AND a.tenant_id = $2`,
      [ids, tenantId, MCP_INLINE_MEDIA_MAX_BYTES],
    );

    const rowMap = new Map(rows.map((r) => [r.artifact_id, r]));
    const s3Enabled = isS3BackupConfigured();
    const prepared: Array<{
      candidate: ArtifactCandidate;
      blob: LoadedArtifactBlob;
      resolvedUrl: string | null;
    }> = [];

    for (const candidate of bounded) {
      const row = rowMap.get(candidate.artifactId);
      if (!row) continue;

      let resolvedUrl = candidate.s3DownloadUrl ?? null;
      if (!resolvedUrl && s3Enabled) {
        const key = row.s3_backup_key || candidate.s3BackupKey || null;
        if (key) {
          resolvedUrl = await getPresignedAssetUrl(key, 3600).catch(() => null);
        }
      }
      if (!resolvedUrl) {
        resolvedUrl = candidate.downloadUrl || makeDownloadUrl(origin, candidate.artifactId);
      }

      prepared.push({
        candidate,
        blob: {
          artifact_id: row.artifact_id,
          mime_type: row.mime_type,
          byte_size: Number(row.byte_size),
          s3_key: row.s3_key ?? null,
          s3_backup_key: row.s3_backup_key ?? null,
          data_base64: row.data_base64 ?? null,
        },
        resolvedUrl,
      });
    }

    const mediaBlocks = buildMcpMediaBlocks(prepared, { origin });
    return {
      content: [baseText, ...mediaBlocks],
      isError: false,
    };
  } catch {
    return { content: [baseText], isError: false };
  }
}
