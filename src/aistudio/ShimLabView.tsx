"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";
import { reloadLabShimsAction, runLabShimAction } from "@/app/actions";
import { localizeHtmlForPreview } from "@/app/components/HtmlArtifactPreview";
import { BrandEmblem, ShimmyAvatar, ThemeToggleButton } from "@/app/components/BrandMarks";
import type { LabRunOutput, LabRunResult, LabShimEntry } from "@/aistudio/lab";
import {
  buildMcpSubmitTaskPayload,
  formatBytes,
  formatDuration,
  friendlyShimName,
  friendlyTaskName,
} from "@/core/ui-labels";

type InspectTab = "console" | "manifest" | "code" | "mcp";

function buildOutputDataUrl(output: LabRunOutput): string {
  if (output.dataBase64) {
    return `data:${output.mimeType};base64,${output.dataBase64}`;
  }
  const text = output.textContent ?? "";
  return `data:${output.mimeType};charset=utf-8,${encodeURIComponent(text)}`;
}

function downloadLabOutput(output: LabRunOutput): void {
  let blob: Blob;
  if (output.dataBase64) {
    const bin = atob(output.dataBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    blob = new Blob([bytes], { type: output.mimeType });
  } else {
    blob = new Blob([output.textContent ?? ""], { type: output.mimeType });
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = output.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function pickDefaultTask(shim: LabShimEntry | undefined): string {
  if (!shim || shim.tasks.length === 0) return "";
  if (shim.smokeTask && shim.tasks.some((t) => t.name === shim.smokeTask)) {
    return shim.smokeTask;
  }
  return shim.tasks[0]?.name ?? "";
}

function formatParamsJson(obj: Record<string, unknown> | undefined): string {
  return JSON.stringify(obj ?? {}, null, 2);
}

function readinessLabel(shim: LabShimEntry): { text: string; tone: "ok" | "warn" | "bad" } {
  if (shim.errors.length > 0 || !shim.readiness.compiled || !shim.readiness.readyHookPassed) {
    return { text: "Needs fix", tone: "bad" };
  }
  if (shim.missingSecrets.length > 0) {
    return { text: "Needs key", tone: "warn" };
  }
  return { text: "Ready", tone: "ok" };
}

function canAutoRunShim(shim: LabShimEntry): string | null {
  if (shim.errors.length > 0 || !shim.readiness.compiled || !shim.readiness.readyHookPassed) {
    return null;
  }
  if (shim.smokeTask && shim.tasks.some((t) => t.name === shim.smokeTask)) {
    return shim.smokeTask;
  }
  if (shim.missingSecrets.length === 0 && shim.tasks.length > 0) {
    return shim.tasks[0]?.name ?? null;
  }
  return null;
}

export default function ShimLabView({
  initialShims,
  initialSlug,
}: {
  initialShims: LabShimEntry[];
  initialSlug?: string | null;
}) {
  const [shims, setShims] = useState<LabShimEntry[]>(initialShims);
  const initialSelected = useMemo(() => {
    if (initialSlug) {
      const hit = initialShims.find((s) => s.slug === initialSlug);
      if (hit) return hit;
    }
    return initialShims[0];
  }, [initialShims, initialSlug]);

  const [selectedSlug, setSelectedSlug] = useState<string>(initialSelected?.slug ?? "");
  const [selectedTaskName, setSelectedTaskName] = useState<string>(
    pickDefaultTask(initialSelected),
  );
  const [paramsJson, setParamsJson] = useState<string>(() => {
    const tName = pickDefaultTask(initialSelected);
    const t = initialSelected?.tasks.find((item) => item.name === tName);
    return formatParamsJson(t?.exampleInputs);
  });
  const [lastRun, setLastRun] = useState<LabRunResult | null>(null);
  const [activeOutputIdx, setActiveOutputIdx] = useState(0);
  const [runError, setRunError] = useState<string | null>(null);
  const [inspectTab, setInspectTab] = useState<InspectTab>("console");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [isPending, startTransition] = useTransition();
  const autoRanSlugsRef = useRef<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedShim = useMemo(
    () => shims.find((s) => s.slug === selectedSlug) ?? shims[0] ?? null,
    [shims, selectedSlug],
  );
  const selectedTask = useMemo(
    () =>
      selectedShim?.tasks.find((t) => t.name === selectedTaskName) ??
      selectedShim?.tasks[0] ??
      null,
    [selectedShim, selectedTaskName],
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const current = document.documentElement.getAttribute("data-theme");
    setTheme(current === "dark" ? "dark" : "light");
  }, []);

  const toggleTheme = useCallback(() => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-theme", next);
      try {
        window.localStorage.setItem("shimshimma-theme", next);
      } catch {
        // Ignore storage restrictions in embedded iframes
      }
    }
  }, [theme]);

  const executeRun = useCallback(
    (slug: string, task: string, nextParamsJson: string) => {
      if (!slug || !task) return;
      setRunError(null);
      startTransition(async () => {
        const res = await runLabShimAction({
          slug,
          task,
          paramsJson: nextParamsJson,
        });
        if (res.shims) {
          setShims(res.shims);
        }
        if (res.result) {
          setLastRun(res.result);
          setActiveOutputIdx(0);
          if (!res.result.ok) {
            setRunError(res.result.error ?? res.result.summary);
          }
        } else if (!res.ok) {
          setRunError(res.error ?? "Run failed.");
        }
      });
    },
    [],
  );

  // Auto-run a safe smoke/zero-secret task once per shim so the preview opens alive.
  useEffect(() => {
    if (!selectedShim) return;
    if (autoRanSlugsRef.current.has(selectedShim.slug)) return;
    const autoTask = canAutoRunShim(selectedShim);
    if (!autoTask) return;
    autoRanSlugsRef.current.add(selectedShim.slug);
    const taskDef = selectedShim.tasks.find((t) => t.name === autoTask);
    const json = formatParamsJson(taskDef?.exampleInputs);
    setSelectedTaskName(autoTask);
    setParamsJson(json);
    executeRun(selectedShim.slug, autoTask, json);
  }, [selectedShim, executeRun]);

  const handleSelectShim = useCallback(
    (slug: string) => {
      const next = shims.find((s) => s.slug === slug);
      if (!next) return;
      setSelectedSlug(next.slug);
      const tName = pickDefaultTask(next);
      setSelectedTaskName(tName);
      const taskDef = next.tasks.find((t) => t.name === tName);
      setParamsJson(formatParamsJson(taskDef?.exampleInputs));
      setLastRun(null);
      setActiveOutputIdx(0);
      setRunError(null);
    },
    [shims],
  );

  const handleSelectTask = useCallback(
    (taskName: string) => {
      if (!selectedShim) return;
      setSelectedTaskName(taskName);
      const taskDef = selectedShim.tasks.find((t) => t.name === taskName);
      setParamsJson(formatParamsJson(taskDef?.exampleInputs));
      setRunError(null);
    },
    [selectedShim],
  );

  const handleReload = useCallback(() => {
    setRunError(null);
    startTransition(async () => {
      const res = await reloadLabShimsAction();
      if (!res.ok) {
        setRunError(res.error ?? "Failed to reload shims from disk.");
        return;
      }
      setShims(res.shims);
      const active =
        res.shims.find((s) => s.slug === selectedSlug) ?? res.shims[0] ?? null;
      if (active) {
        setSelectedSlug(active.slug);
        if (!active.tasks.some((t) => t.name === selectedTaskName)) {
          const nextTask = pickDefaultTask(active);
          setSelectedTaskName(nextTask);
          const taskDef = active.tasks.find((t) => t.name === nextTask);
          setParamsJson(formatParamsJson(taskDef?.exampleInputs));
        }
      }
    });
  }, [selectedSlug, selectedTaskName]);

  const handleAttachImage = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      if (file.size > 4 * 1024 * 1024) {
        setRunError("Image is larger than 4 MB. Please choose a smaller PNG, JPEG, or WebP.");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        if (!dataUrl) return;
        let baseObj: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(paramsJson || "{}") as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            baseObj = parsed as Record<string, unknown>;
          }
        } catch {
          baseObj = {};
        }
        baseObj.image_data_url = dataUrl;
        setParamsJson(JSON.stringify(baseObj, null, 2));
        setRunError(null);
      };
      reader.readAsDataURL(file);
    },
    [paramsJson],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && selectedShim && selectedTask) {
        e.preventDefault();
        executeRun(selectedShim.slug, selectedTask.name, paramsJson);
      }
    },
    [selectedShim, selectedTask, paramsJson, executeRun],
  );

  const handleCopy = useCallback((key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
  }, []);

  const activeOutput: LabRunOutput | null =
    lastRun && lastRun.outputs.length > 0
      ? (lastRun.outputs[activeOutputIdx] ?? lastRun.outputs[0] ?? null)
      : null;

  const preparedHtml = useMemo(() => {
    if (!activeOutput || !activeOutput.mimeType.toLowerCase().includes("html")) return null;
    const raw = activeOutput.textContent ?? "";
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return localizeHtmlForPreview(raw, origin);
  }, [activeOutput]);

  const mcpSnippet = useMemo(() => {
    if (!selectedShim || !selectedTask) return "";
    let parsed: Record<string, unknown> = {};
    try {
      const candidate = JSON.parse(paramsJson || "{}") as unknown;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = selectedTask.exampleInputs;
    }
    return buildMcpSubmitTaskPayload({
      shimName: selectedShim.name,
      taskName: selectedTask.name,
      inputs: parsed,
    });
  }, [selectedShim, selectedTask, paramsJson]);

  const status = selectedShim ? readinessLabel(selectedShim) : null;
  const statusPillClass =
    status?.tone === "ok"
      ? "cs-lab-status cs-lab-status-ok"
      : status?.tone === "warn"
        ? "cs-lab-status cs-lab-status-warn"
        : "cs-lab-status cs-lab-status-bad";

  return (
    <div className="cs-lab-shell">
      <header className="cs-lab-header">
        <div className="cs-lab-brand">
          <BrandEmblem size={28} />
          <span className="cs-wordmark">
            <span className="cs-wordmark-text">
              <span>Shim</span>
              <em>Shimma</em>
            </span>
          </span>
          <span className="cs-lab-badge">Lab</span>
        </div>

        <nav className="cs-lab-shims" aria-label="Available shims">
          {shims.map((shim) => (
            <button
              key={shim.slug}
              type="button"
              className={`cs-lab-shim-pill${selectedShim?.slug === shim.slug ? " is-active" : ""}`}
              onClick={() => handleSelectShim(shim.slug)}
            >
              {friendlyShimName(shim.name)}
              {shim.isCustom && <span className="cs-lab-custom-dot" aria-label="Custom shim" />}
            </button>
          ))}
        </nav>

        <div className="cs-lab-header-actions">
          {status && <span className={statusPillClass}>{status.text}</span>}
          <button
            type="button"
            className="cs-btn cs-btn-compact"
            onClick={handleReload}
            disabled={isPending}
          >
            {isPending ? "Checking…" : "Reload"}
          </button>
          {selectedShim && selectedShim.entrypoint && (
            <a
              className="cs-btn cs-btn-compact cs-btn-primary"
              href={`/api/lab/download?shim=${encodeURIComponent(selectedShim.slug)}`}
              download
            >
              Download .zip
            </a>
          )}
          <ThemeToggleButton theme={theme} onToggle={toggleTheme} />
        </div>
      </header>

      <main className="cs-lab-main">
        {!selectedShim ? (
          <section className="cs-lab-empty">
            <h2>No JS shims found in <code>shims/</code></h2>
            <p className="cs-meta">
              Ask AI Studio Build to create <code>shims/my-shim/shim.json</code> and{" "}
              <code>shims/my-shim/index.mjs</code>, then click <strong>Reload</strong>.
            </p>
          </section>
        ) : (
          <>
            <section className="cs-lab-intro">
              <div className="cs-lab-intro-brand">
                <ShimmyAvatar size={44} decorative />
                <div className="cs-lab-intro-text">
                  <h1 className="cs-lab-title">
                    {friendlyShimName(selectedShim.name)}{" "}
                    <span className="cs-meta">v{selectedShim.version}</span>
                  </h1>
                  {selectedShim.description && (
                    <p className="cs-meta cs-mb-0">{selectedShim.description}</p>
                  )}
                </div>
              </div>
              <div className="cs-lab-hint">
                Edit <code>shims/{selectedShim.slug}/</code> in AI Studio Build, then{" "}
                <strong>Reload</strong> or <strong>Run</strong>.
              </div>
            </section>

            {selectedShim.errors.length > 0 && (
              <div className="cs-notice cs-lab-banner" role="alert">
                <div className="cs-notice-title">Shim check reported an issue</div>
                <ul className="cs-lab-error-list">
                  {selectedShim.errors.map((err, i) => (
                    <li key={i} className="cs-meta">{err}</li>
                  ))}
                </ul>
              </div>
            )}

            {selectedShim.missingSecrets.length > 0 && (
              <div className="cs-notice cs-lab-banner">
                <div className="cs-notice-title">Optional API key not set</div>
                <div className="cs-meta">
                  Declared secrets missing in this preview:{" "}
                  <code>{selectedShim.missingSecrets.join(", ")}</code>. Zero-key tasks still run;
                  set keys in production when you upload the ZIP.
                </div>
              </div>
            )}

            <section className="cs-lab-command-bar" aria-label="Run command">
              <div className="cs-lab-task-row">
                <div className="cs-chip-row" role="tablist" aria-label="Tasks">
                  {selectedShim.tasks.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      role="tab"
                      aria-selected={selectedTask?.name === t.name}
                      className={`cs-lab-task-pill${selectedTask?.name === t.name ? " is-active" : ""}`}
                      onClick={() => handleSelectTask(t.name)}
                    >
                      {friendlyTaskName(t.name)}
                    </button>
                  ))}
                </div>
                <div className="cs-inline-actions">
                  {selectedTask?.hasImageDataUrl && (
                    <>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="cs-sr-only"
                        onChange={handleAttachImage}
                      />
                      <button
                        type="button"
                        className="cs-btn cs-btn-compact"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        Attach image
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="cs-btn cs-btn-primary"
                    disabled={isPending || !selectedTask}
                    onClick={() => {
                      if (selectedTask) {
                        executeRun(selectedShim.slug, selectedTask.name, paramsJson);
                      }
                    }}
                  >
                    {isPending ? "Running…" : "Run"}
                  </button>
                </div>
              </div>

              {selectedTask?.description && (
                <div className="cs-meta">{selectedTask.description}</div>
              )}

              <textarea
                className="cs-lab-params"
                value={paramsJson}
                onChange={(e) => setParamsJson(e.target.value)}
                onKeyDown={handleKeyDown}
                rows={4}
                spellCheck={false}
                aria-label="Task JSON parameters"
                placeholder="{}"
              />

              {runError && (
                <div className="cs-lab-run-error" role="alert">
                  {runError}
                </div>
              )}
            </section>

            <section className="cs-lab-stage" aria-label="Live preview">
              <div className="cs-lab-stage-bar">
                <div className="cs-lab-stage-left">
                  <span className="cs-eyebrow">Preview</span>
                  {lastRun && (
                    <span className="cs-meta cs-tabular">
                      {lastRun.summary}
                      {formatDuration(lastRun.durationMs)
                        ? ` · ${formatDuration(lastRun.durationMs)}`
                        : ""}
                    </span>
                  )}
                </div>

                {lastRun && lastRun.outputs.length > 0 && (
                  <div className="cs-inline-actions">
                    {lastRun.outputs.map((out, idx) => (
                      <button
                        key={`${out.name}-${idx}`}
                        type="button"
                        className={`cs-btn cs-btn-compact${activeOutputIdx === idx ? " is-active" : ""}`}
                        onClick={() => setActiveOutputIdx(idx)}
                      >
                        {out.name}
                      </button>
                    ))}
                    {activeOutput && !activeOutput.dataBase64 && (
                      <button
                        type="button"
                        className="cs-btn cs-btn-compact"
                        onClick={() => handleCopy("output", activeOutput.textContent ?? "")}
                      >
                        {copiedKey === "output" ? "Copied" : "Copy"}
                      </button>
                    )}
                    {activeOutput && (
                      <button
                        type="button"
                        className="cs-btn cs-btn-compact"
                        onClick={() => downloadLabOutput(activeOutput)}
                      >
                        Save file
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="cs-lab-stage-body">
                {!activeOutput ? (
                  <div className="cs-lab-stage-empty">
                    <div className="cs-meta">
                      {isPending
                        ? "Running inside the sandbox…"
                        : "Run a task above to preview its output live."}
                    </div>
                  </div>
                ) : preparedHtml !== null ? (
                  <iframe
                    key={`${selectedShim.slug}-${lastRun?.durationMs}-${activeOutput.name}`}
                    srcDoc={preparedHtml}
                    title={activeOutput.name}
                    className="cs-lab-iframe"
                    sandbox="allow-scripts allow-downloads"
                  />
                ) : activeOutput.mimeType.toLowerCase().startsWith("image/") ? (
                  <div className="cs-lab-media-wrap">
                    <img
                      src={buildOutputDataUrl(activeOutput)}
                      alt={activeOutput.name}
                      className="cs-lab-img"
                    />
                    <span className="cs-meta cs-tabular">{formatBytes(activeOutput.byteSize)}</span>
                  </div>
                ) : activeOutput.mimeType.toLowerCase().startsWith("audio/") ? (
                  <div className="cs-lab-media-wrap">
                    <audio controls src={buildOutputDataUrl(activeOutput)} />
                    <span className="cs-meta cs-tabular">{formatBytes(activeOutput.byteSize)}</span>
                  </div>
                ) : activeOutput.mimeType.toLowerCase().startsWith("video/") ? (
                  <div className="cs-lab-media-wrap">
                    <video
                      controls
                      src={buildOutputDataUrl(activeOutput)}
                      className="cs-lab-video"
                    />
                    <span className="cs-meta cs-tabular">{formatBytes(activeOutput.byteSize)}</span>
                  </div>
                ) : (
                  <pre className="cs-lab-pre">{activeOutput.textContent ?? ""}</pre>
                )}
              </div>
            </section>

            <details className="cs-lab-inspect">
              <summary className="cs-lab-inspect-summary">
                Inspect bundle, console &amp; MCP snippet
              </summary>
              <div className="cs-lab-inspect-body">
                <div className="cs-chip-row" role="tablist" aria-label="Inspector tabs">
                  {(
                    [
                      ["console", "Console & Ready Checks"],
                      ["manifest", "shim.json"],
                      ["code", selectedShim.entrypoint ?? "index.mjs"],
                      ["mcp", "MCP snippet"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={inspectTab === id}
                      className={`cs-btn cs-btn-compact${inspectTab === id ? " is-active" : ""}`}
                      onClick={() => setInspectTab(id)}
                    >
                      {label}
                    </button>
                  ))}
                  {inspectTab === "mcp" && mcpSnippet && (
                    <button
                      type="button"
                      className="cs-btn cs-btn-compact"
                      onClick={() => handleCopy("mcp", mcpSnippet)}
                    >
                      {copiedKey === "mcp" ? "Copied" : "Copy snippet"}
                    </button>
                  )}
                </div>

                {inspectTab === "console" && (
                  <div className="cs-stack-sm">
                    <div className="cs-meta">
                      <strong>ready():</strong> {selectedShim.readiness.summary}
                    </div>
                    {selectedShim.readiness.checks.length > 0 && (
                      <ul className="cs-lab-check-list">
                        {selectedShim.readiness.checks.map((c, idx) => (
                          <li key={idx} className="cs-meta">
                            <span>{c.ok ? "PASS" : "FAIL"}</span> · <strong>{c.name}</strong>
                            {c.detail ? ` — ${c.detail}` : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                    <pre className="cs-lab-pre cs-lab-pre-sm">
                      {[
                        ...(selectedShim.readiness.logs.map((l) => `[ready] ${l}`)),
                        ...((lastRun?.logs ?? []).map((l) => `[run] ${l}`)),
                      ].join("\n") || "No console logs yet."}
                    </pre>
                  </div>
                )}
                {inspectTab === "manifest" && (
                  <pre className="cs-lab-pre cs-lab-pre-sm">{selectedShim.manifestText}</pre>
                )}
                {inspectTab === "code" && (
                  <pre className="cs-lab-pre cs-lab-pre-sm">{selectedShim.sourceCode}</pre>
                )}
                {inspectTab === "mcp" && (
                  <pre className="cs-lab-pre cs-lab-pre-sm">{mcpSnippet}</pre>
                )}
              </div>
            </details>
          </>
        )}
      </main>
    </div>
  );
}
