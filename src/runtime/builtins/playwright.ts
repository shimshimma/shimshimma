// lib/shims/builtins/playwright.ts
import {
  probePlaywrightBrowser,
  recordPlaywrightScript,
  recordPlaywrightUrl,
  type PlaywrightUrlStep,
} from "@/runtime/engines/playwright";
import type { BuiltInShimDefinition } from "@/runtime/types";

export const playwrightShim: BuiltInShimDefinition = {
  name: "playwright",
  tasks: ["record_script", "record_url", "browser_info"],
  timeoutMs: 180_000,

  async probeReadiness() {
    const probe = await probePlaywrightBrowser();
    return {
      state: probe.ok ? "ready" : "failed",
      summary: probe.ok
        ? `Embedded Chromium ${probe.browser_version} ready (${probe.executable_path_source}).`
        : `Embedded Chromium failed readiness probe: ${probe.error ?? "unknown error"}`,
      checks: [
        {
          name: "embedded_chromium",
          ok: probe.ok,
          detail: probe.ok
            ? `Chromium ${probe.browser_version} via ${probe.executable_path_source} (${probe.platform}/${probe.arch}, ${probe.launch_ms}ms, encoders: ${probe.encoder_hint}).`
            : (probe.error ?? "Failed to launch embedded Chromium."),
        },
      ],
    };
  },

  async execute(ctx) {
    const inputMap = ctx.inputs;

    if (ctx.taskName === "browser_info") {
      const probe = await probePlaywrightBrowser();
      const summary = probe.ok
        ? `Embedded Chromium ${probe.browser_version} ready (${probe.executable_path_source}, ${probe.launch_ms}ms)`
        : `Embedded Chromium probe failed: ${probe.error ?? "unknown error"}`;
      return {
        state: probe.ok ? "succeeded" : "failed",
        httpStatus: probe.ok ? 200 : 502,
        summary,
        ...(probe.ok
          ? {}
          : {
              error: probe.error ?? summary,
              errorCode: "SHIM_NOT_READY",
              errorHint: "Ensure Chromium is installed locally or CHROMIUM_PACK_URL is reachable over HTTPS.",
            }),
        result: { ...probe },
      };
    }

    const fmtRaw = typeof inputMap.format === "string" ? inputMap.format : "auto";
    const format: "auto" | "mp4" | "webm" =
      fmtRaw === "mp4" || fmtRaw === "webm" ? fmtRaw : "auto";

    const rec =
      ctx.taskName === "record_script"
        ? await recordPlaywrightScript({
            script: typeof inputMap.script === "string" ? inputMap.script : "",
            url: typeof inputMap.url === "string" ? inputMap.url : undefined,
            params:
              inputMap.params &&
              typeof inputMap.params === "object" &&
              !Array.isArray(inputMap.params)
                ? (inputMap.params as Record<string, unknown>)
                : undefined,
            viewportWidth:
              typeof inputMap.viewport_width === "number" ? inputMap.viewport_width : undefined,
            viewportHeight:
              typeof inputMap.viewport_height === "number" ? inputMap.viewport_height : undefined,
            fps: typeof inputMap.fps === "number" ? inputMap.fps : undefined,
            format,
            timeoutMs: typeof inputMap.timeout_ms === "number" ? inputMap.timeout_ms : undefined,
            showActions: Boolean(inputMap.show_actions),
            captureFinalScreenshot: inputMap.capture_final_screenshot !== false,
          })
        : await recordPlaywrightUrl({
            url: typeof inputMap.url === "string" ? inputMap.url : "",
            waitMs: typeof inputMap.wait_ms === "number" ? inputMap.wait_ms : undefined,
            scrollToBottom: Boolean(inputMap.scroll_to_bottom),
            steps: Array.isArray(inputMap.steps)
              ? (inputMap.steps as PlaywrightUrlStep[])
              : undefined,
            viewportWidth:
              typeof inputMap.viewport_width === "number" ? inputMap.viewport_width : undefined,
            viewportHeight:
              typeof inputMap.viewport_height === "number" ? inputMap.viewport_height : undefined,
            fps: typeof inputMap.fps === "number" ? inputMap.fps : undefined,
            format,
            timeoutMs: typeof inputMap.timeout_ms === "number" ? inputMap.timeout_ms : undefined,
            showActions: Boolean(inputMap.show_actions),
            captureFinalScreenshot: inputMap.capture_final_screenshot !== false,
          });

    const videoArt = await ctx.saveArtifact({
      name: rec.videoFilename,
      contentType: rec.videoMimeType,
      bytes: rec.videoBytes,
      meta: { encoder: rec.encoder },
    });

    const shotArt = rec.screenshotBytes
      ? await ctx.saveArtifact({
          name: "final_screenshot.png",
          contentType: "image/png",
          bytes: rec.screenshotBytes,
        })
      : null;

    const summary = `Recorded ${rec.videoFilename} (${Math.round(rec.videoBytes.length / 1024)} KB, ${rec.durationMs}ms, ${rec.encoder})`;
    return {
      state: "succeeded",
      summary,
      result: {
        artifact_id: videoArt.artifact_id,
        download_url: videoArt.download_url,
        inline_url: videoArt.inline_url,
        mime_type: rec.videoMimeType,
        byte_size: rec.videoBytes.length,
        sha256: videoArt.sha256,
        s3_backup_key: videoArt.s3_backup_key,
        screenshot_artifact_id: shotArt?.artifact_id ?? null,
        screenshot_download_url: shotArt?.download_url ?? null,
        screenshot_inline_url: shotArt?.inline_url ?? null,
        encoder: rec.encoder,
        browser_version: rec.browserVersion,
        duration_ms: rec.durationMs,
        frame_count: rec.frameCount,
        final_url: rec.finalUrl,
        page_title: rec.pageTitle,
        script_logs: rec.scriptLogs,
        console_logs: rec.consoleLogs,
        page_errors: rec.pageErrors,
      },
    };
  },
};
