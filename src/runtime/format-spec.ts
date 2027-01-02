// lib/shim-format-spec.ts
// Authoritative v2.0 shim format helpers, starter blueprints, and entrypoint validation
// shared by the Remote MCP authoring tools and ZIP import/export.

export const ENTRYPOINT_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(?:mjs|js|py)$/;

export function isValidEntrypointFilename(filename: string): boolean {
  const trimmed = filename.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
    return false;
  }
  return ENTRYPOINT_FILENAME_RE.test(trimmed);
}

export interface ShimStarterBlueprint {
  id: string;
  category: string;
  title: string;
  tagline: string;
  entrypoint: string;
  manifest: Record<string, unknown>;
  sourceCode: string;
}

export const SHIM_STARTER_BLUEPRINTS: ShimStarterBlueprint[] = [
  {
    id: "hello-text",
    category: "utility",
    title: "Hello Text Transform",
    tagline: "Zero-key sandboxed JS shim that trims and transforms text.",
    entrypoint: "index.mjs",
    manifest: {
      schema_version: "2.0",
      name: "hello-mjs",
      version: "1.0.0",
      runtime: "amplify_js",
      ai_policy: "none",
      cost_class: "free",
      approval_rule: "auto",
      description: "Transforms text inside the sandboxed JS runtime.",
      readiness: {
        strategy: "js_ready_hook",
        notes: "Runs ready(ctx) before publish and first execution.",
      },
      network: [],
      secrets: [],
      tasks: [
        {
          name: "transform",
          description: "Uppercases and trims input text.",
          when_to_use: "Use as a quick starter smoke test for custom JS shims.",
          example_inputs: [{ name: "text", mode: "inline", value: "hello world" }],
          input_schema: {
            type: "object",
            properties: { text: { type: "string", description: "Text to transform." } },
            required: ["text"],
          },
          output_schema: { type: "object" },
        },
      ],
    },
    sourceCode: `// Structured logging via ctx.logger.{trace,debug,info,warn,error}(msg, fields)
// is captured in run logs AND forwarded to CloudWatch (controlled by LOG_LEVEL).
// Never log raw secrets, API keys, tokens, or credentials.
export async function ready(ctx) {
  ctx?.logger?.debug?.("Checking starter shim runtime");
  ctx?.logger?.info?.("hello-mjs ready in sandbox");
  return {
    ready: true,
    summary: "hello-mjs ready in sandbox",
    checks: [{ name: "runtime", ok: true, detail: "no secrets or network required" }],
  };
}

export async function run(input, ctx) {
  const startedAt = Date.now();
  const task = String(input?.task ?? "transform");
  const text = String(input?.params?.text ?? "").trim();

  ctx?.logger?.debug?.("Received transform input", { task, char_count: text.length });
  if (!text) {
    ctx?.logger?.warn?.("Empty text received", { task });
    return { status: "failed", summary: "Missing required 'text' parameter.", outputs: [] };
  }

  try {
    const duration_ms = Math.max(0, Date.now() - startedAt);
    ctx?.logger?.info?.("Transform completed", { task, char_count: text.length, duration_ms });
    return {
      status: "succeeded",
      summary: \`Transformed \${text.length} char(s)\`,
      outputs: [
        {
          name: "response.md",
          mime_type: "text/markdown",
          inline_value: \`# Response\n\n\${text.toUpperCase()}\n\`,
        },
        {
          name: "result.json",
          mime_type: "application/json",
          inline_value: { upper: text.toUpperCase(), length: text.length },
        },
      ],
      metrics: { length: text.length, duration_ms },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx?.logger?.error?.("Transform failed", { task, error: message });
    return { status: "failed", summary: message, outputs: [] };
  }
}
`,
  },
  {
    id: "hello-python",
    category: "python",
    title: "Hello Python Venv",
    tagline: "Isolated Python 3 virtualenv shim with optional PyPI packages and automatic IoC OpenAI proxy.",
    entrypoint: "main.py",
    manifest: {
      schema_version: "2.0",
      name: "hello-python",
      version: "1.0.0",
      runtime: "python_venv",
      ai_policy: "none",
      cost_class: "free",
      approval_rule: "auto",
      description: "Analyzes text inside an isolated Python virtualenv.",
      readiness: {
        strategy: "python_ready_hook",
        notes: "Runs ready(ctx) inside a cached uv or python3 -m venv environment.",
      },
      packages: [],
      network: [],
      secrets: [],
      tasks: [
        {
          name: "analyze",
          ai_modes: ["api", "custom_ai"],
          description: "Returns word/character statistics using Python.",
          when_to_use: "Use as a starter smoke test for custom python_venv shims.",
          example_inputs: [{ name: "text", mode: "inline", value: "hello python" }],
          input_schema: {
            type: "object",
            properties: { text: { type: "string", description: "Text to analyze." } },
            required: ["text"],
          },
          output_schema: { type: "object" },
        },
      ],
    },
    sourceCode: `import platform

def ready(ctx):
    ctx["logger"].info("Checking Python shim runtime", {"python": platform.python_version()})
    return {
        "ready": True,
        "summary": f"hello-python ready on Python {platform.python_version()}",
        "checks": [{"name": "python_runtime", "ok": True, "detail": platform.python_version()}],
    }

def run(input_data, ctx):
    params = input_data.get("params", {}) if isinstance(input_data, dict) else {}
    text = str(params.get("text", "")).strip()
    if not text:
        return {"status": "failed", "summary": "Missing required 'text' parameter.", "outputs": []}
    words = text.split()
    return {
        "status": "succeeded",
        "summary": f"Analyzed {len(words)} word(s) in Python",
        "outputs": [
            {
                "name": "response.md",
                "mime_type": "text/markdown",
                "inline_value": f"# Python Response\n\n{text.upper()}\n",
            },
            {
                "name": "result.json",
                "mime_type": "application/json",
                "inline_value": {"upper": text.upper(), "word_count": len(words), "char_count": len(text)},
            },
        ],
    }
`,
  },
];

export const SHIM_FORMAT_SPEC = {
  schema_version: "2.0",
  package_format: "zip",
  required_files: ["shim.json"],
  entrypoint_rules: {
    pattern: ENTRYPOINT_FILENAME_RE.source,
    default: "index.mjs",
    default_by_runtime: {
      amplify_js: "index.mjs",
      python_venv: "main.py",
    },
    exports: ["ready(ctx)", "run(input, ctx)"],
  },
  input_contract: {
    shape: { task: "string", params: "Record<string, unknown>" },
    python_note:
      'Python shims receive input_data = {"task": str, "params": dict}. Read task arguments from input_data.get("params", {}), not input_data["inputs"].',
  },
  output_contract: {
    shape: {
      status: "'succeeded' | 'failed'",
      summary: "string",
      outputs: "Array<OutputItem>",
      metrics: "Record<string, unknown> (optional)",
    },
    text_or_json: {
      fields: ["name", "mime_type", "inline_value"],
      note: "Use inline_value (string or JSON-serializable object/array) for UTF-8 text, Markdown, CSV, SVG, HTML, and JSON outputs.",
    },
    binary: {
      fields: ["name", "mime_type", "data_base64"],
      note: 'Use data_base64 (raw base64 ASCII string, no data: URI prefix) for binary media (PNG, GIF, WAV, MP3, MP4, PDF, MIDI, STL, GLB). For convenience, data:<mime>;base64,... URIs, content_base64, base64, and inline_value with encoding: "base64" are also decoded automatically.',
    },
  },
  runtimes: ["amplify_js", "python_venv", "aws_bridge"] as const,
  ai_policies: ["none", "hosted_api", "local_model"] as const,
  ai_modes: ["api", "custom_ai"] as const,
  cost_classes: ["free", "low", "medium", "high"] as const,
  approval_rules: ["auto", "operator_required"] as const,
  logging: {
    levels: ["trace", "debug", "info", "warn", "error"] as const,
    api: "ctx.logger.<level>(message, fields?)",
    compat: ["ctx.log(message, fields?)", "console.{trace,debug,log,info,warn,error}"],
    env_control: "LOG_LEVEL",
    cloudwatch_forwarding: true,
  },
  limits: {
    max_zip_bytes: 2_000_000,
    max_source_bytes: 200_000,
    max_tasks: 32,
    max_network_hosts: 32,
    max_secrets: 32,
  },
};

export function renderShimFormatMarkdown(): string {
  return [
    "# ShimShimma Shim Format (v2.0)",
    "",
    "Each shim is packaged as a `.zip` archive containing:",
    "- `shim.json` — manifest describing name, version, runtime, secrets, network hosts, and tasks.",
    "- `index.mjs` (or another plain `.mjs` / `.js` filename) — required for `amplify_js` shims.",
    "- `main.py` (or another plain `.py` filename) — required for `python_venv` shims.",
    "",
    "## Exported Entrypoint Functions",
    "- `export async function ready(ctx)` / `def ready(ctx)` — returns `{ ready, summary, checks }`.",
    "- `export async function run(input, ctx)` / `def run(input_data, ctx)` — receives `{ task, params }` and returns `{ status, summary, outputs }`.",
    "- AI-capable tasks may declare `ai_modes: ['api', 'custom_ai']`. MCP calls default to `custom_ai` when supported, using the connected chat model through a resumable ticket; `ai_mode: 'api'` explicitly selects the shim's native provider when the user requests it. Custom AI mode calls `await ctx.request_ai({ model, messages, required_format }, nativeApiCall)`; ShimShimma persists and returns a resumable MCP ticket, then replays the shim with the submitted completion.",
    "",
    "## Input & Output Contract",
    '- **Inputs:** `run(input, ctx)` always receives `{ "task": "<task_name>", "params": { ... } }`. In Python, read arguments from `input_data.get("params", {})` (not `input_data["inputs"]`).',
    "- **Text / JSON / SVG / HTML outputs:** return `inline_value` (a UTF-8 string or JSON-serializable object/array).",
    "- **Binary outputs** (PNG, GIF, WAV, MP3, MP4, PDF, MIDI, STL, GLB, etc.): return `data_base64` with a raw base64 ASCII string and omit `inline_value`.",
    "",
    "```python",
    "{",
    '    "name": "preview.png",',
    '    "mime_type": "image/png",',
    '    "data_base64": base64.b64encode(raw_bytes).decode("ascii"),',
    "}",
    "```",
    "",
    "For compatibility, the server also decodes `content_base64`, `base64`, `inline_value` with `encoding: \"base64\"`, and anchored `data:<mime>;base64,...` URIs.",
    "",
    "## Structured Logging (`ctx.logger`)",
    "Always instrument `ready(ctx)` and `run(input, ctx)` with multi-level structured logging.",
    "Logs are saved in the run log (up to 100 entries) and forwarded to CloudWatch Logs as JSON (filtered by `LOG_LEVEL`, default `info`).",
    "- `ctx.logger.trace(msg, fields)` — ultra-verbose step/loop tracing (`LOG_LEVEL=trace`).",
    "- `ctx.logger.debug(msg, fields)` — diagnostic shapes, counts, and intermediate steps (`LOG_LEVEL=debug`).",
    "- `ctx.logger.info(msg, fields)` — lifecycle milestones, upstream status, `duration_ms`.",
    "- `ctx.logger.warn(msg, fields)` — recoverable issues, validation warnings, retries/fallbacks.",
    "- `ctx.logger.error(msg, fields)` — failures with safe error messages (never raw secrets).",
    "- Backward compatible: `ctx.log(...)` maps to `info`, and `console.{trace,debug,log,info,warn,error}` are captured too.",
    "",
    "Example:",
    "```js",
    'ctx?.logger?.debug?.("Calling upstream API", { task: input.task, host: "api.example.com" });',
    'ctx?.logger?.info?.("Completed task", { task: input.task, duration_ms });',
    'ctx?.logger?.warn?.("Using fallback value", { field: "format" });',
    'ctx?.logger?.error?.("Upstream failed", { status: resp.status });',
    "```",
    "",
    "CloudWatch Logs Insights tip:",
    "```sql",
    "fields @timestamp, level, event, shim, task, duration_ms, message",
    '| filter component = "shim.sandbox"',
    "| sort @timestamp desc",
    "| limit 50",
    "```",
    "",
    "Security: Never log API keys, OAuth tokens, passwords, or raw secret values (the sandbox also scrubs literal secret strings automatically).",
    "",
    "## Workflow",
    "1. Export any shim from the Shims view as a `.zip` file.",
    "2. Edit `shim.json` and the `.mjs` entrypoint locally in your editor.",
    "3. Upload the updated `.zip` file back into ShimShimma.",
  ].join("\n");
}

export function buildClonedShimDraft(args: {
  sourceManifest: Record<string, unknown>;
  sourceEntrypoint?: string | null;
  sourceCode?: string | null;
  newName: string;
  newVersion?: string;
  description?: string;
}): {
  manifest: Record<string, unknown>;
  entrypoint: string;
  sourceCode: string;
} {
  const manifestCopy: Record<string, unknown> = JSON.parse(
    JSON.stringify(args.sourceManifest ?? {}),
  ) as Record<string, unknown>;
  const safeName = args.newName.trim();
  const safeVersion = args.newVersion?.trim() || "1.0.0";
  manifestCopy.schema_version =
    typeof manifestCopy.schema_version === "string" ? manifestCopy.schema_version : "2.0";
  manifestCopy.name = safeName;
  manifestCopy.version = safeVersion;
  if (args.description !== undefined && args.description.trim()) {
    manifestCopy.description = args.description.trim();
  }
  const sourceRuntime = typeof manifestCopy.runtime === "string" ? manifestCopy.runtime : "amplify_js";
  const hasCode = typeof args.sourceCode === "string" && args.sourceCode.trim().length > 0;
  const fallbackBlueprint = SHIM_STARTER_BLUEPRINTS[0]!;
  const entrypoint =
    args.sourceEntrypoint && isValidEntrypointFilename(args.sourceEntrypoint)
      ? args.sourceEntrypoint.trim()
      : "index.mjs";

  if (!hasCode && sourceRuntime === "amplify_js") {
    return {
      manifest: manifestCopy,
      entrypoint,
      sourceCode: fallbackBlueprint.sourceCode,
    };
  }

  return {
    manifest: manifestCopy,
    entrypoint,
    sourceCode: args.sourceCode ?? fallbackBlueprint.sourceCode,
  };
}
