// Conversational artifact-first JS shim template:
//   Input -> Process -> Crisp Reply + Primary Artifact
// Structured logging via ctx.logger.{trace,debug,info,warn,error}(msg, fields).
// Security: NEVER log raw secrets, API keys, tokens, cookies, or credentials.

export async function ready(ctx) {
  ctx?.logger?.debug?.("Starting readiness check", {
    shim: ctx?.shim_version_id ?? "example-mjs-shim",
  });
  ctx?.logger?.info?.("Readiness check passed", { runtime: "node:vm" });
  return {
    ready: true,
    summary: "example-mjs-shim ready inside Amplify sandbox",
    checks: [
      { name: "runtime", ok: true, detail: "node:vm sandbox, artifact-first conversational template" },
    ],
  };
}

export async function run(input, ctx) {
  const startedAt = Date.now();
  const task = String(input?.task ?? "respond");
  const text = String(input?.params?.text ?? input?.params?.prompt ?? "").trim();

  ctx?.logger?.debug?.("Received conversational input", {
    task,
    char_count: text.length,
  });

  if (!text) {
    ctx?.logger?.warn?.("Missing required text input", { task });
    return { status: "failed", summary: "Missing required 'text' input.", outputs: [] };
  }

  try {
    const words = text.split(/\s+/).filter(Boolean);
    const upper = text.toUpperCase();


    const reply = `Processed ${words.length} word(s) (${text.length} chars).`;

    const markdownArtifact = [
      "# Processed Response",
      "",
      `> ${reply}`,
      "",
      "## Input",
      text,
      "",
      "## Normalized Output",
      "```text",
      upper,
      "```",
      "",
    ].join("\n");

    const duration_ms = Math.max(0, Date.now() - startedAt);
    ctx?.logger?.info?.("Conversational artifact generated", {
      task,
      word_count: words.length,
      duration_ms,
    });

    return {
      status: "succeeded",
      summary: reply,
      outputs: [
        {
          name: "response.md",
          mime_type: "text/markdown",
          inline_value: markdownArtifact,
        },
        {
          name: "result.json",
          mime_type: "application/json",
          inline_value: {
            reply,
            upper,
            word_count: words.length,
            char_count: text.length,
          },
        },
      ],
      metrics: { word_count: words.length, char_count: text.length, duration_ms },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx?.logger?.error?.("Task failed", { task, error: message });
    return {
      status: "failed",
      summary: `Task error: ${message}`,
      outputs: [],
    };
  }
}
