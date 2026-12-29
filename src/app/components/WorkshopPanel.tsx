"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  republishShimAction,
  toggleShimTierAction,
  uninstallShimAction,
  unpublishShimAction,
  updateShimPermissionAction,
  type ActionResult,
} from "@/app/actions";
import {
  MCP_ROLES,
  resolveEffectiveShimPermission,
  type McpRole,
  type ShimAccessClass,
  type ShimPermissionRule,
} from "@/mcp/policy";
import type { InstalledShim } from "@/runtime/store";
import { parseShimTiers } from "@/runtime/tiers";
import { classifyTaskPace, friendlyPaceLabel } from "@/core/task-pace";
import {
  SHIM_CATEGORIES,
  buildChatPromptExample,
  buildMcpSubmitTaskPayload,
  classifyShimCategory,
  extractExampleInputsObject,
  formatFriendlyTime,
  formatQuarantineCountdown,
  friendlyReadinessLabel,
  friendlyShimDescription,
  friendlyShimName,
  friendlyTaskName,
  isZeroCredentialShim,
  type ShimCategoryId,
} from "@/core/ui-labels";
import PlaywrightPlayground from "./workbench/PlaywrightPlayground";
import ShimQuickRun from "./workbench/ShimQuickRun";
import ShimZipUploadModal from "./workbench/ShimZipUploadModal";
import {
  WORKBENCH_LAYOUT_STORAGE_KEY,
  WORKBENCH_RAIL_STORAGE_KEY,
  WORKBENCH_SPLIT_STORAGE_KEY,
} from "./workbench/WorkbenchSplitPane";
import type { ShimWorkbenchMode } from "./StudioShell";
import { notifyStudioRefresh } from "./useStudioSync";

function isShimActive(shim: InstalledShim, perm?: ShimPermissionRule | null): boolean {
  return (
    shim.status === "published" &&
    shim.readiness_status === "ready" &&
    perm?.access_class !== "disabled"
  );
}

function playgroundKeyForShim(shimName: string): "playwright" | null {
  const slug = shimName.trim().toLowerCase();
  if (slug === "playwright" || slug === "playwright-recorder") return "playwright";
  return null;
}

function readinessDotClass(shim: InstalledShim, perm?: ShimPermissionRule | null): string {
  if (shim.status !== "published" || perm?.access_class === "disabled") return "cs-dot";
  if (shim.readiness_status === "ready") return "cs-dot cs-dot-ok";
  if (shim.readiness_status === "needs_secrets" || shim.readiness_status === "quarantined") {
    return "cs-dot cs-dot-warn";
  }
  return "cs-dot cs-dot-err";
}

function readinessText(shim: InstalledShim): string {
  if (shim.status !== "published") return "Paused";
  return friendlyReadinessLabel(shim.readiness_status);
}

export default function WorkshopPanel({
  canEdit,
  authProtected = false,
  shims,
  shimPermissions,
  selectedShimId,
  mode,
  popout = false,
  onSelectShim,
  onChangeMode,
  onRequestSignIn,
}: {
  canEdit: boolean;
  authProtected?: boolean;
  shims: InstalledShim[];
  shimPermissions: ShimPermissionRule[];
  selectedShimId: string | null;
  mode: ShimWorkbenchMode;
  popout?: boolean;
  onSelectShim: (shimVersionId: string | null, nextMode?: ShimWorkbenchMode) => void;
  onChangeMode: (nextMode: ShimWorkbenchMode) => void;
  onRequestSignIn?: () => void;
}) {
  const permBySlug = useMemo(
    () => new Map(shimPermissions.map((p) => [p.shim_name, p])),
    [shimPermissions],
  );
  const router = useRouter();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [shimScope, setShimScope] = useState<"active" | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<"all" | ShimCategoryId>("all");
  const [query, setQuery] = useState("");
  const [railCollapsed, setRailCollapsed] = useState<boolean>(popout);
  const [layoutMode, setLayoutMode] = useState<"split" | "stack">("split");
  const [splitPercent, setSplitPercent] = useState<number>(50);
  const [mobilePaneOpen, setMobilePaneOpen] = useState<boolean>(Boolean(selectedShimId) || popout);

  const [uploadOpen, setUploadOpen] = useState(false);

  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [banner, setBanner] = useState<ActionResult | null>(null);
  const [copiedPromptTask, setCopiedPromptTask] = useState<string | null>(null);
  const [copiedMcpTask, setCopiedMcpTask] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  // Hydrate persisted workbench preferences on client
  useEffect(() => {
    try {
      const savedSplit = Number(localStorage.getItem(WORKBENCH_SPLIT_STORAGE_KEY));
      if (Number.isFinite(savedSplit) && savedSplit >= 28 && savedSplit <= 72) {
        setSplitPercent(savedSplit);
      }
      const savedLayout = localStorage.getItem(WORKBENCH_LAYOUT_STORAGE_KEY);
      if (savedLayout === "stack" || savedLayout === "split") {
        setLayoutMode(savedLayout);
      }
      if (!popout) {
        const savedRail = localStorage.getItem(WORKBENCH_RAIL_STORAGE_KEY);
        if (savedRail === "collapsed") setRailCollapsed(true);
      }
    } catch {
      // ignore storage errors
    }
  }, [popout]);

  // Keyboard shortcuts: '/' focuses search, '[' toggles left catalog rail (modal & input safe)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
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
      if (e.key === "/") {
        e.preventDefault();
        if (railCollapsed) setRailCollapsed(false);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      } else if (e.key === "[") {
        e.preventDefault();
        setRailCollapsed((prev) => {
          const next = !prev;
          try {
            localStorage.setItem(WORKBENCH_RAIL_STORAGE_KEY, next ? "collapsed" : "expanded");
          } catch {
            // ignore
          }
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [railCollapsed]);

  const activeShims = useMemo(
    () => shims.filter((s) => isShimActive(s, permBySlug.get(s.shim_name) ?? null)),
    [shims, permBySlug],
  );

  const scopedShims = useMemo(
    () => (shimScope === "active" ? activeShims : shims),
    [shimScope, activeShims, shims],
  );

  const groupedShims = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = scopedShims.filter((s) => {
      const cat = classifyShimCategory(s.shim_name);
      if (categoryFilter !== "all" && cat !== categoryFilter) return false;
      if (q) {
        const hay = `${friendlyShimName(s.shim_name)} ${s.shim_name} ${friendlyShimDescription(
          s.shim_name,
          s.description,
        )} ${s.tasks.map((t) => `${t.name} ${friendlyTaskName(t.name)}`).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return SHIM_CATEGORIES.map((cat) => ({
      ...cat,
      items: filtered.filter((s) => classifyShimCategory(s.shim_name) === cat.id),
    })).filter((g) => g.items.length > 0);
  }, [categoryFilter, query, scopedShims]);

  const countsByCategory = useMemo(() => {
    const map: Record<string, number> = { all: scopedShims.length };
    for (const s of scopedShims) {
      const cat = classifyShimCategory(s.shim_name);
      map[cat] = (map[cat] ?? 0) + 1;
    }
    return map;
  }, [scopedShims]);

  // Resolve selected shim (default to first available shim on desktop so workbench is immediately alive)
  const resolvedShim = useMemo(() => {
    if (selectedShimId) {
      const exact = shims.find((s) => s.shim_version_id === selectedShimId);
      if (exact) return exact;
    }
    return scopedShims[0] ?? shims[0] ?? null;
  }, [selectedShimId, scopedShims, shims]);

  const effectiveMode: ShimWorkbenchMode = mode === "access" ? "access" : "try";

  const toggleRail = () => {
    setRailCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WORKBENCH_RAIL_STORAGE_KEY, next ? "collapsed" : "expanded");
      } catch {
        // ignore
      }
      return next;
    });
  };

  const toggleLayoutMode = () => {
    setLayoutMode((prev) => {
      const next = prev === "split" ? "stack" : "split";
      try {
        localStorage.setItem(WORKBENCH_LAYOUT_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  };

  const handleScopeChange = (nextScope: "active" | "all") => {
    setShimScope(nextScope);
    if (categoryFilter !== "all") {
      const nextList = nextScope === "active" ? activeShims : shims;
      const hasCategory = nextList.some((s) => classifyShimCategory(s.shim_name) === categoryFilter);
      if (!hasCategory) setCategoryFilter("all");
    }
  };

  const handleSelectRow = (shimVersionId: string) => {
    setConfirmRemoveId(null);
    setBanner(null);
    onSelectShim(shimVersionId, effectiveMode);
    setMobilePaneOpen(true);
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  };

  const handleZipUploaded = (result: { shimVersionId: string; message: string }) => {
    setUploadOpen(false);
    setBanner({ ok: true, message: result.message });
    onSelectShim(result.shimVersionId, "try");
    setMobilePaneOpen(true);
    notifyStudioRefresh();
    router.refresh();
  };

  const runAction = (fn: () => Promise<ActionResult>) => {
    setBanner(null);
    startTransition(async () => {
      const res = await fn();
      setBanner(res);
      notifyStudioRefresh();
      router.refresh();
    });
  };

  const handleCopyPrompt = async (shim: InstalledShim, taskName: string) => {
    const inputs = extractExampleInputsObject(shim.manifest_json, taskName);
    const text = buildChatPromptExample({ shimName: shim.shim_name, taskName, inputs });
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPromptTask(taskName);
      setTimeout(() => setCopiedPromptTask(null), 1800);
    } catch {
      setBanner({ ok: false, message: "Clipboard isn't available in this browser context." });
    }
  };

  const handleCopyMcpPayload = async (shim: InstalledShim, taskName: string) => {
    const inputs = extractExampleInputsObject(shim.manifest_json, taskName);
    const text = buildMcpSubmitTaskPayload({ shimName: shim.shim_name, taskName, inputs });
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMcpTask(taskName);
      setTimeout(() => setCopiedMcpTask(null), 1800);
    } catch {
      setBanner({ ok: false, message: "Clipboard isn't available in this browser context." });
    }
  };

  const selectedEffPerm = resolvedShim
    ? resolveEffectiveShimPermission(resolvedShim.shim_name, {
        dbRule: permBySlug.get(resolvedShim.shim_name) ?? null,
      })
    : null;

  const selectedTiers = resolvedShim
    ? parseShimTiers(
        resolvedShim.shim_version_id,
        resolvedShim.readiness_status,
        resolvedShim.readiness_report,
        { costClass: resolvedShim.cost_class },
      )
    : null;

  const selectedPlayground = resolvedShim ? playgroundKeyForShim(resolvedShim.shim_name) : null;
  const selectedPrimaryTask = resolvedShim?.tasks[0]?.name ?? "";

  const selectedQuarantine =
    resolvedShim &&
    resolvedShim.readiness_status === "quarantined" &&
    resolvedShim.readiness_report?.quarantine &&
    typeof resolvedShim.readiness_report.quarantine === "object" &&
    !Array.isArray(resolvedShim.readiness_report.quarantine)
      ? (resolvedShim.readiness_report.quarantine as {
          quarantine_until?: string;
          reason?: string;
          strike_count?: number;
          error_code?: string;
        })
      : null;

  const selectedSetupCmds =
    resolvedShim && Array.isArray(resolvedShim.readiness_report?.setup_commands)
      ? (resolvedShim.readiness_report.setup_commands as string[])
      : [];

  const popoutHref = resolvedShim
    ? `/?tab=shims&shim=${encodeURIComponent(resolvedShim.shim_version_id)}&mode=${effectiveMode}&popout=1`
    : "/?tab=shims&popout=1";

  return (
    <div
      className={`cs-workbench cs-fade-in${railCollapsed ? " cs-workbench-collapsed" : ""}${
        mobilePaneOpen ? " cs-workbench-mobile-detail" : ""
      }`}
    >
      {/* Left Catalog Rail */}
      <aside className="cs-workbench-rail" aria-label="Shims catalog">
        <div className="cs-rail-top">
          <div className="cs-rail-head">
            <h1 className="cs-h2">Shims</h1>
            <div className="cs-inline-actions">
              {canEdit && (
                <button
                  type="button"
                  className="cs-btn cs-btn-primary cs-btn-compact"
                  onClick={() => setUploadOpen(true)}
                >
                  Upload ZIP
                </button>
              )}
              <button
                type="button"
                className="cs-icon-btn"
                onClick={toggleRail}
                title="Collapse catalog rail ([)"
                aria-label="Collapse catalog rail"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M10 3.5L5.5 8L10 12.5"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          </div>

          <div className="cs-segmented cs-segmented-full" role="group" aria-label="Show active or all shims">
            <button
              type="button"
              aria-pressed={shimScope === "active"}
              onClick={() => handleScopeChange("active")}
            >
              Active <span className="cs-filter-count cs-tabular">{activeShims.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={shimScope === "all"}
              onClick={() => handleScopeChange("all")}
            >
              All <span className="cs-filter-count cs-tabular">{shims.length}</span>
            </button>
          </div>

          <input
            ref={searchInputRef}
            className="cs-input cs-rail-search"
            placeholder="Search shims… (/)"
            aria-label="Search shims"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />

          <div className="cs-rail-cats" role="group" aria-label="Filter shims by category">
            <button
              type="button"
              className="cs-rail-cat-btn"
              aria-pressed={categoryFilter === "all"}
              onClick={() => setCategoryFilter("all")}
            >
              All ({countsByCategory.all ?? 0})
            </button>
            {SHIM_CATEGORIES.filter((c) => (countsByCategory[c.id] ?? 0) > 0).map((cat) => (
              <button
                key={cat.id}
                type="button"
                className="cs-rail-cat-btn"
                aria-pressed={categoryFilter === cat.id}
                onClick={() => setCategoryFilter(cat.id)}
              >
                {cat.label} ({countsByCategory[cat.id]})
              </button>
            ))}
          </div>
        </div>

        <div className="cs-rail-list">
          {groupedShims.length === 0 ? (
            <div className="cs-rail-empty">
              <div className="cs-meta">No shims match this filter.</div>
              {(categoryFilter !== "all" || query.trim() !== "" || shimScope === "active") && (
                <button
                  type="button"
                  className="cs-link-btn cs-mt-xs"
                  onClick={() => {
                    setShimScope("all");
                    setCategoryFilter("all");
                    setQuery("");
                  }}
                >
                  Show all shims
                </button>
              )}
            </div>
          ) : (
            groupedShims.map((group) => (
              <div key={group.id} className="cs-rail-group">
                <div className="cs-eyebrow cs-rail-group-title">{group.label}</div>
                <div className="cs-rail-items">
                  {group.items.map((s) => {
                    const effPerm = canEdit
                      ? resolveEffectiveShimPermission(s.shim_name, {
                          dbRule: permBySlug.get(s.shim_name) ?? null,
                        })
                      : null;
                    const isSelected = resolvedShim?.shim_version_id === s.shim_version_id;

                    // Strictly <= 2 visual signals per row: 1 readiness dot + at most 1 exception label
                    const exceptionLabel =
                      s.status !== "published"
                        ? "Paused"
                        : s.readiness_status === "needs_secrets"
                          ? "Needs key"
                          : s.readiness_status === "quarantined"
                            ? "Quarantined"
                            : effPerm?.access_class === "disabled"
                              ? "Off"
                              : authProtected && effPerm?.access_class === "protected"
                                ? "Protected"
                                : null;

                    return (
                      <button
                        key={s.shim_version_id}
                        type="button"
                        className="cs-rail-item"
                        data-selected={isSelected ? "true" : undefined}
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => handleSelectRow(s.shim_version_id)}
                      >
                        <span
                          className={readinessDotClass(s, permBySlug.get(s.shim_name) ?? null)}
                          aria-hidden="true"
                        />
                        <span className="cs-rail-item-copy">
                          <span className="cs-rail-item-name">{friendlyShimName(s.shim_version_id)}</span>
                          <span className="cs-rail-item-sub">
                            {friendlyShimDescription(s.shim_version_id, s.description)}
                          </span>
                        </span>
                        {exceptionLabel && <span className="cs-rail-item-flag">{exceptionLabel}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Right Workbench Pane */}
      <section className="cs-workbench-main" aria-label="Shim workbench">
        {/* Mobile Back Bar */}
        <div className="cs-mobile-back-bar">
          <button
            type="button"
            className="cs-link-btn"
            onClick={() => {
              setMobilePaneOpen(false);
            }}
          >
            ← All shims
          </button>
          {resolvedShim && (
            <span className="cs-meta">{friendlyShimName(resolvedShim.shim_version_id)}</span>
          )}
        </div>

        {!resolvedShim ? (
          <div className="cs-empty">
            <div className="cs-empty-heading">No shims installed</div>
            <p className="cs-meta cs-empty-copy">
              Upload a shim <code>.zip</code> package containing <code>shim.json</code> to make it available
              through the connector.
            </p>
            {canEdit && (
              <div className="cs-empty-actions">
                <button
                  type="button"
                  className="cs-btn cs-btn-primary"
                  onClick={() => setUploadOpen(true)}
                >
                  Upload ZIP
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Sticky Workbench Header */}
            <header className="cs-workbench-head">
              <div className="cs-workbench-head-top">
                <div className="cs-workbench-title-group">
                  {railCollapsed && (
                    <button
                      type="button"
                      className="cs-icon-btn cs-hide-mobile"
                      onClick={toggleRail}
                      title="Expand catalog rail ([)"
                      aria-label="Expand catalog rail"
                    >
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path
                          d="M6 3.5L10.5 8L6 12.5"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
                  <div className="cs-minw-0">
                    <div className="cs-inline-actions">
                      <h2 className="cs-h2">{friendlyShimName(resolvedShim.shim_version_id)}</h2>
                      <span className="cs-status-text">
                        <span
                          className={readinessDotClass(
                            resolvedShim,
                            permBySlug.get(resolvedShim.shim_name) ?? null,
                          )}
                          aria-hidden="true"
                        />
                        <span>{readinessText(resolvedShim)}</span>
                      </span>
                    </div>
                    <p className="cs-meta cs-mt-xxs">
                      {friendlyShimDescription(resolvedShim.shim_version_id, resolvedShim.description)}
                    </p>
                  </div>
                </div>

                <div className="cs-inline-actions">
                  {selectedPrimaryTask && (
                    <>
                      <button
                        type="button"
                        className="cs-btn cs-btn-quiet"
                        onClick={() => void handleCopyPrompt(resolvedShim, selectedPrimaryTask)}
                      >
                        {copiedPromptTask === selectedPrimaryTask ? "Prompt copied" : "Copy prompt"}
                      </button>
                      <button
                        type="button"
                        className="cs-btn cs-btn-quiet"
                        onClick={() => void handleCopyMcpPayload(resolvedShim, selectedPrimaryTask)}
                      >
                        {copiedMcpTask === selectedPrimaryTask ? "JSON copied" : "Copy JSON"}
                      </button>
                    </>
                  )}
                  {canEdit && (
                    <a
                      className="cs-btn cs-btn-primary"
                      href={`/api/shims/${encodeURIComponent(resolvedShim.shim_version_id)}/download`}
                      download
                    >
                      Download ZIP
                    </a>
                  )}
                  {effectiveMode === "try" && (
                    <button
                      type="button"
                      className="cs-btn cs-btn-quiet cs-hide-narrow"
                      onClick={toggleLayoutMode}
                      title="Switch between side-by-side split and stacked layout"
                    >
                      {layoutMode === "split" ? "Stack" : "Split"}
                    </button>
                  )}
                  {!popout && (
                    <a
                      href={popoutHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="cs-btn cs-btn-quiet"
                      title="Open this shim in a companion monitor window"
                    >
                      Pop out ↗
                    </a>
                  )}
                </div>
              </div>

              {/* 2 Clean Workbench Modes (role="tablist" + aria-selected ONLY) */}
              <div className="cs-workbench-tabs" role="tablist" aria-label="Shim workbench modes">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === "try"}
                  className="cs-filter-btn"
                  onClick={() => onChangeMode("try")}
                >
                  Try
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === "access"}
                  className="cs-filter-btn"
                  onClick={() => onChangeMode("access")}
                >
                  Access &amp; Health
                </button>
              </div>
            </header>

            <div className="cs-workbench-body">
              {banner && (
                <div
                  role="status"
                  aria-live="polite"
                  className={`cs-feedback cs-mb-md ${banner.ok ? "cs-feedback-ok" : "cs-feedback-err"}`}
                >
                  {banner.message}
                </div>
              )}

              {/* MODE 1: TRY */}
              {effectiveMode === "try" && (
                <div className="cs-stack-lg">
                  {resolvedShim.readiness_status === "needs_secrets" && (
                    <div className="cs-notice cs-mb-0">
                      <div className="cs-notice-title">Needs key</div>
                      <div className="cs-meta">
                        {canEdit &&
                        Array.isArray(resolvedShim.readiness_report?.missing_secrets) &&
                        resolvedShim.readiness_report.missing_secrets.length > 0
                          ? `Missing environment variable${
                              resolvedShim.readiness_report.missing_secrets.length === 1 ? "" : "s"
                            }: ${(resolvedShim.readiness_report.missing_secrets as string[]).join(", ")}.`
                          : "This shim requires an environment key before it can run."}
                      </div>
                    </div>
                  )}

                  {canEdit ? (
                    selectedPlayground === "playwright" ? (
                      <PlaywrightPlayground
                        layoutMode={layoutMode}
                        splitPercent={splitPercent}
                        onSplitPercentChange={setSplitPercent}
                      />
                    ) : (
                      <ShimQuickRun
                        key={resolvedShim.shim_version_id}
                        shim={resolvedShim}
                        layoutMode={layoutMode}
                        splitPercent={splitPercent}
                        onSplitPercentChange={setSplitPercent}
                      />
                    )
                  ) : (
                    <section className="cs-card-soft cs-stack-sm">
                      <div className="cs-label cs-mb-0">Available actions</div>
                      <div className="cs-chip-row">
                        {resolvedShim.tasks.map((t) => (
                          <span key={t.name} className="cs-pill cs-pill-task">
                            {friendlyTaskName(t.name)}
                          </span>
                        ))}
                      </div>
                      {onRequestSignIn && (
                        <div>
                          <button type="button" className="cs-btn cs-btn-primary" onClick={onRequestSignIn}>
                            Sign in to run shims
                          </button>
                        </div>
                      )}
                    </section>
                  )}

                  {resolvedShim.tasks.length > 0 && (
                    <details className="cs-disclosure">
                      <summary>All actions ({resolvedShim.tasks.length})</summary>
                      <div className="cs-stack-sm">
                        {resolvedShim.tasks.map((t) => (
                          <div key={t.name} className="cs-task-copy-row">
                            <div className="cs-minw-0">
                              <div className="cs-task-copy-name">{friendlyTaskName(t.name)}</div>
                              {t.description && <div className="cs-meta">{t.description}</div>}
                            </div>
                            <div className="cs-inline-actions">
                              <button
                                type="button"
                                className="cs-btn cs-btn-quiet"
                                onClick={() => void handleCopyPrompt(resolvedShim, t.name)}
                              >
                                {copiedPromptTask === t.name ? "Copied" : "Copy prompt"}
                              </button>
                              <button
                                type="button"
                                className="cs-btn cs-btn-quiet"
                                onClick={() => void handleCopyMcpPayload(resolvedShim, t.name)}
                              >
                                {copiedMcpTask === t.name ? "Copied" : "Request JSON"}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              )}

              {/* MODE 2: ACCESS & HEALTH */}
              {effectiveMode === "access" && (
                <div className="cs-stack-lg">
                  <section className="cs-card-soft cs-stack-xs">
                    <div className="cs-label cs-mb-0">Readiness &amp; runtime</div>
                    <div className="cs-inline-actions cs-meta cs-tabular">
                      <span>
                        Status: <strong>{readinessText(resolvedShim)}</strong>
                      </span>
                      <span>·</span>
                      <span>
                        Pace:{" "}
                        <strong>
                          {friendlyPaceLabel(
                            classifyTaskPace({
                              shimName: resolvedShim.shim_name,
                              taskName: selectedPrimaryTask,
                              approvalRule:
                                typeof resolvedShim.manifest_json?.approval_rule === "string"
                                  ? resolvedShim.manifest_json.approval_rule
                                  : undefined,
                              runtime: resolvedShim.runtime,
                            }).pace,
                          )}
                        </strong>
                      </span>
                      <span>·</span>
                      <span>{isZeroCredentialShim(resolvedShim.shim_name) ? "Zero-key" : "API key / AWS"}</span>
                      <span>·</span>
                      <span>
                        ID: <code>{resolvedShim.shim_version_id}</code>
                      </span>
                      <span>·</span>
                      <span>
                        Runtime: <code>{resolvedShim.runtime}</code> (rev {resolvedShim.revision})
                      </span>
                    </div>
                  </section>

                  {selectedQuarantine && (
                    <div className="cs-notice cs-mb-0">
                      <div className="cs-notice-title">
                        Quarantined · retries {formatQuarantineCountdown(selectedQuarantine.quarantine_until)}
                      </div>
                      {selectedQuarantine.reason && <div className="cs-meta">{selectedQuarantine.reason}</div>}
                    </div>
                  )}

                  {selectedSetupCmds.length > 0 && (
                    <div>
                      <div className="cs-label">Setup command</div>
                      <pre className="cs-pre">{selectedSetupCmds.join("\n")}</pre>
                    </div>
                  )}

                  {canEdit && selectedEffPerm && selectedTiers ? (
                    <>
                      <section className="cs-stack-sm">
                        <div className="cs-label cs-mb-0">
                          {authProtected ? "Connector access & roles" : "Connector availability"}
                        </div>
                        {!authProtected && (
                          <p className="cs-meta">
                            Sign-in is off, so all enabled shims are open. Turn on sign-in in Settings to require roles
                            or mark shims as protected.
                          </p>
                        )}
                        <div className="cs-policy-controls">
                          <div
                            className="cs-segmented"
                            role="group"
                            aria-label={`Connector access for ${resolvedShim.shim_name}`}
                          >
                            {(
                              authProtected
                                ? ([
                                    { id: "open", label: "Open" },
                                    { id: "protected", label: "Protected" },
                                    { id: "disabled", label: "Connector off" },
                                  ] as Array<{ id: ShimAccessClass; label: string }>)
                                : ([
                                    { id: "open", label: "Enabled" },
                                    { id: "disabled", label: "Connector off" },
                                  ] as Array<{ id: ShimAccessClass; label: string }>)
                            ).map((opt) => {
                              const isActive = authProtected
                                ? selectedEffPerm.access_class === opt.id
                                : opt.id === "disabled"
                                  ? selectedEffPerm.access_class === "disabled"
                                  : selectedEffPerm.access_class !== "disabled";
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  disabled={isPending}
                                  aria-pressed={isActive}
                                  onClick={() =>
                                    runAction(() =>
                                      updateShimPermissionAction({
                                        shimName: resolvedShim.shim_name,
                                        accessClass: opt.id,
                                        minRole:
                                          opt.id === "protected" && selectedEffPerm.min_role === "free"
                                            ? "protected"
                                            : opt.id === "open" && selectedEffPerm.min_role === "protected"
                                              ? "free"
                                              : selectedEffPerm.min_role,
                                        paidMinRole: selectedEffPerm.paid_min_role,
                                        allowAnonymous:
                                          opt.id === "disabled" ? false : selectedEffPerm.allow_anonymous,
                                        requiredScopes: selectedEffPerm.required_scopes,
                                        notes: selectedEffPerm.notes,
                                      }),
                                    )
                                  }
                                >
                                  {opt.label}
                                </button>
                              );
                            })}
                          </div>

                          {authProtected && (
                            <>
                              <button
                                type="button"
                                className={`cs-btn ${selectedEffPerm.allow_anonymous ? "cs-btn-ok" : "cs-btn-quiet"}`}
                                disabled={isPending || selectedEffPerm.access_class === "disabled"}
                                aria-pressed={selectedEffPerm.allow_anonymous}
                                onClick={() =>
                                  runAction(() =>
                                    updateShimPermissionAction({
                                      shimName: resolvedShim.shim_name,
                                      accessClass: selectedEffPerm.access_class,
                                      minRole: selectedEffPerm.min_role,
                                      paidMinRole: selectedEffPerm.paid_min_role,
                                      allowAnonymous: !selectedEffPerm.allow_anonymous,
                                      requiredScopes: selectedEffPerm.required_scopes,
                                      notes: selectedEffPerm.notes,
                                    }),
                                  )
                                }
                              >
                                {selectedEffPerm.allow_anonymous ? "No-auth: On" : "No-auth: Off"}
                              </button>

                              <label className="cs-inline-select">
                                <span className="cs-meta">Min role</span>
                                <select
                                  className="cs-input cs-select-compact"
                                  disabled={isPending}
                                  value={selectedEffPerm.min_role}
                                  onChange={(e) =>
                                    runAction(() =>
                                      updateShimPermissionAction({
                                        shimName: resolvedShim.shim_name,
                                        accessClass: selectedEffPerm.access_class,
                                        minRole: e.target.value as McpRole,
                                        paidMinRole: selectedEffPerm.paid_min_role,
                                        allowAnonymous: selectedEffPerm.allow_anonymous,
                                        requiredScopes: selectedEffPerm.required_scopes,
                                        notes: selectedEffPerm.notes,
                                      }),
                                    )
                                  }
                                >
                                  {MCP_ROLES.map((r) => (
                                    <option key={r} value={r}>
                                      {r}
                                    </option>
                                  ))}
                                </select>
                              </label>

                              {selectedTiers.paid.supported && (
                                <label className="cs-inline-select">
                                  <span className="cs-meta">Paid role</span>
                                  <select
                                    className="cs-input cs-select-compact"
                                    disabled={isPending}
                                    value={selectedEffPerm.paid_min_role}
                                    onChange={(e) =>
                                      runAction(() =>
                                        updateShimPermissionAction({
                                          shimName: resolvedShim.shim_name,
                                          accessClass: selectedEffPerm.access_class,
                                          minRole: selectedEffPerm.min_role,
                                          paidMinRole: e.target.value as McpRole,
                                          allowAnonymous: selectedEffPerm.allow_anonymous,
                                          requiredScopes: selectedEffPerm.required_scopes,
                                          notes: selectedEffPerm.notes,
                                        }),
                                      )
                                    }
                                  >
                                    {MCP_ROLES.map((r) => (
                                      <option key={r} value={r}>
                                        {r}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              )}
                            </>
                          )}
                        </div>
                      </section>

                      {selectedTiers.paid.supported && (
                        <section className="cs-stack-sm">
                          <div className="cs-label cs-mb-0">Tier quotas</div>
                          {(["free", "paid"] as const).map((tierKey) => {
                            const tState = selectedTiers[tierKey];
                            if (!tState.supported) return null;
                            const label = tierKey === "free" ? "Free tier" : "Paid tier";
                            return (
                              <div key={tierKey} className="cs-tier-row">
                                <div className="cs-minw-0">
                                  <div className="cs-tier-title">{label}</div>
                                  <div className="cs-meta">
                                    {tState.quarantined && tState.quarantine
                                      ? `Quarantined · retries ${formatQuarantineCountdown(tState.quarantine.quarantine_until)}`
                                      : tState.enabled
                                        ? "Active"
                                        : "Disabled"}
                                  </div>
                                </div>
                                <div
                                  className="cs-segmented"
                                  role="group"
                                  aria-label={`${label} for ${resolvedShim.shim_version_id}`}
                                >
                                  <button
                                    type="button"
                                    disabled={isPending}
                                    aria-pressed={tState.enabled}
                                    onClick={() =>
                                      runAction(() =>
                                        toggleShimTierAction({
                                          shimVersionId: resolvedShim.shim_version_id,
                                          tier: tierKey,
                                          enabled: true,
                                        }),
                                      )
                                    }
                                  >
                                    On
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isPending}
                                    aria-pressed={!tState.enabled}
                                    onClick={() =>
                                      runAction(() =>
                                        toggleShimTierAction({
                                          shimVersionId: resolvedShim.shim_version_id,
                                          tier: tierKey,
                                          enabled: false,
                                        }),
                                      )
                                    }
                                  >
                                    Off
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </section>
                      )}

                      <section className="cs-stack-sm">
                        <div className="cs-label cs-mb-0">Lifecycle</div>
                        <div className="cs-inline-actions">
                          {resolvedShim.status === "published" ? (
                            <button
                              type="button"
                              className="cs-btn"
                              disabled={isPending}
                              onClick={() =>
                                runAction(() =>
                                  unpublishShimAction({ shimVersionId: resolvedShim.shim_version_id }),
                                )
                              }
                            >
                              Pause shim
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="cs-btn cs-btn-ok"
                              disabled={isPending}
                              onClick={() =>
                                runAction(() =>
                                  republishShimAction({ shimVersionId: resolvedShim.shim_version_id }),
                                )
                              }
                            >
                              Resume shim
                            </button>
                          )}

                          {confirmRemoveId === resolvedShim.shim_version_id ? (
                            <>
                              <button
                                type="button"
                                className="cs-btn cs-btn-danger"
                                disabled={isPending}
                                onClick={() => {
                                  setConfirmRemoveId(null);
                                  onSelectShim(null);
                                  runAction(() =>
                                    uninstallShimAction({ shimVersionId: resolvedShim.shim_version_id }),
                                  );
                                }}
                              >
                                Confirm remove
                              </button>
                              <button
                                type="button"
                                className="cs-btn cs-btn-quiet"
                                disabled={isPending}
                                onClick={() => setConfirmRemoveId(null)}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="cs-btn cs-btn-danger"
                              disabled={isPending}
                              onClick={() => setConfirmRemoveId(resolvedShim.shim_version_id)}
                            >
                              Uninstall
                            </button>
                          )}
                        </div>
                      </section>

                      {resolvedShim.recent_revisions.length > 0 && (
                        <section className="cs-stack-sm">
                          <div className="cs-label cs-mb-0">Revision history</div>
                          <div className="cs-stack-xs">
                            {resolvedShim.recent_revisions.slice(0, 6).map((rev) => (
                              <div key={rev.revision} className="cs-revision-row">
                                <span>
                                  v{rev.revision} · {rev.action}
                                  {rev.diff_summary ? ` — ${rev.diff_summary}` : ""}
                                </span>
                                <div className="cs-inline-actions">
                                  <span className="cs-meta cs-tabular" suppressHydrationWarning>
                                    {formatFriendlyTime(rev.created_at)}
                                  </span>
                                  {rev.revision !== resolvedShim.revision && (
                                    <button
                                      type="button"
                                      className="cs-link-btn"
                                      disabled={isPending}
                                      onClick={() =>
                                        runAction(() =>
                                          republishShimAction({
                                            shimVersionId: resolvedShim.shim_version_id,
                                            targetRevision: rev.revision,
                                          }),
                                        )
                                      }
                                    >
                                      Restore
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </section>
                      )}
                    </>
                  ) : (
                    <div className="cs-card-soft">
                      <p className="cs-meta">
                        Sign in as an operator to change connector exposure, roles, tier quotas, or lifecycle state.
                      </p>
                      {onRequestSignIn && (
                        <button
                          type="button"
                          className="cs-btn cs-btn-primary cs-mt-sm"
                          onClick={onRequestSignIn}
                        >
                          Sign in
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </section>

      {canEdit && uploadOpen && (
        <ShimZipUploadModal
          onClose={() => setUploadOpen(false)}
          onUploaded={handleZipUploaded}
        />
      )}
    </div>
  );
}
