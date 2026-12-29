"use server";

import { revalidatePath } from "next/cache";
import { assertOperatorAuthorized } from "@/core/operator-auth";
import { runDirectBuiltInTask } from "@/runtime/runtime";

export interface PlaywrightActionResult {
  ok: boolean;
  message: string;
  jobId?: string;
  videoUrl?: string;
  downloadUrl?: string;
  videoMimeType?: string;
  screenshotUrl?: string | null;
  encoder?: string;
  browserVersion?: string;
  durationMs?: number;
  frameCount?: number;
  byteSize?: number;
  finalUrl?: string;
  pageTitle?: string;
  logs?: string[];
  pageErrors?: string[];
}

export async function runPlaywrightAction(input: {
  script: string;
  url?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  fps?: number;
  format?: "auto" | "mp4" | "webm";
  timeoutMs?: number;
  showActions?: boolean;
}): Promise<PlaywrightActionResult> {
  try {
    await assertOperatorAuthorized();
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Unauthorized" };
  }
  const res = await runDirectBuiltInTask({
    shimName: "playwright",
    taskName: "record_script",
    inputs: {
      script: input.script,
      url: input.url?.trim() || undefined,
      viewport_width: input.viewportWidth,
      viewport_height: input.viewportHeight,
      fps: input.fps,
      format: input.format ?? "auto",
      timeout_ms: input.timeoutMs,
      show_actions: Boolean(input.showActions),
      capture_final_screenshot: true,
    },
    inputSummary: {
      url: input.url ?? null,
      script_length: input.script.length,
      format: input.format ?? "auto",
    },
  });
  revalidatePath("/");
  if (!res.ok) {
    return { ok: false, message: res.error ?? res.summary, jobId: res.jobId };
  }
  const r = res.jobResult;
  const scriptLogs = Array.isArray(r.script_logs) ? (r.script_logs as string[]) : [];
  const consoleLogs = Array.isArray(r.console_logs) ? (r.console_logs as string[]) : [];
  return {
    ok: true,
    message: res.summary,
    jobId: res.jobId,
    videoUrl: typeof r.inline_url === "string" ? r.inline_url : undefined,
    downloadUrl: typeof r.download_url === "string" ? r.download_url : undefined,
    videoMimeType: typeof r.mime_type === "string" ? r.mime_type : undefined,
    screenshotUrl:
      typeof r.screenshot_inline_url === "string"
        ? r.screenshot_inline_url
        : typeof r.screenshot_download_url === "string"
          ? `${r.screenshot_download_url}?inline=1`
          : null,
    encoder: typeof r.encoder === "string" ? r.encoder : undefined,
    browserVersion: typeof r.browser_version === "string" ? r.browser_version : undefined,
    durationMs: typeof r.duration_ms === "number" ? r.duration_ms : undefined,
    frameCount: typeof r.frame_count === "number" ? r.frame_count : undefined,
    byteSize: typeof r.byte_size === "number" ? r.byte_size : undefined,
    finalUrl: typeof r.final_url === "string" ? r.final_url : undefined,
    pageTitle: typeof r.page_title === "string" ? r.page_title : undefined,
    logs: [...scriptLogs, ...consoleLogs],
    pageErrors: Array.isArray(r.page_errors) ? (r.page_errors as string[]) : undefined,
  };
}
