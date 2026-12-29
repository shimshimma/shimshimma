"use client";

import { useEffect, useMemo, useState } from "react";
import { formatBytes } from "@/core/ui-labels";

export function localizeHtmlForPreview(rawHtml: string, origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  if (!cleanOrigin) return rawHtml;
  return rawHtml
    .replace(
      /https:\/\/(?:cdn\.jsdelivr\.net\/npm|unpkg\.com)\/three@[^/"'\s]+\/build\/three\.module\.js/gi,
      `${cleanOrigin}/vendor/three/three.module.js`,
    )
    .replace(
      /https:\/\/(?:cdn\.jsdelivr\.net\/npm|unpkg\.com)\/three@[^/"'\s]+\/examples\/jsm\//gi,
      `${cleanOrigin}/vendor/three/jsm/`,
    );
}

export default function HtmlArtifactPreview({
  downloadUrl,
  title,
  byteSize,
  heightClass = "inline",
}: {
  downloadUrl: string;
  title: string;
  byteSize?: number;
  heightClass?: "compact" | "inline" | "modal";
}) {
  const [rawHtml, setRawHtml] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expandedHeight, setExpandedHeight] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setRawHtml(null);
    setLoadError(null);

    fetch(downloadUrl, {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then((res) => {
        if (!res.ok) throw new Error(`Unable to load HTML preview (${res.status})`);
        return res.text();
      })
      .then((html) => {
        if (!controller.signal.aborted) {
          setRawHtml(html);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setLoadError(err instanceof Error ? err.message : "Failed to load HTML output.");
        }
      });

    return () => controller.abort();
  }, [downloadUrl, reloadNonce]);

  const preparedHtml = useMemo(() => {
    if (!rawHtml) return null;
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return localizeHtmlForPreview(rawHtml, origin);
  }, [rawHtml]);

  const frameClass =
    heightClass === "modal"
      ? "cs-html-frame cs-html-frame-modal"
      : expandedHeight
        ? "cs-html-frame cs-html-frame-tall"
        : heightClass === "compact"
          ? "cs-html-frame cs-html-frame-compact"
          : "cs-html-frame";

  return (
    <div className="cs-html-preview-shell">
      <div className="cs-html-preview-bar">
        <div className="cs-html-preview-meta">
          <span className="cs-eyebrow">Interactive HTML</span>
          {typeof byteSize === "number" && byteSize > 0 && (
            <span className="cs-meta cs-tabular">{formatBytes(byteSize)}</span>
          )}
        </div>
        <div className="cs-inline-actions">
          {heightClass !== "modal" && (
            <button
              type="button"
              className="cs-btn cs-btn-compact"
              onClick={() => setExpandedHeight((cur) => !cur)}
            >
              {expandedHeight ? "Standard size" : "Expand"}
            </button>
          )}
          <button
            type="button"
            className="cs-btn cs-btn-compact"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            Reload
          </button>
          <a href={downloadUrl} className="cs-btn cs-btn-compact" download>
            Download
          </a>
        </div>
      </div>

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
            <a href={downloadUrl} className="cs-btn cs-btn-compact cs-btn-primary" download>
              Download HTML
            </a>
          </div>
        </div>
      ) : preparedHtml === null ? (
        <div className="cs-html-loading" aria-busy="true">
          Loading interactive HTML output…
        </div>
      ) : (
        <iframe
          key={`${downloadUrl}-${reloadNonce}`}
          srcDoc={preparedHtml}
          title={title}
          className={frameClass}
          sandbox="allow-scripts allow-downloads"
        />
      )}
    </div>
  );
}
