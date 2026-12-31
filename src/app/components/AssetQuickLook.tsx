"use client";

import { useEffect, useRef } from "react";
import type { LibraryAsset } from "@/core/library";
import { isPreviewableMime } from "@/core/media";
import { formatBytes, formatFriendlyTime } from "@/core/ui-labels";
import MediaPreview from "./MediaPreview";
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

  useFocusTrap(dialogRef, onClose);

  const canPreview = Boolean(asset.inline_url || asset.download_url) && isPreviewableMime(asset.mime_type);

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
          {!canPreview ? (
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
          ) : (
            <MediaPreview
              source={{
                name: asset.title,
                mimeType: asset.mime_type,
                byteSize: asset.byte_size,
                inlineUrl: asset.inline_url,
                downloadUrl: asset.download_url,
                fallbackText: asset.summary,
              }}
              variant="modal"
            />
          )}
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
