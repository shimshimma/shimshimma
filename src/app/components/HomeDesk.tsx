"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  approveHeldJobAction,
  delegateTaskAction,
  rejectHeldJobAction,
} from "@/app/actions";
import { inferClientTierFromId } from "@/core/client-roles";
import type { LibraryAsset } from "@/core/library";
import type { ClientSummary, RunRecord, RunsSummaryResponse } from "@/core/runs-summary";
import {
  CANONICAL_COMPANIONS,
  formatBytes,
  formatDuration,
  formatFriendlyTime,
  friendlyClientName,
  friendlyShimName,
  friendlyStateLabel,
  friendlyTaskName,
} from "@/core/ui-labels";
import type { HealthCheckItem } from "@/core/workspace-status";
import AssetsLibrary from "./AssetsLibrary";
import { ShimmyAvatar } from "./BrandMarks";
import HtmlArtifactPreview from "./HtmlArtifactPreview";
import type { SettingsSectionId } from "./StudioShell";
import { notifyStudioRefresh } from "./useStudioSync";

type RunsSubView = "running" | "waiting" | "all" | "attention" | "outputs";

function isHtmlMime(mime: string): boolean {
  const m = mime.toLowerCase();
  return m === "text/html" || m.startsWith("text/html;") || m === "application/xhtml+xml";
}

function isPreviewableMime(mime: string): boolean {
  const m = mime.toLowerCase();
  return (
    isHtmlMime(m) ||
    m.startsWith("image/") ||
    m.startsWith("video/") ||
    m.startsWith("audio/") ||
    m === "application/pdf" ||
    m.startsWith("text/") ||
    m === "application/json"
  );
}

function pickPrimaryArtifact(run: RunRecord) {
  const arts = run.artifacts ?? [];
  if (arts.length === 0) return null;
  return (
    arts.find((a) => isHtmlMime(a.mime_type)) ??
    arts.find((a) => a.mime_type.toLowerCase().startsWith("video/")) ??
    arts.find((a) => a.mime_type.toLowerCase().startsWith("image/")) ??
    arts.find((a) => a.mime_type.toLowerCase() === "application/pdf") ??
    arts.find((a) => a.mime_type.toLowerCase().startsWith("audio/")) ??
    arts.find((a) => isPreviewableMime(a.mime_type)) ??
    arts[0] ??
    null
  );
}

function pickHeroPreviewArtifact(run: RunRecord) {
  const arts = run.artifacts ?? [];
  return (
    arts.find((a) => isHtmlMime(a.mime_type)) ??
    arts.find((a) => {
      const m = a.mime_type.toLowerCase();
      return (
        m.startsWith("image/") ||
        m.startsWith("video/") ||
        m.startsWith("audio/") ||
        m === "application/pdf"
      );
    }) ??
    null
  );
}

function RunTextArtifactPreview({ inlineUrl }: { inlineUrl: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setText(null);
    setError(null);
    fetch(inlineUrl, { credentials: "same-origin", signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`Unable to load output (${res.status})`);
        return res.text();
      })
      .then((txt) => {
        if (!controller.signal.aborted) setText(txt.slice(0, 24_000));
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Unable to load preview.");
        }
      });
    return () => controller.abort();
  }, [inlineUrl]);

  if (error) return <div className="cs-meta">{error}</div>;
  return <pre className="cs-pre cs-pre-scroll">{text ?? "Loading preview…"}</pre>;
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

function stateDotClass(state: string): string {
  const s = state.trim().toLowerCase();
  if (s === "succeeded" || s === "completed" || s === "completed_ok") return "cs-dot cs-dot-ok";
  if (s === "running" || s === "leased" || s === "queued" || s === "delegated") return "cs-dot cs-dot-accent";
  if (s === "held") return "cs-dot cs-dot-warn";
  if (s === "failed" || s === "error" || s === "expired") return "cs-dot cs-dot-err";
  return "cs-dot";
}

function plainEnglishRunHeadline(run: RunRecord, canEdit: boolean): string {
  const tool = friendlyShimName(run.shim_version_id);
  const task = friendlyTaskName(run.task_name);
  if (!canEdit) {
    return `${tool} · ${task} — ${friendlyStateLabel(run.state)}`;
  }
  const actor = run.target_client_id
    ? `${friendlyClientName(run.client_id)} → ${friendlyClientName(run.target_client_id)}`
    : friendlyClientName(run.client_id);
  const outcome =
    run.summary?.trim() ||
    (run.state === "failed" ? "Failed to finish" : `${task} (${friendlyStateLabel(run.state).toLowerCase()})`);
  return `${actor} · ${tool} — ${outcome}`;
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
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [openPreviewJobId, setOpenPreviewJobId] = useState<string | null>(() => {
    if (!canEdit) return null;
    const heroRun = runsData.runs.find((r) => pickHeroPreviewArtifact(r) !== null);
    return heroRun?.job_id ?? null;
  });
  const [selectedArtifactByJob, setSelectedArtifactByJob] = useState<Record<string, string>>({});
  const [copiedJobId, setCopiedJobId] = useState<string | null>(null);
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

  const visibleRuns = useMemo(() => {
    if (subView === "outputs") return [];
    return runsData.runs
      .filter((r) => matchesSubView(r, subView))
      .slice(0, 30);
  }, [runsData.runs, subView]);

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

      {/* Compact Live Ledger Strip */}
      <section className="cs-ledger cs-section-tight" aria-label="Live activity counters">
        <button
          type="button"
          className="cs-ledger-card"
          aria-pressed={subView === "running"}
          onClick={() => setSubView((cur) => (cur === "running" ? "all" : "running"))}
        >
          <span className="cs-ledger-label">Running</span>
          <span className="cs-ledger-value cs-tabular">{runsData.counts.active}</span>
        </button>

        <button
          type="button"
          className="cs-ledger-card"
          aria-pressed={subView === "waiting"}
          onClick={() => setSubView((cur) => (cur === "waiting" ? "all" : "waiting"))}
        >
          <span className="cs-ledger-label">Waiting on you</span>
          <span
            className={`cs-ledger-value cs-tabular${runsData.held_jobs.length > 0 ? " cs-status-warn" : ""}`}
          >
            {runsData.held_jobs.length}
          </span>
        </button>

        <button
          type="button"
          className="cs-ledger-card"
          aria-pressed={subView === "all"}
          onClick={() => setSubView("all")}
        >
          <span className="cs-ledger-label">Last 24h</span>
          <span className="cs-ledger-value cs-tabular">{runsData.counts.last_24h}</span>
        </button>

        <button
          type="button"
          className="cs-ledger-card"
          aria-pressed={subView === "attention"}
          onClick={() => setSubView((cur) => (cur === "attention" ? "all" : "attention"))}
        >
          <span className="cs-ledger-label">Needs attention</span>
          <span
            className={`cs-ledger-value cs-tabular${attentionCount > 0 ? " cs-status-err" : ""}`}
          >
            {attentionCount}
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
                const effectiveTier = profile?.tier ?? inferClientTierFromId(c.id);
                const showPaidTag = effectiveTier === "paid" && !/\(paid\)/i.test(c.label);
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
                    {showPaidTag ? " · Paid" : ""}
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

      {/* Live Activity & Outputs Sub-View */}
      <section className="cs-section cs-mb-0" aria-label="Live activity and outputs">
        <div className="cs-section-head">
          <div className="cs-segmented" role="group" aria-label="Runs view switch">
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
              aria-pressed={subView === "all"}
              onClick={() => setSubView("all")}
            >
              All runs
            </button>
            <button
              type="button"
              aria-pressed={subView === "outputs"}
              onClick={() => setSubView("outputs")}
            >
              Outputs <span className="cs-filter-count cs-tabular">{assets.length}</span>
            </button>
          </div>

          {subView === "attention" && (
            <div className="cs-inline-actions">
              <span className="cs-meta">Filtered: Needs attention</span>
              <button type="button" className="cs-link-btn" onClick={() => setSubView("all")}>
                Show all runs
              </button>
            </div>
          )}
        </div>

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
                : subView === "running"
                  ? "Nothing running right now"
                  : subView === "waiting"
                    ? "No runs waiting on approval"
                    : "No runs match this filter"}
            </div>
            <p className="cs-meta cs-empty-copy">
              {runsData.runs.length === 0
                ? canEdit
                  ? "Every connector tool call, background job, and cross-assistant handoff will appear here."
                  : "Recent activity appears here once assistants invoke shims."
                : "Switch back to All runs to inspect recent history."}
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
              ) : subView !== "all" ? (
                <button type="button" className="cs-btn" onClick={() => setSubView("all")}>
                  Show all runs
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="cs-list">
            {visibleRuns.map((r) => {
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

              return (
                <div key={r.job_id} className="cs-feed-item">
                  <div className={`cs-row cs-feed-row${canEdit ? "" : " cs-row-static"}`}>
                    <div className="cs-feed-main">
                      <span className={`${stateDotClass(r.state)} cs-feed-dot`} aria-hidden="true" />
                      <div className="cs-feed-text">
                        <div className="cs-feed-headline">
                          {plainEnglishRunHeadline(r, canEdit)}
                        </div>
                        {canEdit && r.state === "failed" && r.error_message && (
                          <div className="cs-feed-error">{r.error_message}</div>
                        )}
                        {canEdit && r.state === "failed" && r.error_hint && (
                          <div className="cs-meta cs-feed-subline">{r.error_hint}</div>
                        )}
                        {canEdit && r.missing_inputs.length > 0 && (
                          <div className="cs-feed-warn">
                            Missing inputs: {r.missing_inputs.join(", ")}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="cs-feed-right">
                      {canEdit && hasPreviewable && (
                        <button
                          type="button"
                          className={`cs-btn cs-btn-compact${previewOpen ? " cs-btn-primary" : ""}`}
                          aria-expanded={previewOpen}
                          onClick={() => setOpenPreviewJobId(previewOpen ? null : r.job_id)}
                        >
                          {previewOpen ? "Hide preview" : "Preview"}
                        </button>
                      )}
                      {canEdit && downloadTarget && (
                        <a href={downloadTarget} className="cs-feed-link" download>
                          Download
                        </a>
                      )}
                      {canEdit && r.watch_url && (
                        <a
                          href={r.watch_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="cs-feed-link"
                        >
                          Watch
                        </a>
                      )}
                      {canEdit && (
                        <button
                          type="button"
                          className="cs-link-btn"
                          aria-expanded={expanded}
                          onClick={() => setExpandedJobId(expanded ? null : r.job_id)}
                        >
                          {expanded ? "Hide" : "Inspect run"}
                        </button>
                      )}
                      <span className="cs-meta cs-tabular cs-feed-time" suppressHydrationWarning>
                        {duration ? `${duration} · ` : ""}
                        {formatFriendlyTime(r.updated_at)}
                      </span>
                    </div>
                  </div>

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

                      {(() => {
                        const m = activeArtifact.mime_type.toLowerCase();
                        if (isHtmlMime(m)) {
                          return (
                            <HtmlArtifactPreview
                              downloadUrl={activeArtifact.download_url}
                              title={`${friendlyShimName(r.shim_version_id)} · ${activeArtifact.label}`}
                              byteSize={activeArtifact.byte_size}
                              heightClass="inline"
                            />
                          );
                        }
                        if (m.startsWith("image/")) {
                          return (
                            <div className="cs-run-media-wrap">
                              <img
                                src={activeArtifact.inline_url}
                                alt={activeArtifact.label}
                                className="cs-preview-img"
                              />
                            </div>
                          );
                        }
                        if (m.startsWith("video/")) {
                          return (
                            <video
                              controls
                              playsInline
                              src={activeArtifact.inline_url}
                              className="cs-preview-video"
                            />
                          );
                        }
                        if (m.startsWith("audio/")) {
                          return (
                            <div className="cs-preview-audio-wrap">
                              <audio
                                controls
                                src={activeArtifact.inline_url}
                                className="cs-preview-audio"
                              />
                            </div>
                          );
                        }
                        if (m === "application/pdf") {
                          return (
                            <iframe
                              src={activeArtifact.inline_url}
                              title={activeArtifact.label}
                              className="cs-preview-pdf"
                              sandbox="allow-same-origin"
                            />
                          );
                        }
                        if (m.startsWith("text/") || m === "application/json") {
                          return <RunTextArtifactPreview inlineUrl={activeArtifact.inline_url} />;
                        }
                        return (
                          <div className="cs-preview-fallback">
                            <div className="cs-meta">
                              <code>{activeArtifact.mime_type}</code> ·{" "}
                              {formatBytes(activeArtifact.byte_size)}
                            </div>
                            <a
                              href={activeArtifact.download_url}
                              className="cs-btn cs-btn-compact cs-mt-xs"
                              download
                            >
                              Download {activeArtifact.label}
                            </a>
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  {expanded && (
                    <div className="cs-inspect-panel">
                      <div className="cs-inspect-meta cs-tabular">
                        <span>
                          Job: <code>{r.job_id}</code>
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
                        <span>
                          Attestation: <code>{r.attestation}</code>
                        </span>
                        <span>
                          Attempts: <code>{r.attempt_count}</code>
                        </span>
                        {r.error_code && (
                          <span>
                            Error code: <code>{r.error_code}</code>
                          </span>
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
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
