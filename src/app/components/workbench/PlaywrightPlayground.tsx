"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  runPlaywrightAction,
  type PlaywrightActionResult,
} from "@/app/actions";
import MediaPreview from "../MediaPreview";
import { notifyStudioRefresh } from "../useStudioSync";
import { DEFAULT_PLAYWRIGHT_SCRIPT } from "./templates";
import WorkbenchSplitPane from "./WorkbenchSplitPane";

export default function PlaywrightPlayground({
  layoutMode = "split",
  splitPercent = 50,
  onSplitPercentChange,
}: {
  layoutMode?: "split" | "stack";
  splitPercent?: number;
  onSplitPercentChange?: (pct: number) => void;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<"url" | "script">("url");
  const [url, setUrl] = useState("https://example.com");
  const [scrollPage, setScrollPage] = useState(true);
  const [script, setScript] = useState(DEFAULT_PLAYWRIGHT_SCRIPT);
  const [result, setResult] = useState<PlaywrightActionResult | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleRun = () => {
    setResult(null);
    const trimmedUrl = url.trim();
    const generatedScript = [
      `await page.goto(${JSON.stringify(trimmedUrl)}, { waitUntil: "domcontentloaded" });`,
      `await sleep(1000);`,
      scrollPage
        ? `await page.evaluate(() => window.scrollBy({ top: 450, behavior: "smooth" }));\nawait sleep(1200);\nawait page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));\nawait sleep(900);`
        : `await sleep(1500);`,
    ].join("\n");

    startTransition(async () => {
      const res = await runPlaywrightAction({
        script: mode === "url" ? generatedScript : script,
        url: mode === "url" ? trimmedUrl : undefined,
        fps: 12,
        format: "auto",
        showActions: true,
      });
      setResult(res);
      if (res.ok) {
        notifyStudioRefresh();
        router.refresh();
      }
    });
  };

  const controls = (
    <div className="cs-composer">
      <div className="cs-playground-head">
        <div>
          <h3 className="cs-h3">Playwright</h3>
        </div>
        <button
          type="button"
          className="cs-link-btn"
          onClick={() => setMode((m) => (m === "url" ? "script" : "url"))}
        >
          {mode === "url" ? "Write custom steps" : "Use simple URL"}
        </button>
      </div>

      {mode === "url" ? (
        <div className="cs-stack-sm">
          <label className="cs-field-block">
            <span className="cs-label">Website link</span>
            <input
              className="cs-input"
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com"
            />
          </label>
          <label className="cs-check-field">
            <input
              type="checkbox"
              checked={scrollPage}
              onChange={(e) => setScrollPage(e.target.checked)}
            />
            <span>Slowly scroll through the page</span>
          </label>
        </div>
      ) : (
        <label className="cs-field-block">
          <span className="cs-label">Custom browser steps</span>
          <textarea
            className="cs-textarea cs-textarea-mono"
            rows={8}
            value={script}
            onChange={(e) => setScript(e.target.value)}
          />
        </label>
      )}

      <div className="cs-playground-foot">
        <button type="button" className="cs-btn cs-btn-primary" disabled={isPending} onClick={handleRun}>
          {isPending ? "Recording…" : "Record video"}
        </button>
      </div>
    </div>
  );

  const output = (
    <div className="cs-output-panel">
      <div className="cs-label">Recorded video preview</div>
      {result ? (
        <div
          role="status"
          aria-live="polite"
          className={`cs-feedback ${result.ok ? "cs-feedback-ok" : "cs-feedback-err"}`}
        >
          <div className={result.videoUrl ? "cs-mb-sm" : undefined}>{result.message}</div>
          {result.videoUrl && (
            <div className="cs-mb-xs">
              <MediaPreview
                source={{
                  name: "Recording",
                  mimeType: "video/webm",
                  inlineUrl: result.videoUrl,
                  downloadUrl: result.downloadUrl ?? null,
                }}
                variant="compact"
              />
            </div>
          )}
          {result.downloadUrl && !result.videoUrl && (
            <a href={result.downloadUrl} className="cs-feed-link" download>
              Download video
            </a>
          )}
        </div>
      ) : (
        <div className="cs-empty">
          <div className="cs-meta">Click Record to capture a video.</div>
        </div>
      )}
    </div>
  );

  return (
    <WorkbenchSplitPane
      layoutMode={layoutMode}
      splitPercent={splitPercent}
      onSplitPercentChange={onSplitPercentChange}
      left={controls}
      right={output}
      leftLabel="Playwright controls"
      rightLabel="Playwright video preview"
    />
  );
}
