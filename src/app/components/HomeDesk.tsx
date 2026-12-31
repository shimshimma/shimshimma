"use client";

import { Fragment, useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  approveHeldJobAction,
  delegateTaskAction,
  rejectHeldJobAction,
} from "@/app/actions";
import type { LibraryAsset } from "@/core/library";
import {
  classifyAssetCategory,
  isAudioMime,
  isHtmlMime,
  isImageMime,
  isPdfMime,
  isPreviewableMime,
  isVideoMime,
} from "@/core/media";
import type { ClientSummary, RunRecord, RunsSummaryResponse } from "@/core/runs-summary";
import {
  CANONICAL_COMPANIONS,
  classifyShimCategory,
  formatBadgeFromMime,
  formatBytes,
  formatDuration,
  formatFriendlyTime,
  friendlyClientName,
  friendlyShimCategoryLabel,
  friendlyShimName,
  friendlyStateLabel,
  friendlyTaskName,
} from "@/core/ui-labels";
import type { HealthCheckItem } from "@/core/workspace-status";
import AssetsLibrary from "./AssetsLibrary";
import { ShimmyAvatar } from "./BrandMarks";
import MediaPreview from "./MediaPreview";
import type { SettingsSectionId } from "./StudioShell";
import { notifyStudioRefresh } from "./useStudioSync";

type RunsSubView = "running" | "waiting" | "all" | "attention" | "outputs";
type RunStatusTone = "ok" | "active" | "delegated" | "warn" | "err" | "neutral";
type AccentTone = "cobalt" | "accent" | "ochre" | "sage" | "plum" | "neutral";

function pickPrimaryArtifact(run: RunRecord) {
  const arts = run.artifacts ?? [];
  if (arts.length === 0) return null;
  return (
    arts.find((a) => isHtmlMime(a.mime_type)) ??
    arts.find((a) => isVideoMime(a.mime_type)) ??
    arts.find((a) => isImageMime(a.mime_type)) ??
    arts.find((a) => isPdfMime(a.mime_type)) ??
    arts.find((a) => isAudioMime(a.mime_type)) ??
    arts.find((a) => isPreviewableMime(a.mime_type)) ??
    arts[0] ??
    null
  );
}

function matchesSubView(run: RunRecord, view: RunsSubView): boolean {
  if (view === "all") return true;
  const s = run.state.trim().toLowerCase();
  if (view === "running") {
    return s === "running" || s === "leased" || s === "queued" || s === "delegated";
  }
  if (view === "waiting") {
    return s === "held";
  }
  if (view === "attention") {
    return s === "failed" || s === "error" || s === "held" || s === "expired";
  }
  return true;
}

function getRunStatusTone(state: string): RunStatusTone {
  const s = state.trim().toLowerCase();
  if (s === "succeeded" || s === "completed" || s === "completed_ok") return "ok";
  if (s === "running" || s === "leased" || s === "queued") return "active";
  if (s === "delegated") return "delegated";
  if (s === "held") return "warn";
  if (s === "failed" || s === "error" || s === "expired") return "err";
  return "neutral";
}

function statusDotClass(tone: RunStatusTone): string {
  switch (tone) {
    case "ok":
      return "cs-dot cs-dot-ok";
    case "active":
      return "cs-dot cs-dot-accent cs-dot-pulse";
    case "delegated":
      return "cs-dot cs-dot-delegated";
    case "warn":
      return "cs-dot cs-dot-warn";
    case "err":
      return "cs-dot cs-dot-err";
    default:
      return "cs-dot";
  }
}

function getClientTone(clientId: string): AccentTone {
  const id = clientId.trim().toLowerCase();
  if (id.includes("gemini") || id.includes("google")) return "cobalt";
  if (id.includes("claude")) return "accent";
  if (id.includes("quick") || id.includes("amazon") || id.includes("muse")) return "ochre";
  if (id.includes("meta") || id.includes("chatgpt") || id.includes("copilot")) return "sage";
  if (id.includes("amplify") || id.includes("studio") || id.includes("antigravity") || id.includes("codex")) {
    return "plum";
  }
  return "neutral";
}

function getCategoryTone(shimVersionId: string): AccentTone {
  switch (classifyShimCategory(shimVersionId)) {
    case "ai_routing":
      return "plum";
    case "web_research":
      return "cobalt";
    case "documents_media":
      return "accent";
    default:
      return "sage";
  }
}

function baseShimSlug(shimVersionId: string): string {
  return shimVersionId.split("@")[0]?.trim().toLowerCase() || shimVersionId.trim().toLowerCase();
}

function formatExactTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatArtifactTag(run: RunRecord): string | null {
  const arts = run.artifacts ?? [];
  if (arts.length === 0) return null;
  if (arts.length === 1) {
    const first = arts[0];
    if (!first) return null;
    return formatBadgeFromMime(first.mime_type, classifyAssetCategory(first.mime_type));
  }
  return `${arts.length} files`;
}

function isInteractiveClickTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, a, input, select, textarea, label, summary"));
}

export default function HomeDesk({
  canEdit,
  runsData,
  assets,
  checks,
  popout = false,
  mcpUrl,
  onCopyMcp,
  copiedMcp,
  onGoShims,
  onOpenSettingsSection,
  onRequestSignIn,
}: {
  canEdit: boolean;
  runsData: RunsSummaryResponse;
  assets: LibraryAsset[];
  checks: HealthCheckItem[];
  popout?: boolean;
  mcpUrl: string | null;
  onCopyMcp?: () => void;
  copiedMcp?: boolean;
  onGoShims: () => void;
  onOpenSettingsSection: (section: SettingsSectionId) => void;
  onRequestSignIn?: () => void;
}) {
  const router = useRouter();
  const [targetClientId, setTargetClientId] = useState(runsData.clients[0]?.client_id || "claude");
  const [actionType, setActionType] = useState<"skill" | "flow" | "prompt">("skill");
  const [targetAction, setTargetAction] = useState("");
  const [prompt, setPrompt] = useState("");
  const [actionInputsJson, setActionInputsJson] = useState("");
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerFeedback, setComposerFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [heldFeedback, setHeldFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [subView, setSubView] = useState<RunsSubView>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [clientFilter, setClientFilter] = useState("all");
  const [toolFilter, setToolFilter] = useState("all");
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [openPreviewJobId, setOpenPreviewJobId] = useState<string | null>(null);
  const [selectedArtifactByJob, setSelectedArtifactByJob] = useState<Record<string, string>>({});
  const [copiedJobId, setCopiedJobId] = useState<string | null>(null);
  const [copiedIdJobId, setCopiedIdJobId] = useState<string | null>(null);
  const [isRefreshing, startRefresh] = useTransition();
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    if (!canEdit) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") {
        router.refresh();
      }
    }, 20_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        router.refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [canEdit, router]);

  const coreIssuesCount = useMemo(
    () => checks.filter((c) => !c.optional && !c.ok).length,
    [checks],
  );

  const attentionCount = (runsData.counts.failed ?? 0) + (runsData.counts.expired ?? 0);

  const connectedById = useMemo(() => {
    const map = new Map<string, ClientSummary>();
    for (const c of runsData.clients) map.set(c.client_id.toLowerCase(), c);
    return map;
  }, [runsData.clients]);

  const companionOptions = useMemo(() => {
    const seen = new Set<string>(CANONICAL_COMPANIONS.map((c) => c.id));
    const list: Array<{ id: string; label: string }> = [...CANONICAL_COMPANIONS];
    for (const client of runsData.clients) {
      const key = client.client_id.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ id: client.client_id, label: friendlyClientName(client.client_id) });
      }
    }
    return list;
  }, [runsData.clients]);

  const availableClients = useMemo(() => {
    if (!canEdit) return [];
    const map = new Map<string, string>();
    for (const r of runsData.runs) {
      const cid = r.client_id.trim();
      if (cid) map.set(cid.toLowerCase(), friendlyClientName(cid));
      if (r.target_client_id) {
        const tid = r.target_client_id.trim();
        if (tid) map.set(tid.toLowerCase(), friendlyClientName(tid));
      }
    }
    return Array.from(map.entries())
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [canEdit, runsData.runs]);

  const availableTools = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of runsData.runs) {
      const slug = baseShimSlug(r.shim_version_id);
      if (slug) map.set(slug, friendlyShimName(r.shim_version_id));
    }
    return Array.from(map.entries())
      .map(([slug, label]) => ({ slug, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [runsData.runs]);

  const hasExtraFilters =
    searchQuery.trim().length > 0 || clientFilter !== "all" || toolFilter !== "all";

  const visibleRuns = useMemo(() => {
    if (subView === "outputs") return [];
    const q = searchQuery.trim().toLowerCase();
    return runsData.runs.filter((r) => {
      if (!matchesSubView(r, subView)) return false;
      if (canEdit && clientFilter !== "all") {
        const matchesFrom = r.client_id.trim().toLowerCase() === clientFilter;
        const matchesTo = r.target_client_id?.trim().toLowerCase() === clientFilter;
        if (!matchesFrom && !matchesTo) return false;
      }
      if (toolFilter !== "all" && baseShimSlug(r.shim_version_id) !== toolFilter) {
        return false;
      }
      if (q) {
        const fields = [
          friendlyShimName(r.shim_version_id),
          r.shim_version_id,
          friendlyTaskName(r.task_name),
          r.task_name,
          friendlyStateLabel(r.state),
        ];
        if (canEdit) {
          fields.push(
            friendlyClientName(r.client_id),
            r.client_id,
            r.job_id,
            r.summary ?? "",
            r.error_message ?? "",
            r.error_hint ?? "",
          );
          if (r.target_client_id) {
            fields.push(friendlyClientName(r.target_client_id), r.target_client_id);
          }
        }
        if (!fields.some((f) => f.toLowerCase().includes(q))) {
          return false;
        }
      }
      return true;
    });
  }, [canEdit, clientFilter, runsData.runs, searchQuery, subView, toolFilter]);

  const resetFilters = () => {
    setSearchQuery("");
    setClientFilter("all");
    setToolFilter("all");
    if (subView !== "all") setSubView("all");
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setComposerFeedback(null);
    startTransition(async () => {
      const res = await delegateTaskAction({
        targetClientId,
        actionType,
        targetAction: actionType === "prompt" ? undefined : targetAction.trim() || undefined,
        actionInputsJson: actionInputsJson.trim() || undefined,
        prompt,
      });
      setComposerFeedback(res);
      if (res.ok) {
        setPrompt("");
        setTargetAction("");
        setActionInputsJson("");
        notifyStudioRefresh();
        router.refresh();
      }
    });
  };

  const colCount = canEdit ? 6 : 4;

  return (
    <div className="cs-fade-in">
      <header className="cs-page-head">
        <div>
          <h1 className="cs-display">Runs</h1>
        </div>
        <div className="cs-inline-actions">
          <button
            type="button"
            className={`cs-health-pill${coreIssuesCount > 0 ? " cs-health-pill-warn" : ""}`}
            onClick={() => onOpenSettingsSection("health")}
          >
            <span
              className={coreIssuesCount > 0 ? "cs-dot cs-dot-warn" : "cs-dot cs-dot-ok"}
              aria-hidden="true"
            />
            <span>
              {coreIssuesCount > 0
                ? `${coreIssuesCount} core issue${coreIssuesCount === 1 ? "" : "s"}`
                : "All systems ready"}
            </span>
          </button>

          {canEdit && (
            <button
              type="button"
              className="cs-btn cs-btn-quiet"
              onClick={() => setComposerOpen((cur) => !cur)}
              aria-expanded={composerOpen}
            >
              {composerOpen ? "Close handoff" : "Send task"}
            </button>
          )}

          {canEdit && (
            <button
              type="button"
              className="cs-btn cs-btn-quiet"
              disabled={isRefreshing}
              onClick={() => startRefresh(() => router.refresh())}
            >
              {isRefreshing ? "Refreshing…" : "Refresh"}
            </button>
          )}

          {!popout && (
            <a
              href="/?tab=runs&popout=1"
              target="_blank"
              rel="noopener noreferrer"
              className="cs-btn cs-btn-quiet"
              title="Open Runs in a dedicated companion monitor window"
            >
              Pop out Runs ↗
            </a>
          )}
        </div>
      </header>

      {/* Compact Color-Coded Live Ledger Strip */}
      <section className="cs-ledger cs-section-tight" aria-label="Live activity counters">
        <button
          type="button"
          className={`cs-ledger-card cs-ledger-card-accent${runsData.counts.active > 0 ? " cs-ledger-card-live" : ""}`}
          aria-pressed={subView === "running"}
          onClick={() => setSubView((cur) => (cur === "running" ? "all" : "running"))}
        >
          <span className="cs-ledger-head">
            <span
              className={`cs-dot cs-dot-accent${runsData.counts.active > 0 ? " cs-dot-pulse" : ""}`}
              aria-hidden="true"
            />
            <span className="cs-ledger-label">Running</span>
          </span>
          <span className="cs-ledger-value cs-tabular">{runsData.counts.active}</span>
          <span className="cs-ledger-sub">
            {runsData.counts.delegated > 0
              ? `${runsData.counts.delegated} handed off`
              : "Active right now"}
          </span>
        </button>

        <button
          type="button"
          className={`cs-ledger-card cs-ledger-card-warn${runsData.held_jobs.length > 0 ? " cs-ledger-card-live" : ""}`}
          aria-pressed={subView === "waiting"}
          onClick={() => setSubView((cur) => (cur === "waiting" ? "all" : "waiting"))}
        >
          <span className="cs-ledger-head">
            <span className="cs-dot cs-dot-warn" aria-hidden="true" />
            <span className="cs-ledger-label">Waiting on you</span>
          </span>
          <span
            className={`cs-ledger-value cs-tabular${runsData.held_jobs.length > 0 ? " cs-status-warn" : ""}`}
          >
            {runsData.held_jobs.length}
          </span>
          <span className="cs-ledger-sub">
            {runsData.held_jobs.length > 0 ? "Needs approval" : "All clear"}
          </span>
        </button>

        <button
          type="button"
          className="cs-ledger-card cs-ledger-card-ok"
          aria-pressed={subView === "all"}
          onClick={() => setSubView("all")}
        >
          <span className="cs-ledger-head">
            <span className="cs-dot cs-dot-ok" aria-hidden="true" />
            <span className="cs-ledger-label">Last 24h</span>
          </span>
          <span className="cs-ledger-value cs-tabular">{runsData.counts.last_24h}</span>
          <span className="cs-ledger-sub cs-tabular">
            {runsData.counts.succeeded} done
          </span>
        </button>

        <button
          type="button"
          className={`cs-ledger-card cs-ledger-card-err${attentionCount > 0 ? " cs-ledger-card-live" : ""}`}
          aria-pressed={subView === "attention"}
          onClick={() => setSubView((cur) => (cur === "attention" ? "all" : "attention"))}
        >
          <span className="cs-ledger-head">
            <span className="cs-dot cs-dot-err" aria-hidden="true" />
            <span className="cs-ledger-label">Needs attention</span>
          </span>
          <span
            className={`cs-ledger-value cs-tabular${attentionCount > 0 ? " cs-status-err" : ""}`}
          >
            {attentionCount}
          </span>
          <span className="cs-ledger-sub">
            {attentionCount > 0 ? "Failed & timed out" : "No errors"}
          </span>
        </button>
      </section>

      {/* On-demand Handoff Composer (Operator-only) */}
      {canEdit && composerOpen && (
        <section className="cs-section-tight" aria-label="Send task to assistant">
          <form className="cs-composer" onSubmit={handleSend}>
            <div className="cs-chip-row cs-mb-sm">
              <span className="cs-meta">Target</span>
              {companionOptions.map((c) => {
                const profile = connectedById.get(c.id.toLowerCase());
                const consumerOnly = Boolean(profile && !profile.accepts_delegations);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className="cs-companion-chip"
                    disabled={consumerOnly}
                    title={
                      consumerOnly
                        ? `${c.label} is request-only (update role in Settings → Connections)`
                        : undefined
                    }
                    aria-pressed={targetClientId === c.id}
                    onClick={() => setTargetClientId(c.id)}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>

            <div className="cs-composer-grid">
              <select
                className="cs-select"
                aria-label="Delegation action type"
                value={actionType}
                onChange={(e) => setActionType(e.target.value as "skill" | "flow" | "prompt")}
              >
                <option value="skill">Run a skill</option>
                <option value="flow">Run a Quick flow</option>
                <option value="prompt">Send a prompt</option>
              </select>
              {actionType !== "prompt" ? (
                <input
                  className="cs-input"
                  aria-label="Skill or flow name"
                  value={targetAction}
                  onChange={(e) => setTargetAction(e.target.value)}
                  placeholder={
                    actionType === "flow"
                      ? "Flow name (e.g. Weekly Digest)"
                      : "Skill name (e.g. research-brief)"
                  }
                />
              ) : (
                <div className="cs-composer-spacer" />
              )}
            </div>

            <textarea
              className="cs-textarea cs-mb-sm"
              rows={2}
              aria-label="Task instructions"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe the task, including any exact URLs, inputs, or constraints…"
            />

            <div className="cs-composer-foot">
              <details className="cs-disclosure cs-disclosure-inline">
                <summary>Structured inputs (JSON)</summary>
                <textarea
                  className="cs-textarea cs-textarea-mono"
                  rows={2}
                  aria-label="Structured inputs JSON"
                  value={actionInputsJson}
                  onChange={(e) => setActionInputsJson(e.target.value)}
                  placeholder='{"topic": "Release summary"}'
                />
              </details>

              <button
                type="submit"
                className="cs-btn cs-btn-primary"
                disabled={isPending || !prompt.trim()}
              >
                {isPending ? "Sending…" : "Send task"}
              </button>
            </div>

            {composerFeedback && (
              <div
                role="status"
                aria-live="polite"
                className={`cs-feedback cs-mt-sm ${composerFeedback.ok ? "cs-feedback-ok" : "cs-feedback-err"}`}
              >
                {composerFeedback.message}
              </div>
            )}
          </form>
        </section>
      )}

      {/* Waiting on You (Held Approvals) with dedicated inline status feedback */}
      {canEdit && (runsData.held_jobs.length > 0 || heldFeedback) && (
        <section className="cs-notice cs-section-tight" aria-label="Waiting on your approval">
          <div className="cs-notice-title">
            Waiting on you ({runsData.held_jobs.length})
          </div>
          {heldFeedback && (
            <div
              role="status"
              aria-live="polite"
              className={`cs-feedback cs-mb-sm ${heldFeedback.ok ? "cs-feedback-ok" : "cs-feedback-err"}`}
            >
              {heldFeedback.message}
            </div>
          )}
          {runsData.held_jobs.length > 0 && (
            <div className="cs-stack-sm">
              {runsData.held_jobs.map((hj) => (
                <div key={hj.job_id} className="cs-held-row">
                  <div className="cs-held-copy">
                    <div className="cs-held-headline">
                      <strong>{friendlyShimName(hj.shim_version_id)}</strong> · {friendlyTaskName(hj.task_name)}{" "}
                      <span className="cs-meta">from {friendlyClientName(hj.client_id)}</span>
                    </div>
                    {hj.missing_inputs.length > 0 && (
                      <div className="cs-meta">Missing inputs: {hj.missing_inputs.join(", ")}</div>
                    )}
                  </div>
                  <div className="cs-inline-actions">
                    <button
                      type="button"
                      className="cs-btn cs-btn-ok"
                      disabled={isPending}
                      onClick={() => {
                        setHeldFeedback(null);
                        startTransition(async () => {
                          const res = await approveHeldJobAction({ jobId: hj.job_id });
                          setHeldFeedback(res);
                          notifyStudioRefresh();
                          router.refresh();
                        });
                      }}
                    >
                      Approve &amp; run
                    </button>
                    <button
                      type="button"
                      className="cs-btn cs-btn-danger"
                      disabled={isPending}
                      onClick={() => {
                        setHeldFeedback(null);
                        startTransition(async () => {
                          const res = await rejectHeldJobAction({ jobId: hj.job_id });
                          setHeldFeedback(res);
                          notifyStudioRefresh();
                          router.refresh();
                        });
                      }}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Live Activity Table & Outputs Sub-View */}
      <section className="cs-section cs-mb-0" aria-label="Live activity and outputs">
        <div className="cs-runs-toolbar">
          <div className="cs-segmented" role="group" aria-label="Runs view switch">
            <button
              type="button"
              aria-pressed={subView === "all"}
              onClick={() => setSubView("all")}
            >
              All runs
            </button>
            <button
              type="button"
              aria-pressed={subView === "running"}
              onClick={() => setSubView("running")}
            >
              Running
              {runsData.counts.active > 0 && (
                <span className="cs-filter-count cs-tabular">{runsData.counts.active}</span>
              )}
            </button>
            <button
              type="button"
              aria-pressed={subView === "waiting"}
              onClick={() => setSubView("waiting")}
            >
              Waiting
              {runsData.held_jobs.length > 0 && (
                <span className="cs-filter-count cs-tabular">{runsData.held_jobs.length}</span>
              )}
            </button>
            <button
              type="button"
              aria-pressed={subView === "attention"}
              onClick={() => setSubView("attention")}
            >
              Attention
              {attentionCount > 0 && (
                <span className="cs-filter-count cs-filter-count-err cs-tabular">{attentionCount}</span>
              )}
            </button>
            <button
              type="button"
              aria-pressed={subView === "outputs"}
              onClick={() => setSubView("outputs")}
            >
              Outputs <span className="cs-filter-count cs-tabular">{assets.length}</span>
            </button>
          </div>

          {subView !== "outputs" && runsData.runs.length > 0 && (
            <div className="cs-runs-filters">
              <input
                type="search"
                className="cs-runs-search"
                aria-label="Filter runs"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setSearchQuery("");
                }}
                placeholder="Search tool, assistant, error…"
              />

              {canEdit && availableClients.length > 1 && (
                <select
                  className="cs-runs-select"
                  aria-label="Filter by assistant"
                  value={clientFilter}
                  onChange={(e) => setClientFilter(e.target.value)}
                >
                  <option value="all">All assistants</option>
                  {availableClients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              )}

              {availableTools.length > 1 && (
                <select
                  className="cs-runs-select"
                  aria-label="Filter by tool"
                  value={toolFilter}
                  onChange={(e) => setToolFilter(e.target.value)}
                >
                  <option value="all">All tools</option>
                  {availableTools.map((t) => (
                    <option key={t.slug} value={t.slug}>
                      {t.label}
                    </option>
                  ))}
                </select>
              )}

              {hasExtraFilters && (
                <button
                  type="button"
                  className="cs-link-btn"
                  onClick={() => {
                    setSearchQuery("");
                    setClientFilter("all");
                    setToolFilter("all");
                  }}
                >
                  Clear
                </button>
              )}

              <span className="cs-runs-count cs-tabular">
                {visibleRuns.length === runsData.runs.length
                  ? `${runsData.runs.length} run${runsData.runs.length === 1 ? "" : "s"}`
                  : `${visibleRuns.length} of ${runsData.runs.length}`}
              </span>
            </div>
          )}
        </div>

        {runsData.counts.active > 0 && subView !== "outputs" && (
          <div className="cs-live-banner" role="status" aria-live="polite">
            <span className="cs-dot cs-dot-accent cs-dot-pulse" aria-hidden="true" />
            <span>
              <strong>{runsData.counts.active}</strong> active now
              {runsData.counts.delegated > 0 ? ` · ${runsData.counts.delegated} delegated` : ""}
            </span>
            {subView !== "running" && (
              <button type="button" className="cs-link-btn" onClick={() => setSubView("running")}>
                View running
              </button>
            )}
          </div>
        )}

        {subView === "outputs" ? (
          <AssetsLibrary assets={assets} canEdit={canEdit} />
        ) : isRefreshing ? (
          <div className="cs-skeleton-list" aria-busy="true" aria-label="Refreshing activity">
            <div className="cs-skeleton-row" />
            <div className="cs-skeleton-row" />
            <div className="cs-skeleton-row" />
          </div>
        ) : visibleRuns.length === 0 ? (
          <div className="cs-empty">
            {runsData.runs.length === 0 && (
              <ShimmyAvatar size={64} decorative className="cs-empty-mascot" />
            )}
            <div className="cs-empty-heading">
              {runsData.runs.length === 0
                ? "No runs recorded yet"
                : hasExtraFilters
                  ? "No runs match your current filters"
                  : subView === "running"
                    ? "Nothing running right now"
                    : subView === "waiting"
                      ? "No runs waiting on approval"
                      : "No runs match this filter"}
            </div>
            <p className="cs-meta cs-empty-copy">
              {runsData.runs.length === 0
                ? "Runs appear here when assistants call shims."
                : "Clear filters to see recent runs."}
            </p>
            <div className="cs-empty-actions">
              {canEdit && runsData.runs.length === 0 ? (
                <>
                  {mcpUrl && onCopyMcp && (
                    <button type="button" className="cs-btn cs-btn-primary" onClick={onCopyMcp}>
                      {copiedMcp ? "Connector URL copied" : "Connector URL"}
                    </button>
                  )}
                  <button type="button" className="cs-btn" onClick={onGoShims}>
                    Try a shim
                  </button>
                </>
              ) : !canEdit && onRequestSignIn ? (
                <button type="button" className="cs-btn cs-btn-primary" onClick={onRequestSignIn}>
                  Sign in
                </button>
              ) : hasExtraFilters || subView !== "all" ? (
                <button type="button" className="cs-btn" onClick={resetFilters}>
                  Reset filters
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="cs-runs-table-wrap">
            <table className="cs-runs-table" aria-label="Recent runs">
              <thead>
                <tr>
                  <th scope="col" className="cs-col-status">Status</th>
                  {canEdit && <th scope="col" className="cs-col-client">Assistant</th>}
                  <th scope="col" className="cs-col-tool">Tool &amp; task</th>
                  {canEdit ? (
                    <th scope="col" className="cs-col-summary">Summary</th>
                  ) : (
                    <th scope="col" className="cs-col-category">Category</th>
                  )}
                  <th scope="col" className="cs-col-time">Time</th>
                  {canEdit && <th scope="col" className="cs-col-actions">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {visibleRuns.map((r) => {
                  const tone = getRunStatusTone(r.state);
                  const categoryTone = getCategoryTone(r.shim_version_id);
                  const fromTone = getClientTone(r.client_id);
                  const toTone = r.target_client_id ? getClientTone(r.target_client_id) : "neutral";
                  const expanded = canEdit && expandedJobId === r.job_id;
                  const previewOpen = canEdit && openPreviewJobId === r.job_id;
                  const duration = formatDuration(r.duration_ms);
                  const runArtifacts = r.artifacts ?? [];
                  const defaultArtifact = pickPrimaryArtifact(r);
                  const chosenId = selectedArtifactByJob[r.job_id];
                  const activeArtifact =
                    runArtifacts.find((a) => a.artifact_id === chosenId) ?? defaultArtifact;
                  const hasPreviewable = runArtifacts.some((a) => isPreviewableMime(a.mime_type));
                  const downloadTarget = activeArtifact?.download_url ?? r.download_url;
                  const artifactTag = formatArtifactTag(r);
                  const isFailed = tone === "err";
                  const exactTime = formatExactTimestamp(r.updated_at);

                  const summaryPrimary = isFailed && r.error_message
                    ? r.error_message
                    : r.missing_inputs.length > 0
                      ? `Missing inputs: ${r.missing_inputs.join(", ")}`
                      : r.summary?.trim() || `${friendlyTaskName(r.task_name)} (${friendlyStateLabel(r.state).toLowerCase()})`;

                  const summaryClass = isFailed && r.error_message
                    ? "cs-run-summary-line cs-run-summary-err"
                    : r.missing_inputs.length > 0
                      ? "cs-run-summary-line cs-run-summary-warn"
                      : r.summary?.trim()
                        ? "cs-run-summary-line"
                        : "cs-run-summary-line cs-run-summary-muted";

                  return (
                    <Fragment key={r.job_id}>
                      <tr
                        className={`cs-runs-row cs-runs-row-${tone}${canEdit ? " cs-runs-row-clickable" : ""}${expanded || previewOpen ? " cs-runs-row-open" : ""}`}
                        onClick={
                          canEdit
                            ? (e) => {
                                if (isInteractiveClickTarget(e.target)) return;
                                const selection = window.getSelection();
                                if (selection && selection.toString().length > 0) return;
                                setExpandedJobId((cur) => (cur === r.job_id ? null : r.job_id));
                              }
                            : undefined
                        }
                      >
                        <td className="cs-col-status">
                          <span className={`cs-status-pill cs-status-pill-${tone}`}>
                            <span className={statusDotClass(tone)} aria-hidden="true" />
                            {friendlyStateLabel(r.state)}
                          </span>
                        </td>

                        {canEdit && (
                          <td className="cs-col-client">
                            {r.target_client_id ? (
                              <span className="cs-client-route">
                                <span
                                  className={`cs-client-chip cs-tone-${fromTone}`}
                                  title={friendlyClientName(r.client_id)}
                                >
                                  {friendlyClientName(r.client_id)}
                                </span>
                                <span className="cs-client-arrow" aria-hidden="true">→</span>
                                <span
                                  className={`cs-client-chip cs-tone-${toTone}`}
                                  title={friendlyClientName(r.target_client_id)}
                                >
                                  {friendlyClientName(r.target_client_id)}
                                </span>
                              </span>
                            ) : (
                              <span
                                className={`cs-client-chip cs-tone-${fromTone}`}
                                title={friendlyClientName(r.client_id)}
                              >
                                {friendlyClientName(r.client_id)}
                              </span>
                            )}
                          </td>
                        )}

                        <td className="cs-col-tool">
                          <div className="cs-run-tool-line">
                            <span
                              className={`cs-cat-dot cs-cat-dot-${categoryTone}`}
                              aria-hidden="true"
                            />
                            <span
                              className="cs-run-tool-name"
                              title={friendlyShimName(r.shim_version_id)}
                            >
                              {friendlyShimName(r.shim_version_id)}
                            </span>
                          </div>
                          <div className="cs-run-task-line">
                            <span
                              className="cs-run-task-text"
                              title={friendlyTaskName(r.task_name)}
                            >
                              {friendlyTaskName(r.task_name)}
                            </span>
                            {r.attempt_count > 1 && (
                              <span
                                className="cs-run-retry-badge cs-tabular"
                                title={`${r.attempt_count} attempts`}
                              >
                                ×{r.attempt_count}
                              </span>
                            )}
                          </div>
                        </td>

                        {canEdit ? (
                          <td className="cs-col-summary">
                            <div className="cs-run-summary-wrap">
                              <div className="cs-run-summary-top">
                                <span className={summaryClass} title={summaryPrimary}>
                                  {summaryPrimary}
                                </span>
                                {artifactTag && (
                                  <span className="cs-run-artifact-tag">{artifactTag}</span>
                                )}
                              </div>
                              {isFailed && r.error_hint && (
                                <div className="cs-run-summary-hint" title={r.error_hint}>
                                  {r.error_hint}
                                </div>
                              )}
                            </div>
                          </td>
                        ) : (
                          <td className="cs-col-category">
                            <span className={`cs-client-chip cs-tone-${categoryTone}`}>
                              {friendlyShimCategoryLabel(r.shim_version_id)}
                            </span>
                          </td>
                        )}

                        <td className="cs-col-time cs-run-time-cell">
                          <div
                            className="cs-run-time-rel cs-tabular"
                            title={exactTime || undefined}
                            suppressHydrationWarning
                          >
                            {formatFriendlyTime(r.updated_at)}
                          </div>
                          <div className="cs-run-time-dur cs-tabular">
                            {duration ?? "—"}
                          </div>
                        </td>

                        {canEdit && (
                          <td className="cs-col-actions cs-run-actions-cell">
                            <div className="cs-run-actions">
                              {hasPreviewable && (
                                <button
                                  type="button"
                                  className={`cs-btn cs-btn-compact${previewOpen ? " cs-btn-primary" : ""}`}
                                  aria-expanded={previewOpen}
                                  onClick={() => setOpenPreviewJobId(previewOpen ? null : r.job_id)}
                                >
                                  {previewOpen ? "Hide" : "Preview"}
                                </button>
                              )}
                              {downloadTarget && !hasPreviewable && (
                                <a href={downloadTarget} className="cs-feed-link" download>
                                  Download
                                </a>
                              )}
                              {r.watch_url && (
                                <a
                                  href={r.watch_url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="cs-feed-link"
                                >
                                  Watch
                                </a>
                              )}
                              <button
                                type="button"
                                className="cs-run-expand-btn"
                                aria-expanded={expanded}
                                aria-label={expanded ? `Hide details for ${friendlyShimName(r.shim_version_id)}` : `Inspect ${friendlyShimName(r.shim_version_id)}`}
                                onClick={() => setExpandedJobId(expanded ? null : r.job_id)}
                              >
                                <span>{expanded ? "Close" : "Inspect"}</span>
                                <span className="cs-chevron" aria-hidden="true">▸</span>
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>

                      {(previewOpen || expanded) && (
                        <tr className={`cs-runs-detail-row cs-runs-detail-${tone}`}>
                          <td colSpan={colCount}>
                            {previewOpen && activeArtifact && (
                              <div className="cs-run-stage">
                                {runArtifacts.length > 1 && (
                                  <div className="cs-run-artifact-tabs" role="tablist" aria-label="Run output files">
                                    {runArtifacts.map((art) => {
                                      const selected = art.artifact_id === activeArtifact.artifact_id;
                                      return (
                                        <button
                                          key={art.artifact_id}
                                          type="button"
                                          role="tab"
                                          aria-selected={selected}
                                          className="cs-run-artifact-tab"
                                          onClick={() =>
                                            setSelectedArtifactByJob((cur) => ({
                                              ...cur,
                                              [r.job_id]: art.artifact_id,
                                            }))
                                          }
                                        >
                                          <span>{art.label}</span>
                                          <span className="cs-meta cs-tabular">{formatBytes(art.byte_size)}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}

                                <MediaPreview
                                  source={{
                                    name: activeArtifact.label,
                                    mimeType: activeArtifact.mime_type,
                                    byteSize: activeArtifact.byte_size,
                                    inlineUrl: activeArtifact.inline_url,
                                    downloadUrl: activeArtifact.download_url,
                                  }}
                                  variant="inline"
                                />
                              </div>
                            )}

                            {expanded && (
                              <div className="cs-inspect-panel">
                                {isFailed && r.error_message && (
                                  <div className="cs-inspect-error-box">
                                    <div>
                                      <strong>Error:</strong> {r.error_message}
                                    </div>
                                    {r.error_hint && (
                                      <div className="cs-inspect-error-hint">{r.error_hint}</div>
                                    )}
                                  </div>
                                )}

                                {tone === "warn" && (
                                  <div className="cs-inspect-held-actions">
                                    <span>
                                      {r.missing_inputs.length > 0
                                        ? `Waiting for inputs: ${r.missing_inputs.join(", ")}`
                                        : "This run is held pending operator approval."}
                                    </span>
                                    <div className="cs-inline-actions">
                                      <button
                                        type="button"
                                        className="cs-btn cs-btn-ok cs-btn-compact"
                                        disabled={isPending}
                                        onClick={() => {
                                          setHeldFeedback(null);
                                          startTransition(async () => {
                                            const res = await approveHeldJobAction({ jobId: r.job_id });
                                            setHeldFeedback(res);
                                            notifyStudioRefresh();
                                            router.refresh();
                                          });
                                        }}
                                      >
                                        Approve &amp; run
                                      </button>
                                      <button
                                        type="button"
                                        className="cs-btn cs-btn-danger cs-btn-compact"
                                        disabled={isPending}
                                        onClick={() => {
                                          setHeldFeedback(null);
                                          startTransition(async () => {
                                            const res = await rejectHeldJobAction({ jobId: r.job_id });
                                            setHeldFeedback(res);
                                            notifyStudioRefresh();
                                            router.refresh();
                                          });
                                        }}
                                      >
                                        Dismiss
                                      </button>
                                    </div>
                                  </div>
                                )}

                                <div className="cs-inspect-meta cs-tabular">
                                  <span>
                                    Job: <code>{r.job_id}</code>{" "}
                                    <button
                                      type="button"
                                      className="cs-link-btn"
                                      onClick={async () => {
                                        try {
                                          await navigator.clipboard.writeText(r.job_id);
                                          setCopiedIdJobId(r.job_id);
                                          setTimeout(() => setCopiedIdJobId(null), 1500);
                                        } catch {
                                          // ignore clipboard failure
                                        }
                                      }}
                                    >
                                      {copiedIdJobId === r.job_id ? "Copied" : "Copy"}
                                    </button>
                                  </span>
                                  {r.parent_job_id && (
                                    <span>
                                      Parent: <code>{r.parent_job_id}</code>
                                    </span>
                                  )}
                                  <span>
                                    Shim: <code>{r.shim_version_id}</code>
                                  </span>
                                  <span>
                                    Runtime: <code>{r.runtime}</code>
                                  </span>
                                  {r.attestation &&
                                    r.attestation.toLowerCase() !== "unattested" &&
                                    r.attestation.toLowerCase() !== "none" && (
                                      <span>
                                        Attestation: <code>{r.attestation}</code>
                                      </span>
                                    )}
                                  {r.attempt_count > 1 && (
                                    <span>
                                      Attempts: <code>{r.attempt_count}</code>
                                    </span>
                                  )}
                                  {r.error_code && (
                                    <span>
                                      Error code: <code>{r.error_code}</code>
                                    </span>
                                  )}
                                  {r.created_at && r.duration_ms >= 1000 && (
                                    <span suppressHydrationWarning>
                                      Created: <code>{formatExactTimestamp(r.created_at)}</code>
                                    </span>
                                  )}
                                  {r.updated_at && (
                                    <span suppressHydrationWarning>
                                      Updated: <code>{formatExactTimestamp(r.updated_at)}</code>
                                    </span>
                                  )}
                                  {downloadTarget && (
                                    <a href={downloadTarget} className="cs-feed-link" download>
                                      Download primary output
                                    </a>
                                  )}
                                </div>

                                {runArtifacts.length > 0 && (
                                  <div>
                                    <div className="cs-label">Outputs ({runArtifacts.length})</div>
                                    <div className="cs-run-artifact-list">
                                      {runArtifacts.map((art) => (
                                        <div key={art.artifact_id} className="cs-run-artifact-item">
                                          <div className="cs-run-artifact-info">
                                            <span className="cs-run-artifact-name">{art.label}</span>
                                            <span className="cs-meta cs-tabular">
                                              <code>{art.mime_type}</code> · {formatBytes(art.byte_size)}
                                            </span>
                                          </div>
                                          <div className="cs-inline-actions">
                                            {isPreviewableMime(art.mime_type) && (
                                              <button
                                                type="button"
                                                className="cs-btn cs-btn-compact"
                                                onClick={() => {
                                                  setSelectedArtifactByJob((cur) => ({
                                                    ...cur,
                                                    [r.job_id]: art.artifact_id,
                                                  }));
                                                  setOpenPreviewJobId(r.job_id);
                                                }}
                                              >
                                                Preview
                                              </button>
                                            )}
                                            <a href={art.download_url} className="cs-link-btn" download>
                                              Download
                                            </a>
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                {r.output_preview && (
                                  <div>
                                    <div className="cs-inspect-subhead">
                                      <span className="cs-label cs-mb-0">Result preview</span>
                                      <button
                                        type="button"
                                        className="cs-link-btn"
                                        onClick={async () => {
                                          try {
                                            await navigator.clipboard.writeText(r.output_preview ?? "");
                                            setCopiedJobId(r.job_id);
                                            setTimeout(() => setCopiedJobId(null), 1500);
                                          } catch {
                                            // ignore clipboard failure
                                          }
                                        }}
                                      >
                                        {copiedJobId === r.job_id ? "Copied" : "Copy result"}
                                      </button>
                                    </div>
                                    <pre className="cs-pre cs-pre-scroll">{r.output_preview}</pre>
                                  </div>
                                )}

                                {r.logs.length > 0 && (
                                  <div>
                                    <span className="cs-label">Execution logs</span>
                                    <pre className="cs-pre cs-pre-scroll-sm">{r.logs.join("\n")}</pre>
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
