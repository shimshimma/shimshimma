"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { LibraryAsset } from "@/core/library";
import { isHtmlMime, isPdfMime, type AssetCategory } from "@/core/media";
import { formatBadgeFromMime, formatBytes, formatFriendlyTime } from "@/core/ui-labels";
import AssetQuickLook from "./AssetQuickLook";

function assetBadgeTone(asset: LibraryAsset): string {
  if (isHtmlMime(asset.mime_type)) return "plum";
  if (isPdfMime(asset.mime_type)) return "accent";
  if (asset.category === "video") return "cobalt";
  if (asset.category === "audio") return "ochre";
  if (asset.category === "image") return "sage";
  return "neutral";
}

const CATEGORY_FILTERS: Array<{ id: "all" | AssetCategory; label: string }> = [
  { id: "all", label: "All" },
  { id: "video", label: "Videos" },
  { id: "audio", label: "Audio" },
  { id: "document", label: "Documents" },
  { id: "image", label: "Images" },
  { id: "note", label: "Notes" },
  { id: "file", label: "Files" },
];

export default function AssetsLibrary({
  assets,
  canEdit,
}: {
  assets: LibraryAsset[];
  canEdit: boolean;
}) {
  const [category, setCategory] = useState<"all" | AssetCategory>("all");
  const [viewMode, setViewMode] = useState<"list" | "cards">("list");
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable ||
        document.querySelector('[aria-modal="true"]')
      ) {
        return;
      }
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const countsByCategory = useMemo(() => {
    const map: Record<string, number> = { all: assets.length };
    for (const a of assets) {
      map[a.category] = (map[a.category] ?? 0) + 1;
    }
    return map;
  }, [assets]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return assets.filter((a) => {
      if (category !== "all" && a.category !== category) return false;
      if (q) {
        const hay = `${a.title} ${a.source_tool} ${a.source_task} ${a.mime_type} ${a.summary ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [assets, category, query]);

  const activeIndex = useMemo(
    () => (activeId ? filtered.findIndex((a) => a.artifact_id === activeId) : -1),
    [activeId, filtered],
  );
  const activeAsset = activeIndex >= 0 ? filtered[activeIndex] ?? null : null;

  if (assets.length === 0) {
    return (
      <div className="cs-empty">
        <div className="cs-meta">No outputs yet.</div>
      </div>
    );
  }

  return (
    <div className="cs-stack-md">
      <div className="cs-toolbar cs-toolbar-compact">
        <div className="cs-filters" role="group" aria-label="Filter outputs by type">
          {CATEGORY_FILTERS.filter((f) => f.id === "all" || (countsByCategory[f.id] ?? 0) > 0).map((f) => (
            <button
              key={f.id}
              type="button"
              className="cs-filter-btn"
              aria-pressed={category === f.id}
              onClick={() => setCategory(f.id)}
            >
              {f.label}
              <span className="cs-filter-count cs-tabular">{countsByCategory[f.id] ?? 0}</span>
            </button>
          ))}
        </div>

        <div className="cs-toolbar-controls">
          <input
            ref={searchRef}
            className="cs-input cs-toolbar-search"
            placeholder="Search outputs… (/)"
            aria-label="Search generated outputs"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="cs-segmented" role="group" aria-label="Outputs layout">
            <button
              type="button"
              aria-pressed={viewMode === "list"}
              onClick={() => setViewMode("list")}
            >
              List
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "cards"}
              onClick={() => setViewMode("cards")}
            >
              Cards
            </button>
          </div>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="cs-empty">
          <div className="cs-empty-heading">No outputs match that filter</div>
          <p className="cs-meta cs-empty-copy">Try another category or clear your search.</p>
          <div className="cs-empty-actions">
            <button
              type="button"
              className="cs-btn"
              onClick={() => {
                setCategory("all");
                setQuery("");
              }}
            >
              Reset filters
            </button>
          </div>
        </div>
      ) : viewMode === "list" ? (
        <div className="cs-list">
          {filtered.map((a) => (
            <div key={a.artifact_id} className="cs-row cs-output-row">
              <button
                type="button"
                className="cs-output-row-main"
                onClick={() => setActiveId(a.artifact_id)}
              >
                <div className="cs-output-title">
                  <span className={`cs-client-chip cs-tone-${assetBadgeTone(a)}`}>
                    {formatBadgeFromMime(a.mime_type, a.category)}
                  </span>{" "}
                  {a.title}
                </div>
                <div className="cs-meta cs-tabular">
                  {a.source_tool} · {formatBytes(a.byte_size)} ·{" "}
                  <span suppressHydrationWarning>{formatFriendlyTime(a.created_at)}</span>
                </div>
              </button>
              <div className="cs-inline-actions">
                <button
                  type="button"
                  className="cs-btn cs-btn-quiet"
                  onClick={() => setActiveId(a.artifact_id)}
                >
                  Quick Look
                </button>
                {canEdit && a.download_url && (
                  <a href={a.download_url} className="cs-btn" download>
                    Download
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="cs-asset-grid">
          {filtered.map((a) => (
            <article key={a.artifact_id} className="cs-output-card">
              <button
                type="button"
                className="cs-output-card-btn"
                onClick={() => setActiveId(a.artifact_id)}
              >
                <div className="cs-output-card-thumb">
                  {a.inline_url && (a.category === "image" || a.mime_type === "image/svg+xml") ? (
                    <img src={a.inline_url} alt={a.title} className="cs-output-card-img" />
                  ) : (
                    <span className="cs-eyebrow">{formatBadgeFromMime(a.mime_type, a.category)}</span>
                  )}
                </div>
                <div className="cs-output-card-body">
                  <div className="cs-output-title">{a.title}</div>
                  <div className="cs-meta cs-tabular">
                    {a.source_tool} · {formatBytes(a.byte_size)}
                  </div>
                </div>
              </button>
              <div className="cs-output-card-foot">
                <span className="cs-meta cs-tabular" suppressHydrationWarning>
                  {formatFriendlyTime(a.created_at)}
                </span>
                {canEdit && a.download_url && (
                  <a href={a.download_url} className="cs-link-btn" download>
                    Download
                  </a>
                )}
              </div>
            </article>
          ))}
        </div>
      )}

      {activeAsset && (
        <AssetQuickLook
          asset={activeAsset}
          onClose={() => setActiveId(null)}
          hasPrev={activeIndex > 0}
          hasNext={activeIndex >= 0 && activeIndex < filtered.length - 1}
          onPrev={() => {
            const prev = filtered[activeIndex - 1];
            if (prev) setActiveId(prev.artifact_id);
          }}
          onNext={() => {
            const next = filtered[activeIndex + 1];
            if (next) setActiveId(next.artifact_id);
          }}
        />
      )}
    </div>
  );
}
