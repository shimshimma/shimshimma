"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { runShimTaskAction, type ShimQuickRunResult } from "@/app/actions";
import { isPreviewableMime } from "@/core/media";
import type { InstalledShim } from "@/runtime/store";
import { extractExampleInputsObject, friendlyTaskName, getWebTryBlockReason } from "@/core/ui-labels";
import MediaPreview from "../MediaPreview";
import ShimInputFields, { deriveSchemaDefaultValues } from "../ShimInputFields";
import { notifyStudioRefresh } from "../useStudioSync";
import WorkbenchSplitPane from "./WorkbenchSplitPane";

function getTaskInputSchema(
  shim: InstalledShim,
  taskName: string,
): Record<string, unknown> | null {
  const tasks = Array.isArray(shim.manifest_json?.tasks)
    ? (shim.manifest_json.tasks as Array<Record<string, unknown>>)
    : [];
  const taskDef = tasks.find((t) => t.name === taskName);
  return taskDef?.input_schema && typeof taskDef.input_schema === "object"
    ? (taskDef.input_schema as Record<string, unknown>)
    : null;
}

interface ParsedModelReply {
  model: string;
  reply: string;
  ok: boolean;
  latencyMs?: number;
  tokens?: number;
  error?: string;
}

function extractReadableOutput(outputJson: string | undefined): {
  modelReplies: ParsedModelReply[];
  modelList: Array<{ id: string; name?: string; free?: boolean }>;
  docs: Array<{ title: string; slug: string; snippet?: string }>;
  textSnippet: string | null;
} {
  if (!outputJson) {
    return { modelReplies: [], modelList: [], docs: [], textSnippet: null };
  }
  try {
    const parsed = JSON.parse(outputJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return { modelReplies: [], modelList: [], docs: [], textSnippet: null };
    }

    const modelReplies: ParsedModelReply[] = [];
    if (Array.isArray(parsed.results)) {
      for (const item of parsed.results) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        const model = String(r.model_used ?? r.model_requested ?? r.model ?? "Model");
        const reply = typeof r.reply === "string" ? r.reply.trim() : "";
        const err = typeof r.error === "string" ? r.error : undefined;
        if (reply || err) {
          modelReplies.push({
            model,
            reply,
            ok: r.ok !== false && !err,
            latencyMs: typeof r.latency_ms === "number" ? r.latency_ms : undefined,
            tokens: typeof r.total_tokens === "number" ? r.total_tokens : undefined,
            error: err,
          });
        }
      }
    }

    const modelList: Array<{ id: string; name?: string; free?: boolean }> = [];
    if (Array.isArray(parsed.models)) {
      for (const item of parsed.models.slice(0, 12)) {
        if (!item || typeof item !== "object") continue;
        const m = item as Record<string, unknown>;
        const id = typeof m.id === "string" ? m.id : "";
        if (id) {
          modelList.push({
            id,
            name: typeof m.name === "string" ? m.name : undefined,
            free: m.is_free === true || id.endsWith(":free"),
          });
        }
      }
    }

    const docs: Array<{ title: string; slug: string; snippet?: string }> = [];
    const docArr = Array.isArray(parsed.documents)
      ? parsed.documents
      : Array.isArray(parsed.chunks)
        ? parsed.chunks
        : [];
    for (const item of docArr.slice(0, 8)) {
      if (!item || typeof item !== "object") continue;
      const d = item as Record<string, unknown>;
      const slug = typeof d.slug === "string" ? d.slug : "";
      const title = typeof d.title === "string" ? d.title : slug || "Note";
      const snippet =
        typeof d.excerpt === "string"
          ? d.excerpt
          : typeof d.content === "string"
            ? d.content.slice(0, 180)
            : undefined;
      docs.push({ title, slug, snippet });
    }

    const textSnippet =
      typeof parsed.reply === "string" && parsed.reply.trim()
        ? parsed.reply.trim()
        : typeof parsed.content === "string" && parsed.content.trim()
          ? parsed.content.trim()
          : typeof parsed.upper === "string" && parsed.upper.trim()
            ? parsed.upper.trim()
            : null;

    return { modelReplies, modelList, docs, textSnippet };
  } catch {
    return { modelReplies: [], modelList: [], docs: [], textSnippet: null };
  }
}

export default function ShimQuickRun({
  shim,
  layoutMode = "split",
  splitPercent = 50,
  onSplitPercentChange,
}: {
  shim: InstalledShim;
  layoutMode?: "split" | "stack";
  splitPercent?: number;
  onSplitPercentChange?: (pct: number) => void;
}) {
  const router = useRouter();
  const initialTask = shim.tasks[0]?.name ?? "";
  const [taskName, setTaskName] = useState(initialTask);

  const taskSchema = useMemo(
    () => (taskName ? getTaskInputSchema(shim, taskName) : null),
    [shim, taskName],
  );
  const taskExamples = useMemo(
    () => (taskName ? extractExampleInputsObject(shim.manifest_json, taskName) : {}),
    [shim.manifest_json, taskName],
  );

  const initialDefaults = useMemo(
    () => deriveSchemaDefaultValues(taskSchema, taskExamples),
    [taskSchema, taskExamples],
  );

  const [formValues, setFormValues] = useState<Record<string, unknown>>(initialDefaults);
  const [inputsJson, setInputsJson] = useState(() => JSON.stringify(initialDefaults, null, 2));
  const [rawEdited, setRawEdited] = useState(false);
  const [result, setResult] = useState<ShimQuickRunResult | null>(null);
  const [isPending, startTransition] = useTransition();
  const localAiBlockReason = useMemo(() => getWebTryBlockReason(shim, taskName), [shim, taskName]);

  const readable = useMemo(() => extractReadableOutput(result?.outputJson), [result?.outputJson]);

  const primaryOutput = useMemo(() => {
    if (!result) return null;
    if (result.outputs && result.outputs.length > 0) {
      const hit = result.outputs.find((o) => isPreviewableMime(o.mimeType)) ?? result.outputs[0];
      if (hit) {
        return {
          name: hit.name || `${shim.shim_name}-output`,
          mimeType: hit.mimeType || result.mimeType || "application/octet-stream",
          inlineUrl: hit.inlineUrl || (hit.downloadUrl ? `${hit.downloadUrl}?inline=1` : null),
          downloadUrl: hit.downloadUrl || null,
        };
      }
    }
    if ((result.inlineUrl || result.downloadUrl) && isPreviewableMime(result.mimeType)) {
      return {
        name: `${shim.shim_name}-output`,
        mimeType: result.mimeType || "application/octet-stream",
        inlineUrl: result.inlineUrl ?? null,
        downloadUrl: result.downloadUrl ?? null,
      };
    }
    return null;
  }, [result, shim.shim_name]);

  if (shim.tasks.length === 0) return null;

  const handleTaskChange = (nextTask: string) => {
    const nextSchema = getTaskInputSchema(shim, nextTask);
    const nextExamples = extractExampleInputsObject(shim.manifest_json, nextTask);
    const nextDefaults = deriveSchemaDefaultValues(nextSchema, nextExamples);
    setTaskName(nextTask);
    setFormValues(nextDefaults);
    setInputsJson(JSON.stringify(nextDefaults, null, 2));
    setRawEdited(false);
    setResult(null);
  };

  const handleRun = () => {
    if (localAiBlockReason) return;
    setResult(null);
    startTransition(async () => {
      const payload = rawEdited ? inputsJson : JSON.stringify(formValues, null, 2);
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

  const controls = (
    <div className="cs-composer cs-quickrun">
      <div className="cs-quickrun-bar">
        <select
          className="cs-select cs-quickrun-select"
          value={taskName}
          onChange={(e) => handleTaskChange(e.target.value)}
          aria-label="Select action"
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
          disabled={isPending || !taskName || Boolean(localAiBlockReason)}
          onClick={handleRun}
        >
          {isPending ? "Running…" : "Run"}
        </button>
      </div>

      {localAiBlockReason && (
        <div role="status" className="cs-notice cs-mb-0">
          <div className="cs-notice-title">Disabled in web preview</div>
          <div className="cs-meta">{localAiBlockReason}</div>
        </div>
      )}

      <ShimInputFields
        inputSchema={taskSchema}
        exampleInputs={taskExamples}
        values={formValues}
        rawJson={inputsJson}
        onChangeValues={(nextValues, serialized) => {
          setFormValues(nextValues);
          setInputsJson(serialized);
          setRawEdited(false);
        }}
        onChangeRawJson={(nextJson) => {
          setInputsJson(nextJson);
          setRawEdited(true);
        }}
        onSubmitShortcut={handleRun}
      />
    </div>
  );

  const hasReadableCards =
    readable.modelReplies.length > 0 ||
    readable.modelList.length > 0 ||
    readable.docs.length > 0 ||
    Boolean(readable.textSnippet);

  const output = (
    <div className="cs-output-panel cs-stack-sm">
      <div className="cs-label cs-mb-0">Output</div>
      {result ? (
        <div className="cs-stack-sm">
          <div
            role="status"
            aria-live="polite"
            className={`cs-feedback ${result.ok ? "cs-feedback-ok" : "cs-feedback-err"}`}
          >
            <div>{result.message}</div>
            {result.errorHint && <div className="cs-meta cs-mt-xs">{result.errorHint}</div>}
          </div>

          {readable.modelReplies.length > 0 && (
            <div className="cs-result-cards">
              {readable.modelReplies.map((item, idx) => (
                <article key={`${item.model}-${idx}`} className="cs-result-card">
                  <div className="cs-result-card-head">
                    <span className="cs-client-chip cs-tone-plum">{item.model}</span>
                    <span className="cs-meta cs-tabular">
                      {item.latencyMs !== undefined ? `${item.latencyMs}ms` : ""}
                      {item.latencyMs !== undefined && item.tokens !== undefined ? " · " : ""}
                      {item.tokens !== undefined ? `${item.tokens} tok` : ""}
                    </span>
                  </div>
                  <div className={item.ok ? "cs-result-card-body" : "cs-result-card-body cs-status-err"}>
                    {item.ok ? item.reply : item.error}
                  </div>
                </article>
              ))}
            </div>
          )}

          {readable.modelList.length > 0 && (
            <div className="cs-chip-row">
              {readable.modelList.map((m) => (
                <span
                  key={m.id}
                  className={`cs-client-chip ${m.free ? "cs-tone-sage" : "cs-tone-neutral"}`}
                  title={m.name ?? m.id}
                >
                  {m.id}
                </span>
              ))}
            </div>
          )}

          {readable.docs.length > 0 && (
            <div className="cs-result-cards">
              {readable.docs.map((d, idx) => (
                <article key={`${d.slug}-${idx}`} className="cs-result-card">
                  <div className="cs-result-card-head">
                    <strong>{d.title}</strong>
                    {d.slug && <code className="cs-meta">{d.slug}</code>}
                  </div>
                  {d.snippet && <div className="cs-result-card-body cs-meta">{d.snippet}</div>}
                </article>
              ))}
            </div>
          )}

          {readable.textSnippet && readable.modelReplies.length === 0 && (
            <div className="cs-result-card">
              <div className="cs-result-card-body">{readable.textSnippet}</div>
            </div>
          )}

          {primaryOutput && !hasReadableCards && (
            <MediaPreview
              source={{
                name: primaryOutput.name,
                mimeType: primaryOutput.mimeType,
                inlineUrl: primaryOutput.inlineUrl,
                downloadUrl: primaryOutput.downloadUrl,
              }}
              variant="compact"
            />
          )}

          {primaryOutput && hasReadableCards && !primaryOutput.mimeType.toLowerCase().includes("json") && (
            <MediaPreview
              source={{
                name: primaryOutput.name,
                mimeType: primaryOutput.mimeType,
                inlineUrl: primaryOutput.inlineUrl,
                downloadUrl: primaryOutput.downloadUrl,
              }}
              variant="compact"
            />
          )}

          {result.outputs && result.outputs.length > 1 && (
            <div className="cs-inline-actions">
              {result.outputs.map((out, idx) => (
                <a
                  key={`${out.downloadUrl}-${idx}`}
                  href={out.downloadUrl}
                  className="cs-feed-link"
                  download={out.name || undefined}
                >
                  Download {out.name || `file ${idx + 1}`}
                </a>
              ))}
            </div>
          )}

          {result.outputJson && (
            <details className="cs-disclosure cs-disclosure-compact">
              <summary>Raw JSON</summary>
              <pre className="cs-pre cs-pre-scroll">{result.outputJson}</pre>
            </details>
          )}
        </div>
      ) : (
        <div className="cs-empty">
          <div className="cs-meta">Pick an action and click Run.</div>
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
