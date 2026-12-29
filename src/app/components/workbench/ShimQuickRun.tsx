"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { runShimTaskAction, type ShimQuickRunResult } from "@/app/actions";
import type { InstalledShim } from "@/runtime/store";
import { extractExampleInputsObject, friendlyTaskName } from "@/core/ui-labels";
import HtmlArtifactPreview from "../HtmlArtifactPreview";
import { notifyStudioRefresh } from "../useStudioSync";
import WorkbenchSplitPane from "./WorkbenchSplitPane";

interface FieldSpec {
  name: string;
  label: string;
  kind: "text" | "textarea" | "number" | "boolean" | "json" | "image";
  defaultValue: unknown;
}

function deriveFieldSpecs(
  shim: InstalledShim,
  taskName: string,
  defaults: Record<string, unknown>,
): FieldSpec[] {
  const tasks = Array.isArray(shim.manifest_json?.tasks)
    ? (shim.manifest_json.tasks as Array<Record<string, unknown>>)
    : [];
  const taskDef = tasks.find((t) => t.name === taskName);
  const schema =
    taskDef?.input_schema && typeof taskDef.input_schema === "object"
      ? (taskDef.input_schema as { properties?: Record<string, { type?: string; description?: string }> })
      : null;

  const keys = new Set<string>([
    ...Object.keys(schema?.properties ?? {}),
    ...Object.keys(defaults),
  ]);

  const specs: FieldSpec[] = [];
  for (const key of keys) {
    const prop = schema?.properties?.[key];
    const val = defaults[key];
    const propType = prop?.type ?? typeof val;
    let kind: FieldSpec["kind"] = "text";
    if (key === "image_data_url") {
      kind = "image";
    } else if (propType === "boolean") {
      kind = "boolean";
    } else if (propType === "number" || propType === "integer") {
      kind = "number";
    } else if (
      propType === "object" ||
      propType === "array" ||
      (val !== null && typeof val === "object")
    ) {
      kind = "json";
    } else if (
      typeof val === "string" &&
      (val.length > 72 || val.includes("\n") || /text|content|prompt|code|body|markdown|script/i.test(key))
    ) {
      kind = "textarea";
    }
    specs.push({
      name: key,
      label: key.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      kind,
      defaultValue: val,
    });
  }
  return specs;
}

function serializeFormValues(values: Record<string, unknown>): string {
  return JSON.stringify(values, null, 2);
}

export default function ShimQuickRun({
  shim,
  layoutMode = "split",
  splitPercent = 50,
  onSplitPercentChange,
}: {
  shim: InstalledShim;
  defaultOpen?: boolean;
  layoutMode?: "split" | "stack";
  splitPercent?: number;
  onSplitPercentChange?: (pct: number) => void;
}) {
  const router = useRouter();
  const initialTask = shim.tasks[0]?.name ?? "";
  const [taskName, setTaskName] = useState(initialTask);
  const initialDefaults = useMemo(
    () => (initialTask ? extractExampleInputsObject(shim.manifest_json, initialTask) : {}),
    [shim.manifest_json, initialTask],
  );
  const [formValues, setFormValues] = useState<Record<string, unknown>>(initialDefaults);
  const [inputsJson, setInputsJson] = useState(() => serializeFormValues(initialDefaults));
  const [rawEdited, setRawEdited] = useState(false);
  const [result, setResult] = useState<ShimQuickRunResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const fieldSpecs = useMemo(
    () => (taskName ? deriveFieldSpecs(shim, taskName, formValues) : []),
    [shim, taskName, formValues],
  );

  if (shim.tasks.length === 0) return null;

  const handleTaskChange = (nextTask: string) => {
    const nextDefaults = extractExampleInputsObject(shim.manifest_json, nextTask);
    setTaskName(nextTask);
    setFormValues(nextDefaults);
    setInputsJson(serializeFormValues(nextDefaults));
    setRawEdited(false);
    setFileError(null);
    setResult(null);
  };

  const updateField = (name: string, value: unknown) => {
    setFormValues((prev) => {
      const next = { ...prev, [name]: value };
      setInputsJson(serializeFormValues(next));
      setRawEdited(false);
      return next;
    });
  };

  const handleRun = () => {
    setResult(null);
    startTransition(async () => {
      const payload = rawEdited ? inputsJson : serializeFormValues(formValues);
      const res = await runShimTaskAction({
        shimVersionId: shim.shim_version_id,
        taskName,
        inputsJson: payload,
      });
      setResult(res);
      notifyStudioRefresh();
      router.refresh();
    });
  };

  const mime = (result?.mimeType ?? "").toLowerCase();
  const htmlOutput = useMemo(() => {
    if (!result) return null;
    const match = result.outputs?.find((o) =>
      (o.mimeType ?? "").toLowerCase().startsWith("text/html"),
    );
    if (match) return match;
    if (mime.startsWith("text/html") && result.downloadUrl) {
      return { name: `${shim.shim_name}.html`, mimeType: result.mimeType, downloadUrl: result.downloadUrl };
    }
    return null;
  }, [mime, result, shim.shim_name]);

  const controls = (
    <div className="cs-composer cs-quickrun">
      <div className="cs-quickrun-bar">
        <select
          className="cs-select cs-quickrun-select"
          value={taskName}
          onChange={(e) => handleTaskChange(e.target.value)}
          aria-label="Select task"
        >
          {shim.tasks.map((t) => (
            <option key={t.name} value={t.name}>
              {friendlyTaskName(t.name)}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="cs-btn cs-btn-primary"
          disabled={isPending || !taskName}
          onClick={handleRun}
        >
          {isPending ? "Running…" : "Run"}
        </button>
      </div>

      {fieldSpecs.length > 0 && (
        <div className="cs-stack-sm">
          {fieldSpecs.map((field) => {
            const val = formValues[field.name];
            if (field.kind === "image") {
              const dataUrl = typeof val === "string" && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(val)
                ? val
                : "";
              return (
                <div key={field.name} className="cs-field-block">
                  <span className="cs-label">{field.label}</span>
                  <input
                    className="cs-input"
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    aria-label={field.label}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      setFileError(null);
                      if (!file) return;
                      if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) {
                        setFileError("Choose a PNG, JPEG, WebP, or GIF image.");
                        return;
                      }
                      if (file.size > 4 * 1024 * 1024) {
                        setFileError("Image must be 4 MB or smaller.");
                        return;
                      }
                      const reader = new FileReader();
                      reader.onload = () => {
                        if (typeof reader.result === "string") {
                          updateField(field.name, reader.result);
                        }
                      };
                      reader.onerror = () => setFileError("Failed to read image file.");
                      reader.readAsDataURL(file);
                    }}
                  />
                  {fileError && <span className="cs-meta">{fileError}</span>}
                  {dataUrl && (
                    <div className="cs-stack-sm">
                      <img src={dataUrl} alt="Selected reference" className="cs-media-img" />
                      <button
                        type="button"
                        className="cs-btn"
                        onClick={() => {
                          setFileError(null);
                          updateField(field.name, "");
                        }}
                      >
                        Clear image
                      </button>
                    </div>
                  )}
                </div>
              );
            }
            if (field.kind === "boolean") {
              return (
                <label key={field.name} className="cs-check-field">
                  <input
                    type="checkbox"
                    checked={Boolean(val)}
                    onChange={(e) => updateField(field.name, e.target.checked)}
                  />
                  <span>{field.label}</span>
                </label>
              );
            }
            if (field.kind === "textarea" || field.kind === "json") {
              const textVal =
                typeof val === "string"
                  ? val
                  : val === undefined
                    ? ""
                    : JSON.stringify(val, null, 2);
              return (
                <label key={field.name} className="cs-field-block">
                  <span className="cs-label">{field.label}</span>
                  <textarea
                    className={`cs-textarea${field.kind === "json" ? " cs-textarea-mono" : ""}`}
                    rows={3}
                    value={textVal}
                    onChange={(e) => {
                      if (field.kind === "json") {
                        try {
                          updateField(field.name, JSON.parse(e.target.value));
                        } catch {
                          updateField(field.name, e.target.value);
                        }
                      } else {
                        updateField(field.name, e.target.value);
                      }
                    }}
                  />
                </label>
              );
            }
            return (
              <label key={field.name} className="cs-field-block">
                <span className="cs-label">{field.label}</span>
                <input
                  className="cs-input"
                  type={field.kind === "number" ? "number" : "text"}
                  value={val === undefined || val === null ? "" : String(val)}
                  onChange={(e) =>
                    updateField(
                      field.name,
                      field.kind === "number" ? Number(e.target.value) : e.target.value,
                    )
                  }
                />
              </label>
            );
          })}
        </div>
      )}

      <details className="cs-disclosure cs-disclosure-compact">
        <summary>Edit raw JSON</summary>
        <textarea
          className="cs-textarea cs-textarea-mono"
          rows={5}
          aria-label="Task inputs JSON"
          value={inputsJson}
          onChange={(e) => {
            setInputsJson(e.target.value);
            setRawEdited(true);
          }}
        />
      </details>
    </div>
  );

  const output = (
    <div className="cs-output-panel">
      <div className="cs-label">Live output preview</div>
      {result ? (
        <div
          role="status"
          aria-live="polite"
          className={`cs-feedback ${result.ok ? "cs-feedback-ok" : "cs-feedback-err"}`}
        >
          <div className="cs-mb-xs">{result.message}</div>
          {result.errorHint && <div className="cs-meta cs-mb-xs">{result.errorHint}</div>}
          {htmlOutput && (
            <div className="cs-mb-sm">
              <HtmlArtifactPreview
                downloadUrl={htmlOutput.downloadUrl}
                title={htmlOutput.name || `${shim.shim_name} preview`}
                heightClass="inline"
              />
            </div>
          )}
          {result.inlineUrl && mime.startsWith("audio/") && (
            <audio controls src={result.inlineUrl} className="cs-media-full cs-mb-xs" />
          )}
          {result.inlineUrl && mime.startsWith("video/") && (
            <video controls playsInline src={result.inlineUrl} className="cs-media-video cs-mb-xs" />
          )}
          {result.inlineUrl && mime.startsWith("image/") && (
            <img src={result.inlineUrl} alt="Output preview" className="cs-media-img cs-mb-xs" />
          )}
          {result.outputs && result.outputs.length > 0 ? (
            <div className="cs-stack-sm cs-mb-xs">
              {result.outputs.map((out, idx) => (
                <a
                  key={`${out.downloadUrl}-${idx}`}
                  href={out.downloadUrl}
                  className="cs-feed-link"
                  download={out.name || undefined}
                >
                  Download {out.name || `output ${idx + 1}`}
                </a>
              ))}
            </div>
          ) : (
            result.downloadUrl && (
              <div className="cs-mb-xs">
                <a href={result.downloadUrl} className="cs-feed-link" download>
                  Download output
                </a>
              </div>
            )
          )}
          {result.outputJson && (
            <details className="cs-disclosure cs-disclosure-compact" open>
              <summary>Structured output</summary>
              <pre className="cs-pre cs-pre-scroll">{result.outputJson}</pre>
            </details>
          )}
        </div>
      ) : (
        <div className="cs-empty">
          <div className="cs-empty-heading">Ready to run</div>
          <p className="cs-meta cs-empty-copy">
            Choose an action, adjust inputs on the left, and click <strong>Run</strong> to inspect output here.
          </p>
        </div>
      )}
    </div>
  );

  return (
    <WorkbenchSplitPane
      layoutMode={layoutMode}
      splitPercent={splitPercent}
      onSplitPercentChange={onSplitPercentChange}
      left={controls}
      right={output}
      leftLabel="Shim task inputs"
      rightLabel="Shim task output"
    />
  );
}
