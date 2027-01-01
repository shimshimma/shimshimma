"use client";

import type React from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  classifyAssetCategory,
  detectThreeJsHtml,
  formatMediaTime,
  isAudioMime,
  isCsvMime,
  isHtmlMime,
  isMarkdownMime,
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

function parseCsvRows(raw: string, maxRows = 120): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"' && raw[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && raw[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      if (rows.length >= maxRows) break;
    } else {
      cell += ch;
    }
  }
  if ((cell.length > 0 || row.length > 0) && rows.length < maxRows) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function renderInlineMarkdown(text: string): Array<string | React.ReactElement> {
  const parts: Array<string | React.ReactElement> = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let idx = 0;
  for (const m of text.matchAll(tokenRe)) {
    const start = m.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    const tok = m[0];
    if (tok.startsWith("`") && tok.endsWith("`")) {
      parts.push(<code key={`c-${idx++}`}>{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith("**") && tok.endsWith("**")) {
      parts.push(<strong key={`b-${idx++}`}>{tok.slice(2, -2)}</strong>);
    }
    last = start + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function SafeMarkdownView({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const blocks: React.ReactElement[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre key={`code-${i}`} className="cs-media-pre">
          {codeLines.join("\n")}
        </pre>,
      );
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1]?.length ?? 1;
      const body = renderInlineMarkdown(hMatch[2] ?? "");
      if (level === 1) blocks.push(<h2 key={`h-${i}`} className="cs-h2">{body}</h2>);
      else if (level === 2) blocks.push(<h3 key={`h-${i}`} className="cs-heading">{body}</h3>);
      else blocks.push(<h4 key={`h-${i}`} className="cs-label">{body}</h4>);
      i += 1;
      continue;
    }
    if (trimmed.startsWith("> ")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("> ")) {
        quoteLines.push((lines[i] ?? "").trim().slice(2));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={`q-${i}`}
          style={{
            margin: 0,
            paddingLeft: "12px",
            borderLeft: "3px solid var(--cs-border)",
            color: "var(--cs-muted)",
          }}
        >
          {renderInlineMarkdown(quoteLines.join(" "))}
        </blockquote>,
      );
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${i}`} style={{ margin: 0, paddingLeft: "20px" }}>
          {items.map((it, idx) => (
            <li key={idx}>{renderInlineMarkdown(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !(lines[i] ?? "").trim().startsWith("#") &&
      !(lines[i] ?? "").trim().startsWith("```") &&
      !(lines[i] ?? "").trim().startsWith("> ") &&
      !/^[-*]\s+/.test((lines[i] ?? "").trim())
    ) {
      para.push(lines[i] ?? "");
      i += 1;
    }
    blocks.push(
      <p key={`p-${i}`} style={{ margin: 0, lineHeight: 1.55 }}>
        {renderInlineMarkdown(para.join(" "))}
      </p>,
    );
  }
  return (
    <div className="cs-stack-sm" style={{ padding: "14px 16px", overflow: "auto", maxHeight: "520px" }}>
      {blocks}
    </div>
  );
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
  const markdown = isMarkdownMime(mime);
  const csv = isCsvMime(mime);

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
  // Prefer same-origin /api/artifacts/ URL for fetch() to avoid cross-origin S3 CORS failures
  const pickSameOriginFirst = (a?: string | null, b?: string | null): string | null => {
    if (a && a.startsWith("/")) return a;
    if (b && b.startsWith("/")) return b;
    return a ?? b ?? null;
  };
  const fetchUrl = pickSameOriginFirst(source.inlineUrl, source.downloadUrl);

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
  const [renderRichText, setRenderRichText] = useState(true);
  const [wrapText, setWrapText] = useState(true);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Reset transient metadata when source changes
  useEffect(() => {
    setRuntimeError(null);
    setMediaError(null);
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
    const targetUrl = fetchUrl;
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
    if (!html && mediaSrc) {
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

          {text && (markdown || csv) && (
            <button
              type="button"
              className="cs-btn cs-btn-compact"
              onClick={() => setRenderRichText((cur) => !cur)}
            >
              {renderRichText ? "Raw" : csv ? "Table" : "Rendered"}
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

          {(pdf || video || image) && Boolean(mediaSrc) && (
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
        {loadError || mediaError ? (
          <div className="cs-preview-fallback">
            <div className="cs-meta">{loadError ?? mediaError}</div>
            <div className="cs-empty-actions">
              <button
                type="button"
                className="cs-btn cs-btn-compact"
                onClick={() => { setMediaError(null); setReloadNonce((n) => n + 1); }}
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
              onError={() => setMediaError("Unable to play video preview (unsupported codec or expired URL).")} 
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
              onError={() => setMediaError("Unable to play audio preview (unsupported format or expired URL).")} 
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
              onError={() => setMediaError("Unable to load image preview.")} 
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
          ) : markdown && renderRichText ? (
            <SafeMarkdownView content={renderedText} />
          ) : csv && renderRichText ? (
            <div style={{ overflow: "auto", maxHeight: "480px", padding: "8px 12px" }}>
              {(() => {
                const rows = parseCsvRows(renderedText);
                const head = rows[0] ?? [];
                const body = rows.slice(1);
                return (
                  <table className="cs-table" style={{ width: "100%", fontSize: "0.85rem" }}>
                    {head.length > 0 && (
                      <thead>
                        <tr>
                          {head.map((cell, ci) => (
                            <th key={ci} scope="col">{cell}</th>
                          ))}
                        </tr>
                      </thead>
                    )}
                    <tbody>
                      {body.map((r, ri) => (
                        <tr key={ri}>
                          {r.map((cell, ci) => (
                            <td key={ci}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                );
              })()}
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
