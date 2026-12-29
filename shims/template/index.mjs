export async function ready(ctx) {
  ctx?.log?.("Running first-run readiness check");
  return {
    ready: true,
    summary: "example-mjs-shim ready inside Amplify sandbox",
    checks: [
      { name: "runtime", ok: true, detail: "node:vm sandbox, no external dependencies" },
    ],
  };
}

export async function run(input, ctx) {
  const text = String(input?.params?.text ?? "").trim();
  ctx?.log?.(`echo task received ${text.length} char(s)`);
  if (!text) {
    return { status: "failed", summary: "Missing required 'text' parameter", outputs: [] };
  }
  return {
    status: "succeeded",
    summary: `Echoed ${text.length} char(s)`,
    outputs: [
      {
        name: "result.json",
        mime_type: "application/json",
        inline_value: { upper: text.toUpperCase(), length: text.length },
      },
    ],
    metrics: { length: text.length },
  };
}
