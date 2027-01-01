// lib/backup-store.ts
// Backs up task records (jobs) and asset metadata + binary files (e.g. Polly MP3s)
// to Amazon S3 via Amplify Gen 3's first-party S3 integration (BUCKET_NAME/BUCKET_REGION).
import { DeleteObjectCommand,
  GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ulid } from "ulid";
import { logDebug, logError, logInfo } from "@/core/logger";

function bucketName(): string {
  return process.env.BUCKET_NAME || process.env.S3_BUCKET || "";
}

function bucketRegion(): string {
  return process.env.BUCKET_REGION || process.env.AWS_REGION || "us-east-1";
}

export function isS3BackupConfigured(): boolean {
  return Boolean(bucketName());
}

function s3Client(): S3Client {
  return new S3Client({ region: bucketRegion() });
}

export async function backupTaskToS3(jobId: string, snapshot: Record<string, unknown>): Promise<string | null> {
  const bucket = bucketName();
  if (!bucket) return null;

  const key = `backups/tasks/${jobId}.json`;
  const startedAt = Date.now();
  const body = Buffer.from(JSON.stringify({ ...snapshot, backed_up_at: new Date().toISOString() }, null, 2), "utf-8");
  try {
    await s3Client().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: "application/json",
      }),
    );
    logDebug("s3.put", { component: "s3", kind: "task_backup", key, bytes: body.length, duration_ms: Math.max(0, Date.now() - startedAt) });
    return key;
  } catch (err) {
    logError("s3.put.failed", err, { component: "s3", kind: "task_backup", key, duration_ms: Math.max(0, Date.now() - startedAt) });
    throw err;
  }
}

export function extensionForContentType(contentType: string): string {
  const ct = contentType.toLowerCase();
  if (ct.includes("mpeg") || ct.includes("mp3")) return "mp3";
  if (ct.includes("video/mp4") || ct.includes("mp4")) return "mp4";
  if (ct.includes("video/webm") || ct.includes("webm")) return "webm";
  if (ct.includes("quicktime") || ct.includes("mov")) return "mov";
  if (ct.includes("matroska") || ct.includes("mkv")) return "mkv";
  if (ct.includes("image/gif") || ct.includes("gif")) return "gif";
  if (ct.includes("svg+xml") || ct.includes("image/svg")) return "svg";
  if (ct.includes("text/x-python") || ct.includes("python")) return "py";
  if (ct.includes("png")) return "png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  if (ct.includes("webp")) return "webp";
  if (ct.includes("json")) return "json";
  if (ct.includes("markdown")) return "md";
  if (ct.includes("pdf")) return "pdf";
  if (ct.includes("yaml") || ct.includes("yml")) return "yaml";
  if (ct.includes("text/html")) return "html";
  if (ct.includes("javascript") || ct.includes("ecmascript")) return "mjs";
  if (ct.includes("text/")) return "txt";
  return "bin";
}

export async function backupAssetToS3(args: {
  artifactId: string;
  meta: Record<string, unknown>;
  bytes: Buffer;
  contentType: string;
}): Promise<string | null> {
  const bucket = bucketName();
  if (!bucket) return null;

  const ext = extensionForContentType(args.contentType);
  const binKey = `backups/assets/${args.artifactId}.${ext}`;
  const metaKey = `backups/assets/${args.artifactId}.json`;
  const client = s3Client();
  const startedAt = Date.now();

  try {
    await Promise.all([
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: binKey,
          Body: args.bytes,
          ContentType: args.contentType || "application/octet-stream",
        }),
      ),
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: metaKey,
          Body: Buffer.from(
            JSON.stringify(
              { ...args.meta, s3_backup_key: binKey, backed_up_at: new Date().toISOString() },
              null,
              2,
            ),
            "utf-8",
          ),
          ContentType: "application/json",
        }),
      ),
    ]);
    logInfo("s3.upload", {
      component: "s3",
      kind: "asset_backup",
      key: binKey,
      content_type: args.contentType || "application/octet-stream",
      bytes: args.bytes.length,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return binKey;
  } catch (err) {
    logError("s3.upload.failed", err, {
      component: "s3",
      kind: "asset_backup",
      key: binKey,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    throw err;
  }
}

export function safeShimKey(shimVersionId: string): string {
  return shimVersionId.replace(/\//g, "__").replace(/[^A-Za-z0-9._@-]/g, "_");
}

export async function backupShimToS3(
  shimVersionId: string,
  bundlePayload: Record<string, unknown>,
): Promise<string | null> {
  const bucket = bucketName();
  if (!bucket) return null;

  const key = `backups/shims/${safeShimKey(shimVersionId)}.json`;
  await s3Client().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: Buffer.from(
        JSON.stringify({ ...bundlePayload, backed_up_at: new Date().toISOString() }, null, 2),
        "utf-8",
      ),
      ContentType: "application/json",
    }),
  );
  return key;
}

export async function readShimFromS3(s3Key: string): Promise<Record<string, unknown> | null> {
  const raw = await readAssetFromS3(s3Key);
  if (!raw) return null;
  try {
    return JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function safeKbSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

export async function backupKbDocumentToS3(args: {
  namespace: string;
  slug: string;
  content: string;
  meta: Record<string, unknown>;
}): Promise<string | null> {
  const bucket = bucketName();
  if (!bucket) return null;

  const safeNs = safeKbSegment(args.namespace);
  const safeSlug = safeKbSegment(args.slug);
  const mdKey = `kb/${safeNs}/${safeSlug}.md`;
  const metaKey = `kb/${safeNs}/${safeSlug}.meta.json`;
  const client = s3Client();

  await Promise.all([
    client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: mdKey,
        Body: Buffer.from(args.content, "utf-8"),
        ContentType: "text/markdown; charset=utf-8",
      }),
    ),
    client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: metaKey,
        Body: Buffer.from(
          JSON.stringify(
            { ...args.meta, s3_backup_key: mdKey, backed_up_at: new Date().toISOString() },
            null,
            2,
          ),
          "utf-8",
        ),
        ContentType: "application/json",
      }),
    ),
  ]);
  return mdKey;
}

export async function getPresignedAssetUrl(
  s3Key: string,
  expiresInSec = 3600,
  opts?: {
    responseContentType?: string;
    responseContentDisposition?: string;
  },
): Promise<string | null> {
  const bucket = bucketName();
  if (!bucket || !s3Key) return null;
  const startedAt = Date.now();
  try {
    const ttl = Math.min(Math.max(Math.round(expiresInSec), 60), 86400);
    const url = await getSignedUrl(
      s3Client(),
      new GetObjectCommand({
        Bucket: bucket,
        Key: s3Key,
        ...(opts?.responseContentType ? { ResponseContentType: opts.responseContentType } : {}),
        ...(opts?.responseContentDisposition
          ? { ResponseContentDisposition: opts.responseContentDisposition }
          : {}),
      }),
      { expiresIn: ttl },
    );
    logDebug("s3.presign", { component: "s3", op: "get", key: s3Key, ttl_sec: ttl, duration_ms: Math.max(0, Date.now() - startedAt) });
    return url;
  } catch (err) {
    logError("s3.presign.failed", err, { component: "s3", op: "get", key: s3Key, duration_ms: Math.max(0, Date.now() - startedAt) });
    return null;
  }
}

export async function headAssetInS3(
  s3Key: string,
): Promise<{ byteSize: number; contentType: string; etag: string | null } | null> {
  const bucket = bucketName();
  if (!bucket || !isValidStagedS3Key(s3Key)) return null;
  const startedAt = Date.now();
  try {
    const res = await s3Client().send(
      new HeadObjectCommand({ Bucket: bucket, Key: s3Key }),
    );
    const byteSize = Number(res.ContentLength ?? 0);
    logDebug("s3.head", { component: "s3", key: s3Key, bytes: byteSize, duration_ms: Math.max(0, Date.now() - startedAt) });
    return {
      byteSize,
      contentType: (res.ContentType ?? "").trim(),
      etag: res.ETag ? res.ETag.replace(/^"+|"+$/g, "") : null,
    };
  } catch (err) {
    logDebug("s3.head.miss", { component: "s3", key: s3Key, error: err instanceof Error ? err.message : String(err), duration_ms: Math.max(0, Date.now() - startedAt) });
    return null;
  }
}

export async function readAssetFromS3(s3Key: string): Promise<Buffer | null> {
  const bucket = bucketName();
  if (!bucket || !s3Key) return null;

  const startedAt = Date.now();
  try {
    const res = await s3Client().send(new GetObjectCommand({ Bucket: bucket, Key: s3Key }));
    if (!res.Body) return null;
    const bytes = await res.Body.transformToByteArray();
    logDebug("s3.get", { component: "s3", key: s3Key, bytes: bytes.byteLength, duration_ms: Math.max(0, Date.now() - startedAt) });
    return Buffer.from(bytes);
  } catch (err) {
    logDebug("s3.get.miss", { component: "s3", key: s3Key, error: err instanceof Error ? err.message : String(err), duration_ms: Math.max(0, Date.now() - startedAt) });
    return null;
  }
}

const STAGED_S3_KEY_RE = /^(uploads|backups\/assets|kb)\/[A-Za-z0-9._/@-]+$/;

export function isValidStagedS3Key(key: string): boolean {
  if (!key || key.length > 512) return false;
  if (key.includes("..")) return false;
  return STAGED_S3_KEY_RE.test(key);
}

function safeUploadFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? "upload.bin";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return cleaned.slice(0, 120) || "upload.bin";
}

export async function createPresignedUploadUrl(args: {
  filename: string;
  contentType: string;
  namespace?: string;
  clientId?: string;
  expiresInSec?: number;
}): Promise<{
  upload_id: string;
  s3_key: string;
  put_url: string;
  content_type: string;
  expires_in_sec: number;
} | null> {
  const bucket = bucketName();
  if (!bucket) return null;
  const uploadId = `upl_${ulid()}`;
  const safeNs = safeKbSegment(args.namespace ?? "demo");
  const safeClient = safeKbSegment(args.clientId ?? "mcp");
  const safeFile = safeUploadFilename(args.filename);
  const s3Key = `uploads/${safeNs}/${safeClient}/${uploadId}/${safeFile}`;
  const ttl = Math.min(Math.max(Math.round(args.expiresInSec ?? 900), 60), 3600);
  const contentType = args.contentType.trim() || "application/octet-stream";

  const putUrl = await getSignedUrl(
    s3Client(),
    new PutObjectCommand({
      Bucket: bucket,
      Key: s3Key,
      ContentType: contentType,
    }),
    { expiresIn: ttl },
  );

  return {
    upload_id: uploadId,
    s3_key: s3Key,
    put_url: putUrl,
    content_type: contentType,
    expires_in_sec: ttl,
  };
}

export async function readStagedS3Bytes(
  s3Key: string,
  maxBytes = 50 * 1024 * 1024,
): Promise<Buffer | null> {
  if (!isValidStagedS3Key(s3Key)) return null;
  const bytes = await readAssetFromS3(s3Key);
  if (!bytes) return null;
  if (bytes.length > maxBytes) {
    throw new Error(`S3 file '${s3Key}' exceeds max allowed size (${maxBytes} bytes).`);
  }
  return bytes;
}

export async function deleteAssetFromS3(key: string): Promise<boolean> {
  const bucket = bucketName();
  if (!bucket || !key) return false;
  try {
    const client = s3Client();
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

export function getS3BucketName(): string { return bucketName(); }
