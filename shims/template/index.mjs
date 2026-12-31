// Structured multi-level logging is built into `ctx.logger` (forwarded to both
// run logs and CloudWatch Logs, filtered by LOG_LEVEL):
//   ctx.logger.trace(msg, fields) — ultra-verbose loop/step traces
//   ctx.logger.debug(msg, fields) — diagnostics (sanitized input shapes, timings)
//   ctx.logger.info(msg, fields)  — key lifecycle milestones & completion stats
//   ctx.logger.warn(msg, fields)  — recoverable issues, fallbacks, missing optional fields
//   ctx.logger.error(msg, fields) — failed calls or invalid inputs
// Security: NEVER log raw secrets, API keys, tokens, cookies, or credentials.

export async function ready(ctx) {
  ctx?.logger?.debug?.("Starting first-run readiness check", {
    shim: ctx?.shim_version_id ?? "example-mjs-shim",
  });
  ctx?.logger?.info?.("Readiness check passed", { runtime: "node:vm" });
  return {
    ready: true,
    summary: "example-mjs-shim ready inside Amplify sandbox",
    checks: [
      { name: "runtime", ok: true, detail: "node:vm sandbox, no external dependencies" },
    ],
  };
}

export async function run(input, ctx) {
  const startedAt = Date.now();
  const task = String(input?.task ?? "echo");
  const text = String(input?.params?.text ?? "").trim();

  ctx?.logger?.debug?.("Received task input", {
    task,
    char_count: text.length,
  });

  if (!text) {
    ctx?.logger?.warn?.("Missing required text parameter", { task });
    return { status: "failed", summary: "Missing required 'text' parameter", outputs: [] };
  }

  try {
    const upper = text.toUpperCase();
    const duration_ms = Math.max(0, Date.now() - startedAt);
    ctx?.logger?.info?.("Echo task succeeded", {
      task,
      char_count: text.length,
      duration_ms,
    });
    return {
      status: "succeeded",
      summary: `Echoed ${text.length} char(s)`,
      outputs: [
        {
          name: "result.json",
          mime_type: "application/json",
          inline_value: { upper, length: text.length },
        },
      ],
      metrics: { length: text.length, duration_ms },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx?.logger?.error?.("Echo task failed", { task, error: message });
    return {
      status: "failed",
      summary: `Echo task error: ${message}`,
      outputs: [],
    };
  }
}
