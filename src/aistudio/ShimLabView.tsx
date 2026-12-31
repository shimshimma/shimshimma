"use client";

import "./lab.css";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { reloadLabShimsAction, runLabShimAction } from "@/app/actions/lab";
import { BrandEmblem, ThemeToggleButton } from "@/app/components/BrandMarks";
import MediaPreview from "@/app/components/MediaPreview";
import ShimInputFields, { deriveSchemaDefaultValues } from "@/app/components/ShimInputFields";
import type { LabRunOutput, LabRunResult, LabShimEntry } from "@/aistudio/lab";
import {
  buildMcpSubmitTaskPayload,
  formatDuration,
  friendlyShimName,
  friendlyTaskName,
} from "@/core/ui-labels";

type InspectTab = "console" | "manifest" | "code" | "mcp";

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

  const initialTaskName = pickDefaultTask(initialSelected);
  const initialTaskDef = initialSelected?.tasks.find((item) => item.name === initialTaskName);
  const initialDefaults = deriveSchemaDefaultValues(
    initialTaskDef?.inputSchema,
    initialTaskDef?.exampleInputs,
  );

  const [selectedSlug, setSelectedSlug] = useState<string>(initialSelected?.slug ?? "");
  const [selectedTaskName, setSelectedTaskName] = useState<string>(initialTaskName);
  const [formValues, setFormValues] = useState<Record<string, unknown>>(initialDefaults);
  const [paramsJson, setParamsJson] = useState<string>(JSON.stringify(initialDefaults, null, 2));
  const [rawEdited, setRawEdited] = useState(false);
  const [lastRun, setLastRun] = useState<LabRunResult | null>(null);
  const [activeOutputIdx, setActiveOutputIdx] = useState(0);
  const [runError, setRunError] = useState<string | null>(null);
  const [inspectTab, setInspectTab] = useState<InspectTab>("console");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [isPending, startTransition] = useTransition();
  const autoRanSlugsRef = useRef<Set<string>>(new Set());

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
        // Ignore storage restrictions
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

  useEffect(() => {
    if (!selectedShim) return;
    if (autoRanSlugsRef.current.has(selectedShim.slug)) return;
    const autoTask = canAutoRunShim(selectedShim);
    if (!autoTask) return;
    autoRanSlugsRef.current.add(selectedShim.slug);
    const taskDef = selectedShim.tasks.find((t) => t.name === autoTask);
    const defaults = deriveSchemaDefaultValues(taskDef?.inputSchema, taskDef?.exampleInputs);
    const json = JSON.stringify(defaults, null, 2);
    setSelectedTaskName(autoTask);
    setFormValues(defaults);
    setParamsJson(json);
    setRawEdited(false);
    executeRun(selectedShim.slug, autoTask, json);
  }, [selectedShim, executeRun]);

  const applyTaskDefaults = useCallback(
    (shim: LabShimEntry, taskName: string) => {
      const taskDef = shim.tasks.find((t) => t.name === taskName);
      const defaults = deriveSchemaDefaultValues(taskDef?.inputSchema, taskDef?.exampleInputs);
      setSelectedTaskName(taskName);
      setFormValues(defaults);
      setParamsJson(JSON.stringify(defaults, null, 2));
      setRawEdited(false);
      setRunError(null);
    },
    [],
  );

  const handleSelectShim = useCallback(
    (slug: string) => {
      const next = shims.find((s) => s.slug === slug);
      if (!next) return;
      setSelectedSlug(next.slug);
      applyTaskDefaults(next, pickDefaultTask(next));
      setLastRun(null);
      setActiveOutputIdx(0);
    },
    [applyTaskDefaults, shims],
  );

  const handleReload = useCallback(() => {
    setRunError(null);
    startTransition(async () => {
      const res = await reloadLabShimsAction();
      if (!res.ok) {
        setRunError(res.error ?? "Failed to reload.");
        return;
      }
      setShims(res.shims);
      const active =
        res.shims.find((s) => s.slug === selectedSlug) ?? res.shims[0] ?? null;
      if (active) {
        setSelectedSlug(active.slug);
        if (!active.tasks.some((t) => t.name === selectedTaskName)) {
          applyTaskDefaults(active, pickDefaultTask(active));
        }
      }
    });
  }, [applyTaskDefaults, selectedSlug, selectedTaskName]);

  const handleRunCurrent = useCallback(() => {
    if (!selectedShim || !selectedTask) return;
    const payload = rawEdited ? paramsJson : JSON.stringify(formValues, null, 2);
    executeRun(selectedShim.slug, selectedTask.name, payload);
  }, [executeRun, formValues, paramsJson, rawEdited, selectedShim, selectedTask]);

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

  const mcpSnippet = useMemo(() => {
    if (!selectedShim || !selectedTask) return "";
    let parsed: Record<string, unknown> = formValues;
    if (rawEdited) {
      try {
        const candidate = JSON.parse(paramsJson || "{}") as unknown;
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
        }
      } catch {
        parsed = selectedTask.exampleInputs;
      }
    }
    return buildMcpSubmitTaskPayload({
      shimName: selectedShim.name,
      taskName: selectedTask.name,
      inputs: parsed,
    });
  }, [formValues, paramsJson, rawEdited, selectedShim, selectedTask]);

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

        <nav className="cs-lab-shims" aria-label="Shims">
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
            <div className="cs-meta">No JS shims in <code>shims/</code>.</div>
          </section>
        ) : (
          <>
            <section className="cs-lab-heading-row">
              <div className="cs-lab-heading-main">
                <h1 className="cs-lab-title">
                  {friendlyShimName(selectedShim.name)}{" "}
                  <span className="cs-meta">v{selectedShim.version}</span>
                </h1>
              </div>
              <div className="cs-lab-hint">
                <code>shims/{selectedShim.slug}/</code>
              </div>
            </section>

            {selectedShim.errors.length > 0 && (
              <div className="cs-notice cs-lab-banner" role="alert">
                <ul className="cs-lab-error-list">
                  {selectedShim.errors.map((err, i) => (
                    <li key={i} className="cs-meta">{err}</li>
                  ))}
                </ul>
              </div>
            )}

            {selectedShim.missingSecrets.length > 0 && (
              <div className="cs-notice cs-lab-banner">
                <div className="cs-meta">
                  Missing <code>{selectedShim.missingSecrets.join(", ")}</code>
                </div>
              </div>
            )}

            <section className="cs-lab-command-bar" aria-label="Try shim">
              <div className="cs-lab-task-row">
                <div className="cs-chip-row" role="tablist" aria-label="Actions">
                  {selectedShim.tasks.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      role="tab"
                      aria-selected={selectedTask?.name === t.name}
                      className={`cs-lab-task-pill${selectedTask?.name === t.name ? " is-active" : ""}`}
                      onClick={() => applyTaskDefaults(selectedShim, t.name)}
                    >
                      {friendlyTaskName(t.name)}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="cs-btn cs-btn-primary"
                  disabled={isPending || !selectedTask}
                  onClick={handleRunCurrent}
                >
                  {isPending ? "Running…" : "Run"}
                </button>
              </div>

              {selectedTask && (
                <ShimInputFields
                  inputSchema={selectedTask.inputSchema}
                  exampleInputs={selectedTask.exampleInputs}
                  values={formValues}
                  rawJson={paramsJson}
                  onChangeValues={(nextValues, serialized) => {
                    setFormValues(nextValues);
                    setParamsJson(serialized);
                    setRawEdited(false);
                  }}
                  onChangeRawJson={(nextJson) => {
                    setParamsJson(nextJson);
                    setRawEdited(true);
                  }}
                  onSubmitShortcut={handleRunCurrent}
                />
              )}

              {runError && (
                <div className="cs-lab-run-error" role="alert">
                  {runError}
                </div>
              )}
            </section>

            <section className="cs-lab-stage" aria-label="Preview">
              {lastRun && (
                <div className="cs-lab-stage-bar">
                  <span className="cs-meta cs-tabular">
                    {lastRun.summary}
                    {formatDuration(lastRun.durationMs)
                      ? ` · ${formatDuration(lastRun.durationMs)}`
                      : ""}
                  </span>
                  {lastRun.outputs.length > 1 && (
                    <div className="cs-chip-row" role="tablist" aria-label="Outputs">
                      {lastRun.outputs.map((out, idx) => (
                        <button
                          key={`${out.name}-${idx}`}
                          type="button"
                          role="tab"
                          aria-selected={activeOutputIdx === idx}
                          className={`cs-lab-task-pill${activeOutputIdx === idx ? " is-active" : ""}`}
                          onClick={() => setActiveOutputIdx(idx)}
                        >
                          {out.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {!activeOutput ? (
                <div className="cs-lab-stage-empty">
                  <div className="cs-meta">
                    {isPending ? "Running…" : "Click Run to preview output."}
                  </div>
                </div>
              ) : (
                <MediaPreview
                  source={{
                    name: activeOutput.name,
                    mimeType: activeOutput.mimeType,
                    byteSize: activeOutput.byteSize,
                    textContent: activeOutput.textContent,
                    dataBase64: activeOutput.dataBase64,
                  }}
                  variant="lab"
                  onSave={() => downloadLabOutput(activeOutput)}
                />
              )}
            </section>

            <details className="cs-lab-inspect">
              <summary className="cs-lab-inspect-summary">Details</summary>
              <div className="cs-lab-inspect-body">
                <div className="cs-chip-row" role="tablist" aria-label="Inspector tabs">
                  {(
                    [
                      ["console", "Console"],
                      ["manifest", "shim.json"],
                      ["code", selectedShim.entrypoint ?? "index.mjs"],
                      ["mcp", "Request JSON"],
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
                      {copiedKey === "mcp" ? "Copied" : "Copy"}
                    </button>
                  )}
                </div>

                {inspectTab === "console" && (
                  <pre className="cs-lab-pre">
                    {[
                      ...(selectedShim.readiness.logs.map((l) => `[ready] ${l}`)),
                      ...((lastRun?.logs ?? []).map((l) => `[run] ${l}`)),
                    ].join("\n") || "No logs yet."}
                  </pre>
                )}
                {inspectTab === "manifest" && (
                  <pre className="cs-lab-pre">{selectedShim.manifestText}</pre>
                )}
                {inspectTab === "code" && (
                  <pre className="cs-lab-pre">{selectedShim.sourceCode}</pre>
                )}
                {inspectTab === "mcp" && (
                  <pre className="cs-lab-pre">{mcpSnippet}</pre>
                )}
              </div>
            </details>
          </>
        )}
      </main>
    </div>
  );
}
