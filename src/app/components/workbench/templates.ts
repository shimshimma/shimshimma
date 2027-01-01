export const NEW_SHIM_MANIFEST_TEMPLATE = JSON.stringify(
  {
    schema_version: "2.0",
    name: "hello-mjs",
    version: "1.0.0",
    runtime: "amplify_js",
    ai_policy: "none",
    cost_class: "free",
    approval_rule: "auto",
    description: "Conversational artifact-first JS shim: takes input, processes it, and returns a reply plus Markdown artifact.",
    readiness: {
      strategy: "js_ready_hook",
      notes: "Runs ready(ctx) before first publish and before first execution.",
    },
    network: [],
    secrets: [],
    tasks: [
      {
        name: "respond",
        description: "Processes conversational input and responds with a primary Markdown artifact and structured JSON.",
        when_to_use: "Use as a starter template for conversational artifact-first amplify_js shims.",
        example_inputs: [{ name: "text", mode: "inline", value: "hello" }],
        input_schema: {
          type: "object",
          properties: { text: { type: "string", description: "Conversational input text to process." } },
          required: ["text"],
        },
        output_schema: { type: "object" },
      },
    ],
  },
  null,
  2,
);

export const NEW_SHIM_CODE_TEMPLATE = `// Conversational artifact-first JS shim: Input -> Process -> Crisp Reply + Primary Artifact
// Use ctx.logger.{trace,debug,info,warn,error}(msg, fields) for structured run + CloudWatch logs.
// Never log raw secrets, API keys, or tokens.
export async function ready(ctx) {
  ctx?.logger?.info?.("hello-mjs ready in Amplify sandbox");
  return {
    ready: true,
    summary: "hello-mjs ready in Amplify sandbox",
    checks: [{ name: "runtime", ok: true, detail: "artifact-first conversational template" }],
  };
}

export async function run(input, ctx) {
  const startedAt = Date.now();
  const task = String(input?.task ?? "respond");
  const text = String(input?.params?.text ?? input?.params?.prompt ?? "").trim();

  if (!text) {
    ctx?.logger?.warn?.("Missing text parameter", { task });
    return { status: "failed", summary: "Missing required 'text' parameter.", outputs: [] };
  }

  const words = text.split(/\\s+/).filter(Boolean);
  const reply = \`Processed \${words.length} word(s) (\${text.length} chars).\`;
  const markdown = [
    "# Response",
    "",
    \`> \${reply}\`,
    "",
    "## Result",
    text.toUpperCase(),
    "",
  ].join("\\n");

  const duration_ms = Math.max(0, Date.now() - startedAt);
  ctx?.logger?.info?.("Respond succeeded", { task, word_count: words.length, duration_ms });
  return {
    status: "succeeded",
    summary: reply,
    outputs: [
      { name: "response.md", mime_type: "text/markdown", inline_value: markdown },
      {
        name: "result.json",
        mime_type: "application/json",
        inline_value: { reply, upper: text.toUpperCase(), word_count: words.length, length: text.length },
      },
    ],
    metrics: { word_count: words.length, length: text.length, duration_ms },
  };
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
    description: "Conversational artifact-first Python shim running in an isolated virtualenv.",
    readiness: {
      strategy: "python_ready_hook",
      notes: "Runs ready(ctx) inside an isolated uv / python3 -m venv environment.",
    },
    packages: [],
    network: [],
    secrets: [],
    tasks: [
      {
        name: "respond",
        ai_modes: ["api", "custom_ai"],
        description: "Processes conversational input in Python and returns a concise reply plus a Markdown artifact.",
        when_to_use: "Use as a starter template for conversational artifact-first python_venv shims.",
        example_inputs: [{ name: "text", mode: "inline", value: "hello python" }],
        input_schema: {
          type: "object",
          properties: { text: { type: "string", description: "Conversational input text to process." } },
          required: ["text"],
        },
        output_schema: { type: "object" },
      },
    ],
  },
  null,
  2,
);

export const NEW_PYTHON_SHIM_CODE_TEMPLATE = `# Conversational artifact-first Python shim: Input -> Process -> Crisp Reply + Primary Artifact
# Runs inside an isolated virtualenv (uv or python3 -m venv).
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
    text = str(params.get("text") or params.get("prompt") or "").strip()
    if not text:
        return {"status": "failed", "summary": "Missing required 'text' parameter.", "outputs": []}
    words = text.split()
    reply = f"Processed {len(words)} word(s) in Python {platform.python_version()}."
    markdown = f"# Python Response\\n\\n> {reply}\\n\\n## Result\\n{text.upper()}\\n"
    return {
        "status": "succeeded",
        "summary": reply,
        "outputs": [
            {"name": "response.md", "mime_type": "text/markdown", "inline_value": markdown},
            {
                "name": "result.json",
                "mime_type": "application/json",
                "inline_value": {"reply": reply, "upper": text.upper(), "word_count": len(words), "char_count": len(text)},
            },
        ],
    }
`;
