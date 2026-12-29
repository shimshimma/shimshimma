// lib/shims/builtins/youtube-upload.ts
import { readAssetFromS3, readStagedS3Bytes } from "@/aws/s3";
import { pool } from "@/aws/db";
import {
  getMissingYouTubeEnvVars,
  getYouTubeChannelInfo,
  listYouTubeVideos,
  updateYouTubeVideo,
  uploadYouTubeVideo,
} from "@/runtime/engines/youtube";
import { ShimNotFoundError, ShimValidationError, type BuiltInShimDefinition } from "@/runtime/types";

const MAX_INLINE_VIDEO_BYTES = 15 * 1024 * 1024;

export const youtubeUploadShim: BuiltInShimDefinition = {
  name: "youtube-upload",
  tasks: ["channel_info", "list_videos", "upload_video", "update_video"],
  timeoutMs: 180_000,

  validate(taskName, inputs) {
    if (taskName === "upload_video") {
      const title = typeof inputs.title === "string" ? inputs.title.trim() : "";
      if (!title) {
        throw new ShimValidationError("upload_video requires a non-empty 'title'", {
          fieldPath: "title",
        });
      }
      if (typeof inputs.video_base64 === "string" && inputs.video_base64.trim()) {
        const clean = inputs.video_base64.replace(/^data:[^;]+;base64,/, "");
        const estBytes = Math.floor((clean.length * 3) / 4);
        if (estBytes > MAX_INLINE_VIDEO_BYTES) {
          throw new ShimValidationError(
            "Inline video_base64 exceeds 15 MB limit; pass artifact_id instead.",
            { fieldPath: "video_base64" },
          );
        }
      }
    } else if (taskName === "update_video") {
      const videoId = typeof inputs.video_id === "string" ? inputs.video_id.trim() : "";
      if (!videoId) {
        throw new ShimValidationError("update_video requires 'video_id'", {
          fieldPath: "video_id",
        });
      }
    }
  },

  async probeReadiness() {
    const missing = getMissingYouTubeEnvVars();
    const ok = missing.length === 0;
    return {
      state: ok ? "ready" : "needs_secrets",
      summary: ok ? "YouTube bridge is ready." : "Missing YouTube OAuth secrets.",
      checks: [
        {
          name: "youtube_oauth",
          ok,
          detail: ok
            ? "YouTube OAuth credentials present in Amplify."
            : `Missing ${missing.join(", ")}.`,
        },
      ],
      extraMissingSecrets: missing,
    };
  },

  async execute(ctx) {
    const inputMap = ctx.inputs;
    let resultObj: Record<string, unknown>;
    let summary: string;

    if (ctx.taskName === "channel_info") {
      const info = await getYouTubeChannelInfo();
      resultObj = { ...info };
      summary = info.has_channel
        ? `YouTube channel: ${info.channel?.title} (${info.channel?.video_count ?? 0} video(s))`
        : "Connected Google account has no YouTube channel created yet.";
    } else if (ctx.taskName === "list_videos") {
      const maxResults =
        typeof inputMap.max_results === "number" && Number.isFinite(inputMap.max_results)
          ? inputMap.max_results
          : 10;
      const list = await listYouTubeVideos(maxResults);
      resultObj = { ...list };
      summary = `Listed ${list.videos.length} YouTube video(s)`;
    } else if (ctx.taskName === "upload_video") {
      const title = String(inputMap.title).trim();
      const privacyRaw =
        typeof inputMap.privacy_status === "string"
          ? inputMap.privacy_status.trim().toLowerCase()
          : "private";
      const privacyStatus: "private" | "unlisted" | "public" =
        privacyRaw === "unlisted" || privacyRaw === "public" ? privacyRaw : "private";
      const description = typeof inputMap.description === "string" ? inputMap.description : "";
      const categoryId = typeof inputMap.category_id === "string" ? inputMap.category_id : "22";
      const madeForKids = inputMap.made_for_kids === true;
      const dryRun = inputMap.dry_run === true;
      const tags = Array.isArray(inputMap.tags)
        ? inputMap.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [];

      let videoBytes: Buffer | null = null;
      let contentType =
        typeof inputMap.content_type === "string" && inputMap.content_type.trim()
          ? inputMap.content_type.trim()
          : "video/mp4";

      if (typeof inputMap.artifact_id === "string" && inputMap.artifact_id.startsWith("art_")) {
        const { rows: artRows } = await pool.query<{
          mime_type: string;
          s3_backup_key: string | null;
          data_base64: string | null;
          content_type: string | null;
        }>(
          `SELECT a.mime_type, a.s3_backup_key, b.data_base64, b.content_type
           FROM public.artifacts a
           LEFT JOIN public.artifact_blobs b ON b.artifact_id = a.artifact_id
           WHERE a.artifact_id = $1 AND a.tenant_id = $2`,
          [inputMap.artifact_id, ctx.tenantId],
        );
        const row = artRows[0];
        if (!row) {
          throw new ShimNotFoundError(`Artifact not found: ${inputMap.artifact_id}`, {
            hint: "Upload the video via MCP upload_file and pass the returned artifact_id or s3_key.",
          });
        }
        videoBytes = row.data_base64
          ? Buffer.from(row.data_base64, "base64")
          : row.s3_backup_key
            ? await readAssetFromS3(row.s3_backup_key)
            : null;
        if (!videoBytes || videoBytes.length === 0) {
          throw new ShimNotFoundError(
            `Artifact ${inputMap.artifact_id} exists, but its video bytes are missing.`,
            {
              hint: "Re-generate the video or upload it via MCP upload_file and pass s3_key.",
            },
          );
        }
        contentType = row.content_type || row.mime_type || contentType;
      } else if (typeof inputMap.s3_key === "string" && inputMap.s3_key.trim()) {
        const key = inputMap.s3_key.trim();
        const bytes = await readStagedS3Bytes(key, 200 * 1024 * 1024);
        if (!bytes || bytes.length === 0) {
          throw new ShimNotFoundError(`Video not found at S3 key '${key}'.`, {
            hint: "Upload the video via MCP upload_file (presigned_url) and pass the returned s3_key.",
          });
        }
        videoBytes = bytes;
      } else if (typeof inputMap.video_base64 === "string" && inputMap.video_base64.trim()) {
        const clean = inputMap.video_base64.replace(/^data:[^;]+;base64,/, "");
        videoBytes = Buffer.from(clean, "base64");
        if (videoBytes.length > MAX_INLINE_VIDEO_BYTES) {
          throw new ShimValidationError(
            "Inline video_base64 exceeds 15 MB limit.",
            {
              fieldPath: "video_base64",
              hint: "Upload the video via MCP upload_file (presigned_url) and pass s3_key or artifact_id.",
            },
          );
        }
      }

      if (!videoBytes || videoBytes.length === 0) {
        throw new ShimValidationError(
          "upload_video requires non-empty 'artifact_id', 's3_key', or 'video_base64'",
          {
            hint: "Upload via MCP upload_file (pass s3_key or artifact_id) or reuse a playwright artifact_id.",
          },
        );
      }

      resultObj = await uploadYouTubeVideo({
        title,
        description,
        tags,
        privacyStatus,
        categoryId,
        madeForKids,
        bytes: videoBytes,
        contentType,
        dryRun,
      });
      summary = dryRun
        ? `YouTube dry_run validated '${title}' (${privacyStatus}, ${videoBytes.length} bytes)`
        : `Uploaded YouTube video '${title}' (${resultObj.watch_url})`;
    } else {
      const videoId = String(inputMap.video_id).trim();
      const privacyRaw =
        typeof inputMap.privacy_status === "string"
          ? inputMap.privacy_status.trim().toLowerCase()
          : undefined;
      const privacyStatus =
        privacyRaw === "private" || privacyRaw === "unlisted" || privacyRaw === "public"
          ? privacyRaw
          : undefined;
      resultObj = await updateYouTubeVideo({
        videoId,
        title: typeof inputMap.title === "string" ? inputMap.title : undefined,
        description: typeof inputMap.description === "string" ? inputMap.description : undefined,
        tags: Array.isArray(inputMap.tags)
          ? inputMap.tags.filter((t): t is string => typeof t === "string")
          : undefined,
        privacyStatus,
        categoryId: typeof inputMap.category_id === "string" ? inputMap.category_id : undefined,
      });
      summary = `Updated YouTube video ${videoId}`;
    }

    return {
      state: "succeeded",
      summary,
      result: { ...resultObj },
    };
  },
};
