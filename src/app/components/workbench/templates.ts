export const NEW_SHIM_MANIFEST_TEMPLATE = JSON.stringify(
  {
    schema_version: "2.0",
    name: "hello-mjs",
    version: "1.0.0",
    runtime: "amplify_js",
    ai_policy: "none",
    cost_class: "free",
    approval_rule: "auto",
    description: "Transforms text inside Amplify's sandboxed JS runtime.",
    readiness: {
      strategy: "js_ready_hook",
      notes: "Runs ready(ctx) before first publish and before first execution.",
    },
    network: [],
    secrets: [],
    tasks: [
      {
        name: "transform",
        description: "Uppercases and trims input text.",
        when_to_use: "Use as a starter smoke test for dynamic amplify_js shims.",
        example_inputs: [{ name: "text", mode: "inline", value: "hello" }],
        input_schema: {
          type: "object",
          properties: { text: { type: "string", description: "Text to transform." } },
          required: ["text"],
        },
        output_schema: { type: "object" },
      },
    ],
  },
  null,
  2,
);

export const NEW_SHIM_CODE_TEMPLATE = `// Use ctx.logger.{trace,debug,info,warn,error}(msg, fields) for structured run + CloudWatch logs.
// Never log raw secrets, API keys, or tokens.
export async function ready(ctx) {
  ctx?.logger?.debug?.("Running hello-mjs ready hook");
  ctx?.logger?.info?.("hello-mjs ready in Amplify sandbox");
  return {
    ready: true,
    summary: "hello-mjs ready in Amplify sandbox",
    checks: [{ name: "runtime", ok: true, detail: "no secrets or network required" }],
  };
}

export async function run(input, ctx) {
  const startedAt = Date.now();
  const task = String(input?.task ?? "transform");
  const text = String(input?.params?.text ?? "").trim();

  ctx?.logger?.debug?.("Received transform input", { task, char_count: text.length });
  if (!text) {
    ctx?.logger?.warn?.("Missing text parameter", { task });
    return { status: "failed", summary: "Missing required 'text' parameter.", outputs: [] };
  }

  try {
    const duration_ms = Math.max(0, Date.now() - startedAt);
    ctx?.logger?.info?.("Transform succeeded", { task, char_count: text.length, duration_ms });
    return {
      status: "succeeded",
      summary: \`Transformed \${text.length} char(s)\`,
      outputs: [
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
`;

export const DEFAULT_PLAYWRIGHT_SCRIPT = `// Available: page, params, log, sleep
await page.goto("https://example.com", { waitUntil: "domcontentloaded" });
log("Loaded:", await page.title());
await sleep(800);
await page.locator("a").first().click();
await sleep(1200);
log("Navigated to:", page.url());
`;

export const NEW_PYTHON_SHIM_MANIFEST_TEMPLATE = JSON.stringify(
  {
    schema_version: "2.0",
    name: "hello-python",
    version: "1.0.0",
    runtime: "python_venv",
    ai_policy: "none",
    cost_class: "free",
    approval_rule: "auto",
    description: "Runs Python 3 code inside an isolated, cached virtualenv with optional PyPI packages.",
    readiness: {
      strategy: "python_ready_hook",
      notes: "Runs ready(ctx) inside an isolated uv / python3 -m venv environment.",
    },
    packages: [],
    network: [],
    secrets: [],
    tasks: [
      {
        name: "analyze",
        ai_modes: ["api", "custom_ai"],
        description: "Analyzes input text and returns structured JSON statistics.",
        when_to_use: "Use as a starter template for Python virtualenv shims.",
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
  null,
  2,
);

export const NEW_PYTHON_SHIM_CODE_TEMPLATE = `# Runs inside an isolated virtualenv (uv or python3 -m venv).
# OpenAI-compatible SDKs automatically inherit OPENAI_BASE_URL for Shim IoC routing.
import platform

def ready(ctx):
    ctx["logger"].info("hello-python ready", {"python": platform.python_version()})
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
                "name": "result.json",
                "mime_type": "application/json",
                "inline_value": {"upper": text.upper(), "word_count": len(words), "char_count": len(text)},
            }
        ],
    }
`;
