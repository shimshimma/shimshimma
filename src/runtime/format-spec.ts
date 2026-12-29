// lib/shim-format-spec.ts
// Authoritative v2.0 shim format helpers, starter blueprints, and entrypoint validation
// shared by the Remote MCP authoring tools and ZIP import/export.

export const ENTRYPOINT_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(?:mjs|js)$/;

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
    sourceCode: `export async function ready(ctx) {
  return {
    ready: true,
    summary: "hello-mjs ready in sandbox",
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
    exports: ["ready(ctx)", "run(input, ctx)"],
  },
  runtimes: ["amplify_js", "aws_bridge", "client_shim"] as const,
  ai_policies: ["none", "hosted_api", "local_model"] as const,
  cost_classes: ["free", "low", "medium", "high"] as const,
  approval_rules: ["auto", "operator_required"] as const,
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
    "",
    "## Exported Entrypoint Functions",
    "- `export async function ready(ctx)` — returns `{ ready, summary, checks }`.",
    "- `export async function run(input, ctx)` — receives `{ task, params }` and returns `{ status, summary, outputs }`.",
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
