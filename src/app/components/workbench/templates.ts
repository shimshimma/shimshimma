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

export const NEW_SHIM_CODE_TEMPLATE = `export async function ready(ctx) {
  return {
    ready: true,
    summary: "hello-mjs ready in Amplify sandbox",
    checks: [{ name: "runtime", ok: true, detail: "no secrets or network required" }],
  };
}

export async function run(input, ctx) {
  const text = String(input?.params?.text ?? "").trim();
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
