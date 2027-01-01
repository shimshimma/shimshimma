// lib/youtube.ts
// Server-side YouTube Data API v3 client using Amplify Gen 3 OAuth secrets
// (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN).
import crypto from "node:crypto";
import { logInfo } from "@/core/logger";
import { fetchWithSmartRetry } from "@/core/retry";
import { getResolvedSecretSync } from "@/core/secrets-store";

const YT_API = "https://www.googleapis.com/youtube/v3";
const YT_UPLOAD_API = "https://www.googleapis.com/upload/youtube/v3";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

let cachedYouTubeToken: CachedToken | null = null;

export function invalidateYouTubeTokenCache(): void {
  cachedYouTubeToken = null;
}

function youtubeCreds() {
  const clientId = getResolvedSecretSync("YOUTUBE_CLIENT_ID");
  const clientSecret = getResolvedSecretSync("YOUTUBE_CLIENT_SECRET");
  const refreshToken = getResolvedSecretSync("YOUTUBE_REFRESH_TOKEN");
  return { clientId, clientSecret, refreshToken };
}

export function getMissingYouTubeEnvVars(): string[] {
  const { clientId, clientSecret, refreshToken } = youtubeCreds();
  const missing: string[] = [];
  if (!clientId) missing.push("YOUTUBE_CLIENT_ID");
  if (!clientSecret) missing.push("YOUTUBE_CLIENT_SECRET");
  if (!refreshToken) missing.push("YOUTUBE_REFRESH_TOKEN");
  return missing;
}

export function isYouTubeConfigured(): boolean {
  return getMissingYouTubeEnvVars().length === 0;
}

export async function getYouTubeAccessToken(): Promise<string> {
  if (cachedYouTubeToken && Date.now() < cachedYouTubeToken.expiresAtMs - 120_000) {
    return cachedYouTubeToken.accessToken;
  }

  const { clientId, clientSecret, refreshToken } = youtubeCreds();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("YouTube OAuth credentials are not configured.");
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  const resp = await fetchWithSmartRetry(() => fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  }), { maxAttempts: 3, baseDelayMs: 300, label: "youtube.oauth_token" });
  if (!resp.ok) {
    throw new Error(`YouTube OAuth token exchange failed (${resp.status}): ${(await resp.text()).slice(0, 300)}`);
  }

  const data = (await resp.json()) as { access_token: string; expires_in?: number };
  cachedYouTubeToken = {
    accessToken: data.access_token,
    expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  return data.access_token;
}

async function ytJson<T>(url: string, init?: RequestInit): Promise<T> {
  const token = await getYouTubeAccessToken();
  const resp = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!resp.ok) {
    throw new Error(`YouTube API ${init?.method ?? "GET"} ${url} failed (${resp.status}): ${(await resp.text()).slice(0, 400)}`);
  }
  return (await resp.json()) as T;
}

export interface YouTubeChannelSummary {
  has_channel: boolean;
  channel: {
    id: string;
    title: string;
    handle: string | null;
    description: string;
    uploads_playlist_id: string | null;
    subscriber_count: number | null;
    video_count: number;
    view_count: number;
    thumbnail_url: string | null;
  } | null;
}

export async function getYouTubeChannelInfo(): Promise<YouTubeChannelSummary> {
  const res = await ytJson<{
    items?: Array<{
      id: string;
      snippet?: {
        title?: string;
        customUrl?: string;
        description?: string;
        thumbnails?: { default?: { url?: string }; medium?: { url?: string } };
      };
      statistics?: {
        subscriberCount?: string;
        hiddenSubscriberCount?: boolean;
        videoCount?: string;
        viewCount?: string;
      };
      contentDetails?: {
        relatedPlaylists?: { uploads?: string };
      };
    }>;
  }>(`${YT_API}/channels?part=snippet,statistics,contentDetails&mine=true`);

  const item = res.items?.[0];
  if (!item) {
    return { has_channel: false, channel: null };
  }
  return {
    has_channel: true,
    channel: {
      id: item.id,
      title: item.snippet?.title ?? "",
      handle: item.snippet?.customUrl ?? null,
      description: item.snippet?.description ?? "",
      uploads_playlist_id: item.contentDetails?.relatedPlaylists?.uploads ?? null,
      subscriber_count: item.statistics?.hiddenSubscriberCount
        ? null
        : Number(item.statistics?.subscriberCount ?? "0"),
      video_count: Number(item.statistics?.videoCount ?? "0"),
      view_count: Number(item.statistics?.viewCount ?? "0"),
      thumbnail_url: item.snippet?.thumbnails?.medium?.url ?? item.snippet?.thumbnails?.default?.url ?? null,
    },
  };
}

export interface YouTubeVideoItem {
  video_id: string;
  title: string;
  published_at: string | null;
  privacy_status: string | null;
  watch_url: string;
  thumbnail_url: string | null;
}

export async function listYouTubeVideos(maxResults = 10): Promise<{
  has_channel: boolean;
  channel_id: string | null;
  videos: YouTubeVideoItem[];
}> {
  const info = await getYouTubeChannelInfo();
  if (!info.has_channel || !info.channel?.uploads_playlist_id) {
    return {
      has_channel: info.has_channel,
      channel_id: info.channel?.id ?? null,
      videos: [],
    };
  }

  const limit = Math.min(Math.max(Math.round(maxResults), 1), 50);
  const pl = await ytJson<{
    items?: Array<{
      snippet?: {
        title?: string;
        publishedAt?: string;
        resourceId?: { videoId?: string };
        thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
      };
      status?: { privacyStatus?: string };
    }>;
  }>(
    `${YT_API}/playlistItems?part=snippet,status&playlistId=${encodeURIComponent(info.channel.uploads_playlist_id)}&maxResults=${limit}`,
  );

  const videos: YouTubeVideoItem[] = (pl.items ?? [])
    .map((it) => {
      const videoId = it.snippet?.resourceId?.videoId ?? "";
      if (!videoId) return null;
      return {
        video_id: videoId,
        title: it.snippet?.title ?? "",
        published_at: it.snippet?.publishedAt ?? null,
        privacy_status: it.status?.privacyStatus ?? null,
        watch_url: `https://www.youtube.com/watch?v=${videoId}`,
        thumbnail_url: it.snippet?.thumbnails?.medium?.url ?? it.snippet?.thumbnails?.default?.url ?? null,
      };
    })
    .filter((v): v is YouTubeVideoItem => v !== null);

  return {
    has_channel: true,
    channel_id: info.channel.id,
    videos,
  };
}

export async function uploadYouTubeVideo(args: {
  title: string;
  description?: string;
  tags?: string[];
  privacyStatus?: "private" | "unlisted" | "public";
  categoryId?: string;
  madeForKids?: boolean;
  bytes: Buffer;
  contentType: string;
  dryRun?: boolean;
}): Promise<Record<string, unknown>> {
  const sha256 = crypto.createHash("sha256").update(args.bytes).digest("hex");
  const privacyStatus = args.privacyStatus ?? "private";
  const categoryId = args.categoryId || "22"; // People & Blogs
  const tags = (args.tags ?? []).slice(0, 30);

  if (args.dryRun) {
    const channelInfo = await getYouTubeChannelInfo();
    return {
      dry_run: true,
      validated: true,
      oauth_token_ok: true,
      has_channel: channelInfo.has_channel,
      channel: channelInfo.channel,
      title: args.title,
      privacy_status: privacyStatus,
      category_id: categoryId,
      tags,
      content_type: args.contentType,
      byte_size: args.bytes.length,
      sha256,
    };
  }

  const token = await getYouTubeAccessToken();
  const metadata = {
    snippet: {
      title: args.title.slice(0, 100),
      description: (args.description ?? "").slice(0, 5000),
      ...(tags.length > 0 ? { tags } : {}),
      categoryId,
    },
    status: {
      privacyStatus,
      selfDeclaredMadeForKids: Boolean(args.madeForKids),
    },
  };

  // Step 1: Initiate resumable upload session
  const initResp = await fetch(`${YT_UPLOAD_API}/videos?uploadType=resumable&part=snippet,status`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(args.bytes.length),
      "X-Upload-Content-Type": args.contentType || "video/mp4",
    },
    body: JSON.stringify(metadata),
  });
  if (!initResp.ok) {
    throw new Error(`YouTube upload init failed (${initResp.status}): ${(await initResp.text()).slice(0, 400)}`);
  }

  const uploadUrl = initResp.headers.get("location");
  if (!uploadUrl) {
    throw new Error("YouTube upload init did not return a resumable Location URL.");
  }

  // Step 2: PUT raw video bytes
  const putResp = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Length": String(args.bytes.length),
      "Content-Type": args.contentType || "video/mp4",
    },
    body: new Uint8Array(args.bytes),
  });
  if (!putResp.ok) {
    throw new Error(`YouTube upload transfer failed (${putResp.status}): ${(await putResp.text()).slice(0, 400)}`);
  }

  const uploaded = (await putResp.json()) as {
    id: string;
    snippet?: { title?: string };
    status?: { privacyStatus?: string };
  };
  const videoId = uploaded.id;
  logInfo("engine.youtube.upload_complete", {
    component: "engine.youtube",
    video_id: videoId,
    privacy_status: uploaded.status?.privacyStatus ?? privacyStatus,
    bytes: args.bytes.length,
  });
  return {
    dry_run: false,
    video_id: videoId,
    watch_url: `https://www.youtube.com/watch?v=${videoId}`,
    studio_url: `https://studio.youtube.com/video/${videoId}/edit`,
    title: uploaded.snippet?.title ?? args.title,
    privacy_status: uploaded.status?.privacyStatus ?? privacyStatus,
    byte_size: args.bytes.length,
    sha256,
  };
}

export async function updateYouTubeVideo(args: {
  videoId: string;
  title?: string;
  description?: string;
  tags?: string[];
  privacyStatus?: "private" | "unlisted" | "public";
  categoryId?: string;
}): Promise<Record<string, unknown>> {
  const existing = await ytJson<{
    items?: Array<{
      id: string;
      snippet?: {
        title?: string;
        description?: string;
        tags?: string[];
        categoryId?: string;
      };
      status?: {
        privacyStatus?: string;
        selfDeclaredMadeForKids?: boolean;
      };
    }>;
  }>(`${YT_API}/videos?part=snippet,status&id=${encodeURIComponent(args.videoId)}`);

  const item = existing.items?.[0];
  if (!item) {
    throw new Error(`YouTube video not found: ${args.videoId}`);
  }

  const snippet = {
    title: (args.title ?? item.snippet?.title ?? "").slice(0, 100),
    description: (args.description ?? item.snippet?.description ?? "").slice(0, 5000),
    tags: args.tags ?? item.snippet?.tags ?? [],
    categoryId: args.categoryId ?? item.snippet?.categoryId ?? "22",
  };
  const status = {
    privacyStatus: args.privacyStatus ?? item.status?.privacyStatus ?? "private",
    ...(item.status?.selfDeclaredMadeForKids !== undefined
      ? { selfDeclaredMadeForKids: item.status.selfDeclaredMadeForKids }
      : {}),
  };

  const updated = await ytJson<{
    id: string;
    snippet?: { title?: string; description?: string; tags?: string[]; categoryId?: string };
    status?: { privacyStatus?: string };
  }>(`${YT_API}/videos?part=snippet,status`, {
    method: "PUT",
    body: JSON.stringify({ id: args.videoId, snippet, status }),
  });

  return {
    video_id: updated.id,
    title: updated.snippet?.title ?? snippet.title,
    privacy_status: updated.status?.privacyStatus ?? status.privacyStatus,
    watch_url: `https://www.youtube.com/watch?v=${updated.id}`,
    studio_url: `https://studio.youtube.com/video/${updated.id}/edit`,
  };
}
