"use client";

import { useMemo, useState, type ChangeEvent, type KeyboardEvent } from "react";

export interface SchemaPropertySpec {
  type?: string;
  default?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  description?: string;
  items?: { type?: string };
}

export interface TaskInputSchema {
  type?: string;
  required?: string[];
  properties?: Record<string, SchemaPropertySpec>;
}

const MULTILINE_KEY_RE =
  /^(prompt|script|content|text|system|animation_prompt|description|style_notes|body|markdown)$/i;

function humanLabel(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .replace(/\bId\b/g, "ID")
    .replace(/\bIds\b/g, "IDs")
    .replace(/\bUrl\b/g, "URL")
    .replace(/\bFps\b/g, "FPS")
    .replace(/\bMs\b/g, "(ms)");
}

export function deriveSchemaDefaultValues(
  inputSchema: Record<string, unknown> | null | undefined,
  exampleInputs: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const schema = inputSchema as TaskInputSchema | null | undefined;
  const props = schema?.properties;
  if (props && typeof props === "object") {
    for (const [key, prop] of Object.entries(props)) {
      if (prop && typeof prop === "object" && "default" in prop && prop.default !== undefined) {
        out[key] = prop.default;
      }
    }
  }
  if (exampleInputs && typeof exampleInputs === "object") {
    for (const [key, val] of Object.entries(exampleInputs)) {
      if (val !== undefined) out[key] = val;
    }
  }
  return out;
}

interface FieldItem {
  key: string;
  label: string;
  required: boolean;
  kind: "enum" | "image" | "boolean" | "number" | "string_list" | "textarea" | "json" | "text";
  prop: SchemaPropertySpec;
}

function classifyField(
  key: string,
  prop: SchemaPropertySpec,
  value: unknown,
  required: boolean,
): FieldItem {
  let kind: FieldItem["kind"] = "text";
  const propType = prop.type ?? (Array.isArray(value) ? "array" : typeof value);

  if (key === "image_data_url") {
    kind = "image";
  } else if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    kind = "enum";
  } else if (propType === "boolean") {
    kind = "boolean";
  } else if (propType === "number" || propType === "integer") {
    kind = "number";
  } else if (
    propType === "array" &&
    (prop.items?.type === "string" ||
      (Array.isArray(value) && value.every((item) => typeof item === "string")))
  ) {
    kind = "string_list";
  } else if (
    propType === "object" ||
    propType === "array" ||
    (value !== null && typeof value === "object")
  ) {
    kind = "json";
  } else if (
    MULTILINE_KEY_RE.test(key) ||
    (typeof value === "string" && (value.length > 72 || value.includes("\n")))
  ) {
    kind = "textarea";
  }

  return { key, label: humanLabel(key), required, kind, prop };
}

function formatStringListValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(", ");
  if (typeof value === "string") return value;
  return "";
}

function parseStringListValue(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default function ShimInputFields({
  inputSchema,
  exampleInputs,
  values,
  rawJson,
  onChangeValues,
  onChangeRawJson,
  onSubmitShortcut,
}: {
  inputSchema: Record<string, unknown> | null | undefined;
  exampleInputs: Record<string, unknown> | null | undefined;
  values: Record<string, unknown>;
  rawJson: string;
  onChangeValues: (nextValues: Record<string, unknown>, serializedJson: string) => void;
  onChangeRawJson: (nextJson: string) => void;
  onSubmitShortcut?: () => void;
}) {
  const [fileError, setFileError] = useState<string | null>(null);

  const { primaryFields, optionalFields } = useMemo(() => {
    const schema = inputSchema as TaskInputSchema | null | undefined;
    const props = schema?.properties ?? {};
    const requiredSet = new Set(Array.isArray(schema?.required) ? schema.required : []);
    const exampleKeys = new Set(Object.keys(exampleInputs ?? {}));
    const allKeys = Array.from(
      new Set([...Object.keys(props), ...Object.keys(exampleInputs ?? {}), ...Object.keys(values)]),
    );

    const primary: FieldItem[] = [];
    const optional: FieldItem[] = [];

    for (const key of allKeys) {
      const prop = (props[key] ?? {}) as SchemaPropertySpec;
      const isReq = requiredSet.has(key);
      const item = classifyField(key, prop, values[key], isReq);
      if (isReq || exampleKeys.has(key) || key === "image_data_url") {
        primary.push(item);
      } else {
        optional.push(item);
      }
    }
    return { primaryFields: primary, optionalFields: optional };
  }, [exampleInputs, inputSchema, values]);

  const updateKey = (key: string, nextVal: unknown) => {
    const next = { ...values };
    if (nextVal === undefined) {
      delete next[key];
    } else {
      next[key] = nextVal;
    }
    onChangeValues(next, JSON.stringify(next, null, 2));
  };

  const handleShortcut = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && onSubmitShortcut) {
      e.preventDefault();
      onSubmitShortcut();
    }
  };

  const handleImagePick = (key: string, e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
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
        updateKey(key, reader.result);
      }
    };
    reader.onerror = () => setFileError("Failed to read image.");
    reader.readAsDataURL(file);
  };

  const renderField = (field: FieldItem) => {
    const val = values[field.key];

    if (field.kind === "image") {
      const dataUrl =
        typeof val === "string" && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(val)
          ? val
          : "";
      return (
        <div key={field.key} className="cs-field-block">
          <span className="cs-label">{field.label}</span>
          <input
            className="cs-input"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            aria-label={field.label}
            onChange={(e) => handleImagePick(field.key, e)}
          />
          {fileError && <span className="cs-meta">{fileError}</span>}
          {dataUrl && (
            <div className="cs-inline-actions cs-mt-xs">
              <img src={dataUrl} alt="Reference preview" className="cs-thumb-mini" />
              <button
                type="button"
                className="cs-btn cs-btn-compact"
                onClick={() => {
                  setFileError(null);
                  updateKey(field.key, undefined);
                }}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      );
    }

    if (field.kind === "enum") {
      const options = (field.prop.enum ?? []).map((opt) => String(opt));
      const selected = val !== undefined && val !== null ? String(val) : (options[0] ?? "");
      return (
        <label key={field.key} className="cs-field-block">
          <span className="cs-label">{field.label}</span>
          <select
            className="cs-select"
            value={selected}
            onChange={(e) => updateKey(field.key, e.target.value)}
          >
            {options.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </label>
      );
    }

    if (field.kind === "boolean") {
      return (
        <label key={field.key} className="cs-check-field">
          <input
            type="checkbox"
            checked={Boolean(val)}
            onChange={(e) => updateKey(field.key, e.target.checked)}
          />
          <span>{field.label}</span>
        </label>
      );
    }

    if (field.kind === "number") {
      return (
        <label key={field.key} className="cs-field-block">
          <span className="cs-label">{field.label}</span>
          <input
            className="cs-input"
            type="number"
            min={field.prop.minimum}
            max={field.prop.maximum}
            step={field.prop.type === "integer" ? 1 : "any"}
            value={val === undefined || val === null ? "" : String(val)}
            onKeyDown={handleShortcut}
            onChange={(e) => {
              const raw = e.target.value;
              updateKey(field.key, raw === "" ? undefined : Number(raw));
            }}
          />
        </label>
      );
    }

    if (field.kind === "string_list") {
      return (
        <label key={field.key} className="cs-field-block">
          <span className="cs-label">{field.label}</span>
          <input
            className="cs-input"
            type="text"
            placeholder="Comma-separated"
            value={formatStringListValue(val)}
            onKeyDown={handleShortcut}
            onChange={(e) => {
              const list = parseStringListValue(e.target.value);
              updateKey(field.key, list.length > 0 ? list : undefined);
            }}
          />
        </label>
      );
    }

    if (field.kind === "json") {
      const textVal =
        typeof val === "string"
          ? val
          : val === undefined
            ? ""
            : JSON.stringify(val, null, 2);
      return (
        <label key={field.key} className="cs-field-block">
          <span className="cs-label">{field.label}</span>
          <textarea
            className="cs-textarea cs-textarea-mono"
            rows={3}
            spellCheck={false}
            value={textVal}
            onKeyDown={handleShortcut}
            onChange={(e) => {
              const next = e.target.value;
              if (!next.trim()) {
                updateKey(field.key, undefined);
                return;
              }
              try {
                updateKey(field.key, JSON.parse(next));
              } catch {
                updateKey(field.key, next);
              }
            }}
          />
        </label>
      );
    }

    if (field.kind === "textarea") {
      return (
        <label key={field.key} className="cs-field-block">
          <span className="cs-label">{field.label}</span>
          <textarea
            className="cs-textarea"
            rows={3}
            value={typeof val === "string" ? val : val === undefined || val === null ? "" : String(val)}
            onKeyDown={handleShortcut}
            onChange={(e) => updateKey(field.key, e.target.value)}
          />
        </label>
      );
    }

    return (
      <label key={field.key} className="cs-field-block">
        <span className="cs-label">{field.label}</span>
        <input
          className="cs-input"
          type="text"
          value={val === undefined || val === null ? "" : String(val)}
          onKeyDown={handleShortcut}
          onChange={(e) => updateKey(field.key, e.target.value)}
        />
      </label>
    );
  };

  return (
    <div className="cs-stack-sm">
      {primaryFields.length > 0 && (
        <div className="cs-stack-sm">{primaryFields.map(renderField)}</div>
      )}

      {optionalFields.length > 0 && (
        <details className="cs-disclosure cs-disclosure-compact">
          <summary>More options ({optionalFields.length})</summary>
          <div className="cs-form-grid">{optionalFields.map(renderField)}</div>
        </details>
      )}

      <details className="cs-disclosure cs-disclosure-compact">
        <summary>JSON</summary>
        <textarea
          className="cs-textarea cs-textarea-mono"
          rows={4}
          spellCheck={false}
          aria-label="Task inputs JSON"
          value={rawJson}
          onKeyDown={handleShortcut}
          onChange={(e) => onChangeRawJson(e.target.value)}
        />
      </details>
    </div>
  );
}
