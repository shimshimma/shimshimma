"use client";

import { useEffect, useRef, useState } from "react";
import type { LibraryAsset } from "@/core/library";
import { formatBytes, formatFriendlyTime } from "@/core/ui-labels";
import HtmlArtifactPreview from "./HtmlArtifactPreview";
import { useFocusTrap } from "./useFocusTrap";

const IGNORED_ARROW_TAGS = new Set(["VIDEO", "AUDIO", "INPUT", "TEXTAREA", "SELECT"]);

export default function AssetQuickLook({
  asset,
  onClose,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
}: {
  asset: LibraryAsset;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  hasPrev?: boolean;
  hasNext?: boolean;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [noteText, setNoteText] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);

  useFocusTrap(dialogRef, onClose);

  const mime = (asset.mime_type || "").toLowerCase();
  const isSvg = mime === "image/svg+xml";
  const isPdf = mime === "application/pdf";
  const isHtml = mime === "text/html" || mime.startsWith("text/html;") || mime === "application/xhtml+xml";
  const showFallback =
    !asset.inline_url ||
    asset.category === "file" ||
    (asset.category === "document" && !isSvg && !isPdf && !isHtml);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const activeTag = document.activeElement?.tagName ?? "";
      if (IGNORED_ARROW_TAGS.has(activeTag)) return;
      if (e.key === "ArrowLeft" && hasPrev && onPrev) {
        e.preventDefault();
        onPrev();
      } else if (e.key === "ArrowRight" && hasNext && onNext) {
        e.preventDefault();
        onNext();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasNext, hasPrev, onNext, onPrev]);

  useEffect(() => {
    if (asset.category !== "note" || !asset.inline_url) {
      setNoteText(null);
      setNoteError(null);
      return;
    }
    let cancelled = false;
    setNoteText(null);
    setNoteError(null);
    fetch(asset.inline_url)
      .then((res) => {
        if (!res.ok) throw new Error(`Preview unavailable (${res.status})`);
        return res.text();
      })
      .then((txt) => {
        if (!cancelled) setNoteText(txt.slice(0, 24_000));
      })
      .catch((err) => {
        if (!cancelled) {
          setNoteError(err instanceof Error ? err.message : "Unable to load preview.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [asset.artifact_id, asset.category, asset.inline_url]);

  return (
    <div
      className="cs-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="quicklook-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="cs-modal cs-quicklook-modal">
        <div className="cs-drawer-head">
          <div className="cs-minw-0">
            <h2 id="quicklook-title" className="cs-h2 cs-break-word">
              {asset.title}
            </h2>
            <div className="cs-meta cs-mt-xxs cs-tabular">
              {asset.source_tool} · {asset.source_task} · {formatBytes(asset.byte_size)} ·{" "}
              <span suppressHydrationWarning>{formatFriendlyTime(asset.created_at)}</span>
            </div>
          </div>
          <div className="cs-inline-actions">
            {hasPrev && onPrev && (
              <button
                type="button"
                className="cs-btn cs-btn-quiet"
                onClick={onPrev}
                aria-label="Previous output"
              >
                ← Prev
              </button>
            )}
            {hasNext && onNext && (
              <button
                type="button"
                className="cs-btn cs-btn-quiet"
                onClick={onNext}
                aria-label="Next output"
              >
                Next →
              </button>
            )}
            <button type="button" className="cs-btn cs-btn-quiet" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="cs-preview-stage">
          {showFallback ? (
            <div className="cs-preview-fallback">
              <div className="cs-empty-heading">No inline preview available</div>
              <p className="cs-meta cs-empty-copy">
                <code>{asset.mime_type}</code> · {formatBytes(asset.byte_size)}
              </p>
              {asset.download_url && (
                <a href={asset.download_url} className="cs-btn cs-btn-primary cs-mt-sm" download>
                  Download file
                </a>
              )}
            </div>
          ) : asset.category === "video" ? (
            <video controls playsInline src={asset.inline_url} className="cs-preview-video" />
          ) : asset.category === "audio" ? (
            <div className="cs-preview-audio-wrap">
              <audio controls src={asset.inline_url} className="cs-preview-audio" />
            </div>
          ) : asset.category === "image" || isSvg ? (
            <img src={asset.inline_url} alt={asset.title} className="cs-preview-img" />
          ) : isHtml ? (
            <HtmlArtifactPreview
              downloadUrl={asset.download_url}
              title={asset.title}
              byteSize={asset.byte_size}
              heightClass="modal"
            />
          ) : isPdf ? (
            <iframe
              src={asset.inline_url}
              title={asset.title}
              className="cs-preview-pdf"
              sandbox="allow-same-origin"
            />
          ) : asset.category === "note" ? (
            noteError ? (
              <div className="cs-preview-fallback">
                <div className="cs-meta">{noteError}</div>
              </div>
            ) : (
              <pre className="cs-pre cs-preview-note">
                {noteText ?? asset.summary ?? "Loading preview…"}
              </pre>
            )
          ) : null}
        </div>

        <div className="cs-quicklook-foot">
          <div className="cs-meta">
            Created by <strong>{asset.source_client}</strong>
            {asset.target_client ? ` → ${asset.target_client}` : ""} · <code>{asset.mime_type}</code>
          </div>
          <div className="cs-inline-actions">
            {asset.watch_url && (
              <a
                href={asset.watch_url}
                target="_blank"
                rel="noopener noreferrer"
                className="cs-btn"
              >
                Watch externally ↗
              </a>
            )}
            {asset.download_url && (
              <a href={asset.download_url} className="cs-btn cs-btn-primary" download>
                Download
              </a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
