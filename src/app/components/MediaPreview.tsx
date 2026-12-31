"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  classifyAssetCategory,
  detectThreeJsHtml,
  formatMediaTime,
  isAudioMime,
  isHtmlMime,
  isImageMime,
  isPdfMime,
  isSvgMime,
  isTextOrJsonMime,
  isVideoMime,
  normalizeMime,
  prepareHtmlForSandboxPreview,
} from "@/core/media";
import { formatBadgeFromMime, formatBytes } from "@/core/ui-labels";

export interface MediaPreviewSource {
  name: string;
  mimeType: string;
  byteSize?: number;
  inlineUrl?: string | null;
  downloadUrl?: string | null;
  textContent?: string | null;
  dataBase64?: string | null;
  fallbackText?: string | null;
}

export type MediaPreviewVariant = "compact" | "inline" | "modal" | "lab";

const VIDEO_SPEEDS = [0.5, 1, 1.5, 2] as const;
const AUDIO_SPEEDS = [1, 1.25, 1.5, 2] as const;
const MAX_TEXT_PREVIEW_BYTES = 32_000;

function base64ToBlob(base64: string, mimeType: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

function openEphemeralTab(blob: Blob): void {
  const url = URL.createObjectURL(blob);
  window.open(url, "_blank", "noopener,noreferrer");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function isJsonMime(mime: string): boolean {
  const m = normalizeMime(mime);
  return m === "application/json" || m === "application/ld+json";
}

function formatSizeLabel(byteSize: number | undefined): string | null {
  return typeof byteSize === "number" && byteSize > 0 ? formatBytes(byteSize) : null;
}

export default function MediaPreview({
  source,
  variant = "inline",
  onSave,
}: {
  source: MediaPreviewSource;
  variant?: MediaPreviewVariant;
  onSave?: () => void;
}) {
  const mime = normalizeMime(source.mimeType) || "application/octet-stream";
  const category = classifyAssetCategory(mime);
  const html = isHtmlMime(mime);
  const pdf = isPdfMime(mime);
  const video = isVideoMime(mime);
  const audio = isAudioMime(mime);
  const image = isImageMime(mime) || isSvgMime(mime);
  const text = isTextOrJsonMime(mime);
  const json = isJsonMime(mime);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const bridgeToken = useId();

  // In-memory base64 -> Blob URL (for Shim Lab PDFs, videos, audio, images)
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!source.dataBase64 || html || text) {
      setBlobUrl(null);
      return;
    }
    let created: string | null = null;
    try {
      created = URL.createObjectURL(base64ToBlob(source.dataBase64, mime));
      setBlobUrl(created);
    } catch {
      setBlobUrl(null);
    }
    return () => {
      if (created) URL.revokeObjectURL(created);
    };
  }, [html, mime, source.dataBase64, text]);

  const mediaSrc = blobUrl ?? source.inlineUrl ?? source.downloadUrl ?? null;
  const fetchUrl = source.downloadUrl ?? source.inlineUrl ?? null;

  // Fetched text/HTML payload
  const [fetchedText, setFetchedText] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Interactive controls
  const [tall, setTall] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [loop, setLoop] = useState(false);
  const [zoomActual, setZoomActual] = useState(false);
  const [prettyJson, setPrettyJson] = useState(true);
  const [wrapText, setWrapText] = useState(true);
  const [copied, setCopied] = useState(false);

  // Reset transient metadata when source changes
  useEffect(() => {
    setRuntimeError(null);
    setMediaDuration(null);
    setDimensions(null);
    setPlaybackRate(1);
    setZoomActual(false);
    setCopied(false);
  }, [mime, source.dataBase64, source.downloadUrl, source.inlineUrl, source.name, source.textContent]);

  // Load HTML or text from URL when inline textContent isn't supplied
  useEffect(() => {
    if (!html && !text) {
      setFetchedText(null);
      setLoadError(null);
      return;
    }
    if (typeof source.textContent === "string") {
      setFetchedText(source.textContent);
      setLoadError(null);
      return;
    }
    const targetUrl = html ? fetchUrl : (source.inlineUrl ?? source.downloadUrl);
    if (!targetUrl) {
      setFetchedText(null);
      setLoadError(null);
      return;
    }

    const controller = new AbortController();
    setFetchedText(null);
    setLoadError(null);
    setRuntimeError(null);

    fetch(targetUrl, {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then((res) => {
        if (!res.ok) throw new Error(`Unable to load preview (${res.status})`);
        return res.text();
      })
      .then((raw) => {
        if (!controller.signal.aborted) {
          setFetchedText(raw);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setLoadError(err instanceof Error ? err.message : "Failed to load preview.");
        }
      });

    return () => controller.abort();
  }, [fetchUrl, html, reloadNonce, source.downloadUrl, source.inlineUrl, source.textContent, text]);

  // Listen for Three.js / HTML sandbox runtime error notifications
  useEffect(() => {
    if (!html) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { __shimPreviewError?: unknown; message?: unknown } | null;
      if (!data || data.__shimPreviewError !== bridgeToken) return;
      if (typeof data.message === "string" && data.message.trim()) {
        setRuntimeError(data.message.trim());
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bridgeToken, html]);

  // Apply playback rate to active media element
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
    if (audioRef.current) audioRef.current.playbackRate = playbackRate;
  }, [playbackRate, mediaSrc]);

  const rawHtml = html ? fetchedText : null;
  const isThreeJs = useMemo(() => (rawHtml ? detectThreeJsHtml(rawHtml) : false), [rawHtml]);
  const preparedHtml = useMemo(() => {
    if (rawHtml === null) return null;
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return prepareHtmlForSandboxPreview(rawHtml, origin, { bridgeToken });
  }, [bridgeToken, rawHtml]);

  const renderedText = useMemo(() => {
    if (!text) return null;
    const raw = fetchedText ?? source.fallbackText ?? null;
    if (raw === null) return null;
    const sliced = raw.length > MAX_TEXT_PREVIEW_BYTES ? `${raw.slice(0, MAX_TEXT_PREVIEW_BYTES)}\n\n… (truncated)` : raw;
    if (json && prettyJson) {
      try {
        return JSON.stringify(JSON.parse(raw), null, 2).slice(0, MAX_TEXT_PREVIEW_BYTES);
      } catch {
        return sliced;
      }
    }
    return sliced;
  }, [fetchedText, json, prettyJson, source.fallbackText, text]);

  const textLineCount = useMemo(() => {
    if (!renderedText) return 0;
    return renderedText.split(/\r?\n/).length;
  }, [renderedText]);

  const sizeLabel = formatSizeLabel(source.byteSize);
  const badgeLabel = html
    ? isThreeJs
      ? "3D · Three.js"
      : "HTML"
    : formatBadgeFromMime(mime, category);

  const badgeTone = html
    ? isThreeJs
      ? "plum"
      : "cobalt"
    : pdf
      ? "accent"
      : video
        ? "cobalt"
        : audio
          ? "ochre"
          : image
            ? "sage"
            : "neutral";

  const canExpandHeight = (html || pdf) && (variant === "inline" || variant === "compact");
  const sizeClassSuffix = tall ? "tall" : variant;

  const renderSaveControl = (label = "Download") => {
    if (onSave) {
      return (
        <button type="button" className="cs-btn cs-btn-compact" onClick={onSave}>
          {label === "Download" ? "Save file" : label}
        </button>
      );
    }
    if (source.downloadUrl) {
      return (
        <a
          href={source.downloadUrl}
          className="cs-btn cs-btn-compact"
          download={source.name || undefined}
        >
          {label}
        </a>
      );
    }
    return null;
  };

  const handleOpenInTab = () => {
    if (html && preparedHtml !== null) {
      openEphemeralTab(new Blob([preparedHtml], { type: "text/html;charset=utf-8" }));
      return;
    }
    if (mediaSrc) {
      window.open(mediaSrc, "_blank", "noopener,noreferrer");
    }
  };

  const handleFullscreen = () => {
    const el = stageRef.current;
    if (!el || typeof el.requestFullscreen !== "function") return;
    if (document.fullscreenElement === el) {
      void document.exitFullscreen();
    } else {
      void el.requestFullscreen().catch(() => undefined);
    }
  };

  const handleCopyText = async () => {
    const payload = fetchedText ?? source.fallbackText ?? "";
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  // Fallback for unsupported or missing-source binary files
  const unsupported = !html && !pdf && !video && !audio && !image && !text;
  if (unsupported || ((pdf || video || audio || image) && !mediaSrc)) {
    return (
      <div className="cs-preview-fallback">
        <div className="cs-empty-heading">No inline preview available</div>
        <p className="cs-meta cs-empty-copy">
          <code>{mime}</code>
          {sizeLabel ? ` · ${sizeLabel}` : ""}
        </p>
        <div className="cs-empty-actions">{renderSaveControl("Download file")}</div>
      </div>
    );
  }

  return (
    <div ref={stageRef} className={`cs-media-shell cs-media-shell-${variant}`}>
      <div className="cs-media-bar">
        <div className="cs-media-meta">
          <span className={`cs-client-chip cs-tone-${badgeTone}`}>{badgeLabel}</span>
          <span className="cs-media-name" title={source.name}>
            {source.name}
          </span>
          {dimensions && (
            <span className="cs-meta cs-tabular">
              {dimensions.w}×{dimensions.h}
            </span>
          )}
          {mediaDuration !== null && (
            <span className="cs-meta cs-tabular">{formatMediaTime(mediaDuration)}</span>
          )}
          {text && textLineCount > 0 && (
            <span className="cs-meta cs-tabular">{textLineCount} lines</span>
          )}
          {sizeLabel && <span className="cs-meta cs-tabular">{sizeLabel}</span>}
        </div>

        <div className="cs-media-actions">
          {video && (
            <>
              <select
                className="cs-media-select"
                aria-label="Video playback speed"
                value={playbackRate}
                onChange={(e) => setPlaybackRate(Number(e.target.value))}
              >
                {VIDEO_SPEEDS.map((spd) => (
                  <option key={spd} value={spd}>
                    {spd}×
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={`cs-btn cs-btn-compact${loop ? " cs-btn-primary" : ""}`}
                aria-pressed={loop}
                onClick={() => setLoop((cur) => !cur)}
              >
                Loop
              </button>
            </>
          )}

          {audio && (
            <button
              type="button"
              className="cs-btn cs-btn-compact cs-tabular"
              title="Cycle playback speed"
              onClick={() => {
                const idx = AUDIO_SPEEDS.indexOf(playbackRate as (typeof AUDIO_SPEEDS)[number]);
                const next = AUDIO_SPEEDS[(idx + 1) % AUDIO_SPEEDS.length] ?? 1;
                setPlaybackRate(next);
              }}
            >
              {playbackRate}×
            </button>
          )}

          {image && (
            <button
              type="button"
              className={`cs-btn cs-btn-compact${zoomActual ? " cs-btn-primary" : ""}`}
              aria-pressed={zoomActual}
              onClick={() => setZoomActual((cur) => !cur)}
            >
              {zoomActual ? "Fit" : "1:1"}
            </button>
          )}

          {text && json && (
            <button
              type="button"
              className="cs-btn cs-btn-compact"
              onClick={() => setPrettyJson((cur) => !cur)}
            >
              {prettyJson ? "Raw" : "Format"}
            </button>
          )}

          {text && (
            <>
              <button
                type="button"
                className="cs-btn cs-btn-compact"
                onClick={() => setWrapText((cur) => !cur)}
              >
                {wrapText ? "No wrap" : "Wrap"}
              </button>
              <button type="button" className="cs-btn cs-btn-compact" onClick={() => void handleCopyText()}>
                {copied ? "Copied" : "Copy"}
              </button>
            </>
          )}

          {canExpandHeight && (
            <button
              type="button"
              className="cs-btn cs-btn-compact"
              onClick={() => setTall((cur) => !cur)}
            >
              {tall ? "Standard" : "Tall"}
            </button>
          )}

          {html && preparedHtml !== null && (
            <button type="button" className="cs-btn cs-btn-compact" onClick={handleFullscreen}>
              Fullscreen
            </button>
          )}

          {(html || pdf || video || image) && (html ? preparedHtml !== null : Boolean(mediaSrc)) && (
            <button type="button" className="cs-btn cs-btn-compact" onClick={handleOpenInTab}>
              Open ↗
            </button>
          )}

          {html && (
            <button
              type="button"
              className="cs-btn cs-btn-compact"
              onClick={() => {
                setRuntimeError(null);
                setReloadNonce((n) => n + 1);
              }}
            >
              Reload
            </button>
          )}

          {renderSaveControl()}
        </div>
      </div>

      {html && runtimeError && (
        <div className="cs-media-runtime-err" role="alert">
          <span>
            <strong>Preview error:</strong> {runtimeError}
          </span>
          <button
            type="button"
            className="cs-link-btn"
            onClick={() => setRuntimeError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="cs-media-stage">
        {loadError ? (
          <div className="cs-preview-fallback">
            <div className="cs-meta">{loadError}</div>
            <div className="cs-empty-actions">
              <button
                type="button"
                className="cs-btn cs-btn-compact"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                Retry
              </button>
              {renderSaveControl("Download file")}
            </div>
          </div>
        ) : html ? (
          preparedHtml === null ? (
            <div className={`cs-media-loading cs-media-frame-${sizeClassSuffix}`} aria-busy="true">
              Loading interactive HTML output…
            </div>
          ) : (
            <iframe
              key={`${source.name}-${source.downloadUrl ?? "inline"}-${reloadNonce}`}
              srcDoc={preparedHtml}
              title={source.name}
              className={`cs-media-frame cs-media-frame-${sizeClassSuffix}`}
              sandbox="allow-scripts allow-downloads allow-pointer-lock"
              allow="fullscreen; autoplay; xr-spatial-tracking"
              allowFullScreen
            />
          )
        ) : pdf && mediaSrc ? (
          <object
            data={`${mediaSrc}#view=FitH`}
            type="application/pdf"
            className={`cs-media-pdf cs-media-pdf-${sizeClassSuffix}`}
            aria-label={source.name}
          >
            <div className="cs-preview-fallback">
              <div className="cs-empty-heading">Inline PDF preview is unavailable in this browser</div>
              <div className="cs-empty-actions">
                <a
                  href={mediaSrc}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="cs-btn cs-btn-compact cs-btn-primary"
                >
                  Open PDF ↗
                </a>
                {renderSaveControl("Download PDF")}
              </div>
            </div>
          </object>
        ) : video && mediaSrc ? (
          <div className="cs-media-cinema">
            <video
              ref={videoRef}
              controls
              playsInline
              preload="metadata"
              loop={loop}
              src={mediaSrc}
              className="cs-media-video"
              onLoadedMetadata={(e) => {
                const el = e.currentTarget;
                if (Number.isFinite(el.duration) && el.duration > 0) setMediaDuration(el.duration);
                if (el.videoWidth > 0 && el.videoHeight > 0) {
                  setDimensions({ w: el.videoWidth, h: el.videoHeight });
                }
              }}
            />
          </div>
        ) : audio && mediaSrc ? (
          <div className="cs-media-audio-stage">
            <audio
              ref={audioRef}
              controls
              preload="metadata"
              src={mediaSrc}
              className="cs-media-audio"
              onLoadedMetadata={(e) => {
                const el = e.currentTarget;
                if (Number.isFinite(el.duration) && el.duration > 0) setMediaDuration(el.duration);
              }}
            />
          </div>
        ) : image && mediaSrc ? (
          <div className={`cs-media-checker${zoomActual ? " cs-media-checker-scroll" : ""}`}>
            <img
              src={mediaSrc}
              alt={source.name}
              className={zoomActual ? "cs-media-img cs-media-img-actual" : "cs-media-img"}
              onLoad={(e) => {
                const el = e.currentTarget;
                if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                  setDimensions({ w: el.naturalWidth, h: el.naturalHeight });
                }
              }}
            />
          </div>
        ) : text ? (
          renderedText === null ? (
            <div className="cs-media-loading cs-media-loading-sm" aria-busy="true">
              Loading text preview…
            </div>
          ) : (
            <pre className={`cs-media-pre${wrapText ? "" : " cs-media-pre-nowrap"}`}>
              {renderedText}
            </pre>
          )
        ) : null}
      </div>
    </div>
  );
}
