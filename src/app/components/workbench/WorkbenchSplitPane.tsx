"use client";

import { useRef, type ReactNode } from "react";

export const WORKBENCH_SPLIT_STORAGE_KEY = "shimshimma-workbench-split";
export const WORKBENCH_LAYOUT_STORAGE_KEY = "shimshimma-workbench-layout";
export const WORKBENCH_RAIL_STORAGE_KEY = "shimshimma-workbench-rail";

export default function WorkbenchSplitPane({
  layoutMode = "split",
  splitPercent = 50,
  onSplitPercentChange,
  left,
  right,
  leftLabel,
  rightLabel,
}: {
  layoutMode?: "split" | "stack";
  splitPercent?: number;
  onSplitPercentChange?: (pct: number) => void;
  left: ReactNode;
  right: ReactNode;
  leftLabel?: string;
  rightLabel?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const clampedPct = Math.min(72, Math.max(28, splitPercent));

  const persistSplit = (nextPct: number) => {
    const rounded = Math.round(Math.min(72, Math.max(28, nextPct)));
    onSplitPercentChange?.(rounded);
    try {
      localStorage.setItem(WORKBENCH_SPLIT_STORAGE_KEY, String(rounded));
    } catch {
      // ignore storage errors
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (layoutMode !== "split") return;
    draggingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    persistSplit(pct);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore release errors
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (layoutMode !== "split") return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      persistSplit(clampedPct - 4);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      persistSplit(clampedPct + 4);
    }
  };

  if (layoutMode === "stack") {
    return (
      <div className="cs-split-stack">
        <div className="cs-split-col" aria-label={leftLabel}>
          {left}
        </div>
        <div className="cs-split-col" aria-label={rightLabel}>
          {right}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="cs-split-pane"
      style={{ ["--split-w" as string]: `${clampedPct}%` }}
    >
      <div className="cs-split-col" aria-label={leftLabel}>
        {left}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize panes"
        aria-valuemin={28}
        aria-valuemax={72}
        aria-valuenow={Math.round(clampedPct)}
        className="cs-split-divider"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onKeyDown={handleKeyDown}
      />
      <div className="cs-split-col" aria-label={rightLabel}>
        {right}
      </div>
    </div>
  );
}
