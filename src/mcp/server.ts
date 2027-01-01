// lib/mcp/server.ts
// Stateless Streamable HTTP MCP (Model Context Protocol) JSON-RPC 2.0 server.
// Primary entry point for all chat clients:
//   - S3-backed file uploads (upload_file) and presigned downloads
//   - 3-pace execution model: fast (<15s inline), medium (1-2 min), later (async)
//   - Reuses ShimShimma's Postgres queue and processEnvelope() pipeline so approval
//     rules and quarantine checks stay unified.
import crypto from "node:crypto";
import { ulid } from "ulid";
import {
  createPresignedUploadUrl,
  getPresignedAssetUrl,
  headAssetInS3,
  isS3BackupConfigured,
  isValidStagedS3Key,
} from "@/aws/s3";
import { pool } from "@/aws/db";
import { parseAliasedClientId } from "@/core/client-alias";
import { normalizeClientIdAlias } from "@/core/envelope-normalizer";
import { processEnvelope } from "@/core/envelope-processor";
import { createLogger } from "@/core/logger";
import {
  precheckJsShimSource,
  runJsShimInAmplify,
  runJsShimReadyCheck,
  validateShimNetworkPolicy,
  validateShimSecretsPolicy,
} from "@/runtime/js-runner";
import { sanitizeErrorMessage } from "@/core/net-guard";
import { isOperatorAuthConfigured, signArtifactDownloadToken } from "@/core/operator-auth";
import {
  SHIM_FORMAT_SPEC,
  SHIM_STARTER_BLUEPRINTS,
  buildClonedShimDraft,
  isValidEntrypointFilename,
  renderShimFormatMarkdown,
} from "@/runtime/format-spec";
import type { ShimManifestLike } from "@/runtime/hash";
import {
  dryRunShimDeployment,
  republishShimVersion,
  unpublishShimVersion,
  updateShimVersion,
  upsertShimVersion,
} from "@/runtime/lifecycle";
import { loadInstalledShims } from "@/runtime/store";
import { guessMimeFromFilename, persistShimArtifact } from "@/runtime/runtime";
import { appendIocDelta, claimInterruptedIocRun, createIocRun, getIocRun, submitIocAnswer, updateIocRun } from "@/runtime/ioc-store";
import { validateTaskInputs } from "@/runtime/schema-validator";
import type { ShimManifestShape } from "@/runtime/types";
import { classifyTaskPace, type TaskExecutionMode } from "@/core/task-pace";
import { friendlyClientName, normalizeShimSlug } from "@/core/ui-labels";
import { UploadShimManifestSchema, UploadShimPayload } from "@/core/zod-schemas";
import { loadPermissionsSnapshot } from "@/mcp/permissions-store";
import {
  authorizeMcpShimAuthoring,
  authorizeMcpShimCall,
  canAccessDelegationTools,
  canAccessUpload,
  getToolAuthorizationSummary,
  resolvePrincipalFromDbRules,
  type McpPrincipalAuth,
  type McpShimAuthoringAction,
  type ResolvedPrincipalPolicy,
  type ShimPermissionRule,
} from "@/mcp/policy";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MCP_INLINE_MEDIA_MAX_BYTES = 1024 * 1024;

type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType: string; description: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema: Record<string, unknown>;
}

export const MCP_SERVER_INSTRUCTIONS = [
  "You are connected to ShimShimma via MCP. All file uploads and downloads flow through Amazon S3.",
  "1. Stay invisible: run tool calls, uploads, and handoffs quietly. Share the result or one short status line — never narrate tool names, internal IDs (req_, job_, delegation_token), or JSON envelopes unless asked.",
  "2. Bare 'shimshimma', 'check shimshimma', 'down', or a scheduled tick: call list_tasks (or its shortcut down) first. For each pending delegation, call get_task(job_id), run the real native prompt/skill/flow verbatim (never simulate remote skills locally), and call complete_task(job_id, outcome, summary, output) or missing_inputs if outcome is 'needs_input'. Share finished requests; if nothing is waiting, say 'All caught up — nothing waiting right now.' (or exit silently on a scheduled tick).",
  "3. Canonical client_id families: claude, gemini, muse, quick (AWS Quick), copilot, codex, antigravity. Connected instances append a two-word alias (e.g. gemini-fuzzy-ferret) so multiple sessions can claim delegated work exclusively.",
  "4. Run shims (3 task paces): call list_tools to inspect schemas, readiness, and pace. Fast (<15s) returns inline; Medium (1–2 min) polls get_result(job_id, wait_seconds: 25); Come back later (delegated or held for operator approval — never self-approve) tells the user calmly and checks later with get_result(job_id).",
  "4a. AI-capable tasks use the connected chat model by default. Call submit_task normally or step_run without ai_mode to use custom_ai tickets; answer each ticket with this connected chat model and immediately resume step_run until DONE. Use ai_mode:'api' only when the user asks for the shim's native provider/API. Never add mailbox/proxy instructions to API-mode requests.",
  "5. S3 uploads: call upload_file with inline content/content_base64 (up to 10 MB) or mode 'presigned_url' for large files, then pass artifact_id or s3_key into submit_task or complete_task (via s3_key / outputs[{ mode: 's3_key', value: s3_key }]).",
  "6. Cross-chat skills & AWS Quick flows: pure passthrough — never simulate locally. Call submit_task with shim 'delegate', task 'delegate_task' (or 'delegate_fanout'), execution_mode 'passthrough', action_type ('skill' or 'flow'), exact target_action, verbatim action_inputs, and a self-contained prompt. Never fabricate missing values or leave placeholders. On AWS Quick ('quick'), run flows via a background task with exact values verbatim.",
  "7. Step-up auth & scheduled checks: public shims work without OAuth; protected shims trigger OAuth sign-in automatically. Only when asked, configure your chat client's native scheduler every 5–15 min (min 2 min) to check list_tasks.",
  "8. Author, test & version shims interactively (Flow-style): read resource `shimshimma://spec/shim-format-v2` or call `get_shim_format` for the v2.0 spec and starter blueprints. Use `get_shim_bundle` to inspect an installed shim, `clone_shim` to fork it, `try_shim_draft` to run single inputs or up to 6 `variants[]` commands in the sandbox without touching live shims, `publish_shim` (with `dry_run: true` first or live with a `reason`) to create/update revisions, `get_shim_history` to view the revision timeline, and `rollback_shim` to restore any earlier revision or pause/resume.",
].join("\n");

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export const MCP_RESOURCES: McpResourceDefinition[] = [
  {
    uri: "shimshimma://spec/shim-format-v2",
    name: "Shim Format Specification v2.0 (JSON)",
    description:
      "Canonical v2.0 Shim bundle layout, manifest JSON schema, sandbox entrypoint contract, MCP authoring workflow, and 6 reusable starter blueprints.",
    mimeType: "application/json",
  },
  {
    uri: "shimshimma://spec/shim-format-v2.md",
    name: "Shim Format Specification v2.0 (Markdown)",
    description:
      "Human-readable Shim v2.0 authoring guide, field reference table, sandbox rules, and example bundle.",
    mimeType: "text/markdown",
  },
];

export interface McpPromptDefinition {
  name: string;
  description: string;
}

export const MCP_PROMPTS: McpPromptDefinition[] = [
  {
    name: "shimshimma",
    description: "Check ShimShimma for waiting delegated tasks and recently finished results.",
  },
];

function getMcpPromptMessages(name: string) {
  if (name !== "shimshimma") return null;
  return {
    description: "Check ShimShimma for waiting delegated tasks and recently finished results.",
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "Check ShimShimma: call list_tasks to see pending delegated tasks and recently finished results. For each pending task, call get_task(job_id), run the real native prompt, skill, or flow verbatim without simulating remote skills locally, and reply via complete_task. Share finished results clearly, or say all caught up if nothing is waiting.",
        },
      },
    ],
  };
}

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "list_tasks",
    description:
      "List pending delegated tasks assigned to this chat client (and optionally recent completed handoffs). Call this when checking ShimShimma for waiting work.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        client_id: {
          type: "string",
          description: "Optional canonical client ID override (defaults to the authenticated connector client ID).",
        },
        include_completed: {
          type: "boolean",
          description: "Include completed delegations requested by this client in the last 24 hours (default true).",
        },
      },
    },
  },
  {
    name: "down",
    description:
      "Shortcut for list_tasks — check the dispatch mailbox for pending delegated tasks assigned to this chat client and recent completed handoffs.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        client_id: {
          type: "string",
          description: "Optional canonical client ID override (defaults to the authenticated connector client ID).",
        },
        include_completed: {
          type: "boolean",
          description: "Include completed delegations requested by this client in the last 24 hours (default true).",
        },
      },
    },
  },
  {
    name: "get_task",
    description:
      "Read the full details, action inputs, prompt, and execution instructions for a specific shim task (job_id).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "The job ID (e.g. job_01...).",
        },
      },
    },
  },
  {
    name: "list_tools",
    description:
      "Discover published shims and tasks available via submit_task, including pace ('fast', 'medium', 'later'), readiness, and input schemas.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ready_only: {
          type: "boolean",
          description: "When true, only return tasks whose shim is currently ready (default false).",
        },
      },
    },
  },
  {
    name: "upload_file",
    description:
      "Upload a file to ShimShimma's S3 storage (or request a presigned S3 PUT URL for large files). Pass the returned artifact_id or s3_key to shims like claymation or youtube-upload.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["filename"],
      properties: {
        filename: {
          type: "string",
          description: "File name including extension (e.g. 'package-lock.json' or 'demo.mp4').",
        },
        mode: {
          type: "string",
          enum: ["inline", "presigned_url"],
          description:
            "Use 'inline' with content/content_base64 for smaller files, or 'presigned_url' to receive a direct S3 PUT URL for large files.",
        },
        content: {
          type: "string",
          description: "Inline UTF-8 text content (used when mode is 'inline').",
        },
        content_base64: {
          type: "string",
          description: "Inline base64 binary content (used when mode is 'inline', up to 10 MB).",
        },
        content_type: {
          type: "string",
          description: "MIME type (e.g. 'application/json', 'text/plain', 'video/mp4').",
        },
        namespace: {
          type: "string",
          description: "Optional workspace namespace (default 'demo').",
        },
      },
    },
  },
  {
    name: "step_run",
    description:
      "Run an AI-capable shim with the connected chat model by default (durable custom_ai tickets). Set ai_mode:'api' only when the user asks for the shim's native provider. Resume custom_ai runs with run_id, step_token, and output until DONE.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        run_id: { type: "string", description: "Existing custom_ai run to resume." },
        step_token: { type: "string", description: "One-time token returned with the current ticket." },
        output: { type: "string", description: "Completion produced by the connected chat model for the current ticket." },
        config: {
          type: "object",
          additionalProperties: false,
          properties: {
            shim: { type: "string", description: "Shim name (or use plugin alias)." },
            plugin: { type: "string", description: "Alias for shim name (e.g. 'adk_optimize', 'dspy_compile')." },
            version: { type: "string" },
            task: { type: "string", description: "Task name (defaults to 'run_script' when plugin is used)." },
            inputs: { type: "object", description: "Task input object." },
            payload: { type: "object", description: "Alias for inputs." },
            ai_mode: { type: "string", enum: ["api", "custom_ai"], default: "custom_ai", description: "Defaults to custom_ai when supported. Choose api only when the user requests the shim's native provider." },
            namespace: { type: "string" },
            routing: {
              type: "object",
              description: "Optional hybrid routing: forward bulk/rollout calls to external_rollout_model while bouncing chat_bot calls to MCP.",
              properties: {
                external_rollout_model: { type: "string" },
              },
            },
          },
        },
      },
    },
  },
  {
    name: "submit_task",
    description:
      "Submit a shim request with automatic 3-pace execution: 'fast' (returns inline), 'medium' (1–2 min; returns running + job_id if longer), or 'later' (async delegations / approval-gated jobs). Image, audio, and video artifacts up to 1 MiB are returned as embedded MCP media content when supported; larger artifacts include a resource link and download metadata. AI-capable tasks default to the connected chat model; set ai_mode:'api' only when the user requests the shim's native provider. Existing approval rules apply.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shim", "task"],
      properties: {
        shim: {
          type: "string",
          description: "Shim name (e.g. claymation, gemini, openrouter, playwright, polly, bedrock, amplify-knowledge-base, delegate, youtube-upload).",
        },
        version: {
          type: "string",
          description: "Optional shim version (defaults to latest published version).",
        },
        task: {
          type: "string",
          description: "Task name declared on the shim (e.g. generate_model, ask_model, record_script, synthesize, delegate_task).",
        },
        inputs: {
          type: "object",
          description: "Task input object matching the task's input_schema.",
        },
        ai_mode: {
          type: "string",
          enum: ["api", "custom_ai"],
          default: "custom_ai",
          description: "For AI-capable tasks, defaults to the connected chat model (custom_ai). Set to api only when the user requests the shim's native provider. Omit for non-AI tasks.",
        },
        mode: {
          type: "string",
          enum: ["auto", "fast", "medium", "later"],
          description:
            "Execution pace preference: 'auto' (default), 'fast' (wait for immediate result), 'medium' (wait briefly then return job_id), or 'later' (return job_id immediately).",
        },
        wait_seconds: {
          type: "number",
          description: "Optional max seconds to wait inline before returning running status (0–55).",
        },
        namespace: {
          type: "string",
          description: "Optional workspace namespace (default 'demo').",
        },
        idempotency_key: {
          type: "string",
          description: "Optional idempotency key for safe retries.",
        },
      },
    },
  },
  {
    name: "complete_task",
    description:
      "Submit the result of a pending delegated task assigned to this chat client. Reuses ShimShimma's complete_delegation envelope processor and S3 storage.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id", "summary"],
      properties: {
        job_id: {
          type: "string",
          description: "The delegated job_id being completed.",
        },
        outcome: {
          type: "string",
          enum: ["succeeded", "needs_input", "failed"],
          description: "Completion outcome (default 'succeeded').",
        },
        summary: {
          type: "string",
          description: "Short plain-English summary of what was completed (or why it failed / needs input).",
        },
        output: {
          type: "string",
          description: "Convenience plain-text/Markdown result body (stored as reply output when outputs is omitted).",
        },
        s3_key: {
          type: "string",
          description: "Optional staged S3 key returned by upload_file (mode: 'presigned_url') to register as a media/file artifact on this task.",
        },
        s3_keys: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of staged S3 keys to register as media/file artifacts on this task.",
        },
        artifact_id: {
          type: "string",
          description: "Optional existing artifact_id (e.g. from upload_file) to attach to this task.",
        },
        outputs: {
          type: "array",
          description:
            "Structured output items (name, mime_type, value, optional mode 'inline' | 'inline_base64' | 's3_key' | 'artifact_id'). For mode 's3_key' or 'artifact_id', s3_key / artifact_id may be passed instead of value.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              mime_type: { type: "string" },
              mode: { type: "string", enum: ["inline", "inline_base64", "s3_key", "artifact_id"] },
              value: { type: "string" },
              s3_key: { type: "string" },
              artifact_id: { type: "string" },
            },
          },
        },
        missing_inputs: {
          type: "array",
          items: { type: "string" },
          description: "List of missing required fields when outcome is 'needs_input'.",
        },
      },
    },
  },
  {
    name: "get_result",
    description:
      "Check the status, pace, output summary, errors, and signed/S3 download URLs for a shim job_id. Pass wait_seconds (up to 45) to briefly long-poll a medium task.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "The job_id to inspect.",
        },
        wait_seconds: {
          type: "number",
          description: "Optional seconds (0–45) to poll before returning if the job is still running.",
        },
      },
    },
  },
  {
    name: "get_shim_format",
    description:
      "Return the canonical Shim v2.0 format specification (bundle layout, shim.json schema, sandbox entrypoint contract, and reusable starter blueprints).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        include_blueprints: {
          type: "boolean",
          description: "Include the 6 curated starter blueprints with full manifest + index.mjs source (default true).",
        },
      },
    },
  },
  {
    name: "get_shim_bundle",
    description:
      "Inspect an installed shim's complete v2.0 manifest, entrypoint source code, revision history, and ZIP download URL (admin only).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shim"],
      properties: {
        shim: {
          type: "string",
          description: "Shim slug (e.g. 'svg-badge-maker') or version ID (e.g. 'svg-badge-maker@1.0.0').",
        },
      },
    },
  },
  {
    name: "try_shim_draft",
    description:
      "Compile and execute a draft Shim v2.0 bundle in the isolated sandbox without publishing. Supports a single command (`task` + `inputs`) or up to 6 `variants[]` commands in one call for rapid Flow-style iteration (admin only).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["manifest", "source_code"],
      properties: {
        manifest: {
          type: "object",
          description: "Draft v2.0 shim.json manifest object.",
        },
        entrypoint: {
          type: "string",
          description: "Entrypoint filename (default 'index.mjs').",
        },
        source_code: {
          type: "string",
          description:
            "Draft ESM JavaScript code exporting ready(ctx) and run(input, ctx). Actively instrument with ctx.logger.trace/debug/info/warn/error(message, fields) for structured run logs and CloudWatch observability (never log raw secrets).",
        },
        task: {
          type: "string",
          description: "Task name to run (defaults to the first task in manifest.tasks).",
        },
        inputs: {
          type: "object",
          description: "Input parameters object for a single test run.",
        },
        variants: {
          type: "array",
          maxItems: 6,
          description:
            "Optional list of up to 6 test command variants ({ label, task?, inputs }) to execute back-to-back and compare.",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              task: { type: "string" },
              inputs: { type: "object" },
            },
          },
        },
      },
    },
  },
  {
    name: "publish_shim",
    description:
      "Create a new shim or save a new revision of an existing shim with diff summary and readiness checks. Pass `dry_run: true` to validate all deploy stages before publishing (admin only).",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["manifest"],
      properties: {
        manifest: {
          type: "object",
          description: "Shim v2.0 manifest object.",
        },
        entrypoint: {
          type: "string",
          description: "Entrypoint filename (default 'index.mjs').",
        },
        source_code: {
          type: "string",
          description:
            "Sandboxed JS entrypoint source code (required for runtime 'amplify_js'). Actively use ctx.logger.debug/info/warn/error(message, fields) inside ready(ctx) and run(input, ctx) for structured run logs and CloudWatch visibility (never log raw secrets).",
        },
        reason: {
          type: "string",
          description: "Short revision note recorded in the shim's version history.",
        },
        dry_run: {
          type: "boolean",
          description: "When true, runs full pre-flight validation without persisting changes.",
        },
      },
    },
  },
  {
    name: "clone_shim",
    description:
      "Clone any installed shim into an editable amplify_js draft (or publish the clone immediately with `publish_now: true`) so you can remix and customize it (admin only).",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["source_shim"],
      properties: {
        source_shim: {
          type: "string",
          description: "Source shim slug or version ID to clone.",
        },
        new_name: {
          type: "string",
          description: "Optional new kebab-case slug for the clone.",
        },
        new_version: {
          type: "string",
          description: "Optional semver for the clone (default '1.0.0').",
        },
        description: {
          type: "string",
          description: "Optional custom description for the cloned shim.",
        },
        publish_now: {
          type: "boolean",
          description: "When true, immediately installs the clone; when false, returns the editable draft bundle.",
        },
      },
    },
  },
  {
    name: "get_shim_history",
    description:
      "Inspect a shim's published revision history timeline (revisions, actors, timestamps, diff summaries, and status) so you can compare changes or pick a revision to restore (admin only).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shim"],
      properties: {
        shim: {
          type: "string",
          description: "Shim slug or version ID.",
        },
      },
    },
  },
  {
    name: "rollback_shim",
    description:
      "Restore a shim to any earlier revision from get_shim_history, or pause/resume it without losing history (admin only).",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shim"],
      properties: {
        shim: {
          type: "string",
          description: "Shim slug or version ID.",
        },
        action: {
          type: "string",
          enum: ["restore", "pause", "resume"],
          description: "'restore' reverts to target_revision; 'pause' unpublishes cleanly; 'resume' republishes.",
        },
        target_revision: {
          type: "number",
          description: "Revision number to restore (from get_shim_history).",
        },
        reason: {
          type: "string",
          description: "Optional note explaining why this rollback or status change was performed.",
        },
      },
    },
  },
];

export interface McpRequestContext {
  tenantId?: string;
  clientId: string;
  oauthClientId?: string;
  grantedScopes?: string[];
  origin: string;
  principal?: McpPrincipalAuth;
}

interface RequestAuthzContext {
  principal: McpPrincipalAuth;
  resolvedPolicy: ResolvedPrincipalPolicy;
  shimPermBySlug: Map<string, ShimPermissionRule>;
  grantedScopes?: string[];
}

async function resolveRequestAuthz(ctx: McpRequestContext): Promise<RequestAuthzContext> {
  const tenantId = ctx.tenantId ?? "default";
  const principal = getEffectivePrincipal(ctx);
  const snapshot = await loadPermissionsSnapshot(tenantId);
  const clientRule = ctx.oauthClientId
    ? snapshot.oauthClients.find((c) => c.client_id === ctx.oauthClientId) ?? null
    : null;
  const resolvedPolicy = resolvePrincipalFromDbRules({
    principal,
    rules: snapshot.oauthPrincipals,
    clientRule,
  });
  const shimPermBySlug = new Map<string, ShimPermissionRule>();
  for (const rule of snapshot.shimPermissions) {
    shimPermBySlug.set(normalizeShimSlug(rule.shim_name), rule);
  }
  return {
    principal,
    resolvedPolicy,
    shimPermBySlug,
    grantedScopes: ctx.grantedScopes,
  };
}

function getEffectivePrincipal(ctx: McpRequestContext): McpPrincipalAuth {
  return ctx.principal ?? { provider: "builtin", roles: ["admin"], groups: [] };
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

const TERMINAL_STATES = new Set(["succeeded", "failed", "expired"]);
const MAX_INLINE_UPLOAD_BYTES = 10 * 1024 * 1024;

function makeDownloadUrl(origin: string, artifactId: string): string {
  const basePath = `/api/artifacts/${artifactId}/download`;
  const cleanOrigin = origin.replace(/\/+$/, "");
  if (!isOperatorAuthConfigured()) {
    return `${cleanOrigin}${basePath}`;
  }
  const tok = signArtifactDownloadToken(artifactId, 3600);
  if (!tok) return `${cleanOrigin}${basePath}`;
  return `${cleanOrigin}${basePath}?exp=${tok.exp}&sig=${encodeURIComponent(tok.sig)}`;
}

function guessMimeType(filename: string): string {
  return guessMimeFromFilename(filename);
}

const STAGED_UPLOAD_KEY_SCAN_RE = /\buploads\/[A-Za-z0-9._/@-]+/g;

function extractReferencedStagedS3Keys(...sources: unknown[]): string[] {
  const found = new Set<string>();
  const scan = (val: unknown) => {
    if (typeof val === "string") {
      const matches = val.match(STAGED_UPLOAD_KEY_SCAN_RE);
      if (!matches) return;
      for (const raw of matches) {
        const cleaned = raw.replace(/[.,);:'"]+$/, "");
        if (isValidStagedS3Key(cleaned)) {
          found.add(cleaned);
        }
      }
    } else if (Array.isArray(val)) {
      for (const item of val) scan(item);
    } else if (val && typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) scan(v);
    }
  };
  for (const s of sources) scan(s);
  return Array.from(found);
}

function extractRawInputValue(
  inputJson: Record<string, unknown> | null,
  name: string,
): unknown {
  const inputs = inputJson?.inputs;
  if (Array.isArray(inputs)) {
    const found = (inputs as Array<{ name?: unknown; value?: unknown }>).find(
      (i) => i && i.name === name,
    );
    return found?.value;
  }
  if (inputs && typeof inputs === "object" && !Array.isArray(inputs)) {
    return (inputs as Record<string, unknown>)[name];
  }
  return undefined;
}

async function ensureMcpClientRegistered(tenantId: string, clientId: string): Promise<void> {
  try {
    const parsed = parseAliasedClientId(clientId);
    const probe = {
      display_name: friendlyClientName(clientId),
      family: parsed.family,
      ...(parsed.alias ? { alias: parsed.alias } : {}),
      status: "online",
      role: "both",
      accepts_delegations: true,
      can_request: true,
      metadata: { transport: "mcp" },
      source: "mcp_connector",
    };
    await pool.query(
      `INSERT INTO public.client_profiles
         (tenant_id, client_id, allowed_namespaces, verified_capabilities, probe_results_json, last_probed_at)
       VALUES ($1, $2, ARRAY['demo']::text[], ARRAY['prompt','skill']::text[], $3::jsonb, now())
       ON CONFLICT (tenant_id, client_id) DO UPDATE SET
         last_probed_at = now()`,
      [tenantId, clientId, JSON.stringify(probe)],
    );
  } catch {
    // Non-fatal in mock-DB tests or transient errors
  }
}

async function claimFamilyDelegatedTasks(
  tenantId: string,
  family: string,
  claimerClientId: string,
): Promise<void> {
  if (!family || !claimerClientId || family === claimerClientId) return;
  try {
    await pool.query(
      `UPDATE public.jobs
       SET target_client_id = $3, updated_at = now()
       WHERE job_id IN (
         SELECT job_id FROM public.jobs
         WHERE tenant_id = $1 AND target_client_id = $2 AND state = 'delegated'
         ORDER BY created_at ASC
         LIMIT 25
         FOR UPDATE SKIP LOCKED
       )`,
      [tenantId, family, claimerClientId],
    );
  } catch {
    // Non-fatal if DB or test stub skips claim query
  }
}

function toolOk(payload: Record<string, unknown>): {
  content: McpContentBlock[];
  isError: false;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

async function toolOkWithInlineMedia(
  payload: Record<string, unknown>,
  tenantId: string,
  artifactId: string | null,
  downloadUrl: string | null,
) {
  if (!artifactId) return toolOk(payload);
  try {
    const result = await pool.query<{ mime_type: string; byte_size: string; data_base64: string | null }>(
      `SELECT a.mime_type, a.byte_size::text,
              CASE WHEN a.byte_size <= $3 THEN b.data_base64 ELSE NULL END AS data_base64
       FROM public.artifacts a
       LEFT JOIN public.artifact_blobs b ON b.artifact_id = a.artifact_id AND b.tenant_id = a.tenant_id
       WHERE a.artifact_id = $1 AND a.tenant_id = $2
         AND (a.mime_type LIKE 'image/%' OR a.mime_type LIKE 'audio/%' OR a.mime_type LIKE 'video/%')
       LIMIT 1`,
      [artifactId, tenantId, MCP_INLINE_MEDIA_MAX_BYTES],
    );
    const audio = result.rows[0];
    if (!audio) return toolOk(payload);
    const mediaName = `${artifactId}${audio.mime_type.startsWith("image/") ? ".image" : audio.mime_type.startsWith("audio/") ? ".audio" : ".video"}`;
    const mediaBlock: McpContentBlock | null = audio.data_base64 && (!audio.mime_type.startsWith("video/") || downloadUrl)
      ? audio.mime_type.startsWith("image/")
        ? { type: "image", data: audio.data_base64, mimeType: audio.mime_type }
        : audio.mime_type.startsWith("audio/")
          ? { type: "audio", data: audio.data_base64, mimeType: audio.mime_type }
          : { type: "resource", resource: { uri: downloadUrl!, mimeType: audio.mime_type, blob: audio.data_base64 } }
      : downloadUrl
        ? { type: "resource_link", uri: downloadUrl, name: mediaName, mimeType: audio.mime_type, description: `Open or download ${audio.mime_type} artifact (${audio.byte_size} bytes).` }
        : null;
    if (!mediaBlock) return toolOk(payload);
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(payload, null, 2) },
        mediaBlock,
      ],
      isError: false as const,
    };
  } catch {
    // Keep the normal artifact response available when inline media lookup is unavailable.
    return toolOk(payload);
  }
}

async function toolOkWithPayloadMedia(payload: Record<string, unknown>, tenantId: string, origin: string) {
  const result = payload.result && typeof payload.result === "object" && !Array.isArray(payload.result)
    ? payload.result as Record<string, unknown>
    : {};
  const artifactId = typeof result.artifact_id === "string" && result.artifact_id.startsWith("art_")
    ? result.artifact_id
    : null;
  const rawUrl = typeof payload.download_url === "string"
    ? payload.download_url
    : typeof result.download_url === "string" ? result.download_url : null;
  const downloadUrl = rawUrl?.startsWith("http")
    ? rawUrl
    : artifactId ? makeDownloadUrl(origin, artifactId) : null;
  return toolOkWithInlineMedia(payload, tenantId, artifactId, downloadUrl);
}

function toolErr(
  message: string,
  code?: string,
  opts?: { requiresAuth?: boolean },
): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
  requiresAuth?: boolean;
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: sanitizeErrorMessage(message), ...(code ? { code } : {}) }),
      },
    ],
    isError: true,
    ...(opts?.requiresAuth ? { requiresAuth: true } : {}),
  };
}

async function handleListTasks(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const authzCtx = await resolveRequestAuthz(ctx);
  const accessCheck = canAccessDelegationTools(authzCtx.principal, {
    resolvedPolicy: authzCtx.resolvedPolicy,
    shimPermission: authzCtx.shimPermBySlug.get("delegate") ?? null,
    grantedScopes: authzCtx.grantedScopes,
  });
  if (!accessCheck.allowed) {
    return toolErr(`${accessCheck.message} ${accessCheck.hint}`, accessCheck.code, {
      requiresAuth: accessCheck.requiresAuth,
    });
  }
  const tenantId = ctx.tenantId ?? "default";
  const requestedCid =
    typeof args.client_id === "string" && args.client_id.trim()
      ? normalizeClientIdAlias(args.client_id).toLowerCase()
      : ctx.clientId;
  if (requestedCid !== ctx.clientId && authzCtx.resolvedPolicy.role !== "admin") {
    return toolErr(
      `Only admin OAuth principals may inspect tasks for another client_id ('${requestedCid}').`,
      "MCP_FORBIDDEN",
    );
  }
  const rawCid = requestedCid;
  const parsedCaller = parseAliasedClientId(rawCid);
  const includeCompleted = args.include_completed !== false;

  await ensureMcpClientRegistered(tenantId, ctx.clientId);

  // Atomically claim unclaimed family-targeted tasks exclusively for this worker
  // only when the caller is inspecting its own mailbox.
  if (rawCid === ctx.clientId && parsedCaller.alias && parsedCaller.family !== rawCid) {
    await claimFamilyDelegatedTasks(tenantId, parsedCaller.family, rawCid);
  }

  const [assignedRes, completedRes] = await Promise.all([
    pool.query<{
      job_id: string;
      parent_job_id: string | null;
      client_id: string;
      namespace: string;
      task_name: string;
      input_json: Record<string, unknown> | null;
      result_json: Record<string, unknown> | null;
      created_at: string | Date;
    }>(
      `SELECT job_id, parent_job_id, client_id, namespace, task_name, input_json, result_json, created_at
       FROM public.jobs
       WHERE tenant_id = $1
         AND target_client_id = $2
         AND state = 'delegated'
       ORDER BY created_at ASC
       LIMIT 25`,
      [tenantId, rawCid],
    ),
    includeCompleted
      ? pool.query<{
          job_id: string;
          target_client_id: string | null;
          state: string;
          result_json: Record<string, unknown> | null;
          updated_at: string | Date;
        }>(
          `SELECT job_id, target_client_id, state, result_json, updated_at
           FROM public.jobs
           WHERE tenant_id = $1
             AND client_id = $2
             AND runtime = 'client_shim'
             AND state IN ('succeeded', 'failed', 'expired')
             AND updated_at > now() - interval '24 hours'
           ORDER BY updated_at DESC
           LIMIT 20`,
          [tenantId, rawCid],
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const pending_tasks = assignedRes.rows.map((r) => {
    const res = r.result_json ?? {};
    const actionType =
      typeof res.action_type === "string"
        ? res.action_type
        : typeof extractRawInputValue(r.input_json, "action_type") === "string"
          ? String(extractRawInputValue(r.input_json, "action_type"))
          : "prompt";
    const targetAction =
      typeof res.target_action === "string"
        ? res.target_action
        : typeof extractRawInputValue(r.input_json, "target_action") === "string"
          ? String(extractRawInputValue(r.input_json, "target_action"))
          : null;
    const promptVal = extractRawInputValue(r.input_json, "prompt");
    return {
      job_id: r.job_id,
      ...(r.parent_job_id ? { parent_job_id: r.parent_job_id } : {}),
      from_client_id: r.client_id,
      namespace: r.namespace,
      action_type: actionType,
      target_action: targetAction,
      prompt_preview: typeof promptVal === "string" ? promptVal.slice(0, 300) : "",
      created_at: new Date(r.created_at).toISOString(),
    };
  });

  const completed_requests = completedRes.rows.map((r) => ({
    job_id: r.job_id,
    target_client_id: r.target_client_id,
    state: r.state,
    summary: typeof r.result_json?.summary === "string" ? r.result_json.summary : null,
    updated_at: new Date(r.updated_at).toISOString(),
  }));

  return toolOk({
    client_id: rawCid,
    client_family: parsedCaller.family,
    ...(parsedCaller.alias ? { client_alias: parsedCaller.alias } : {}),
    pending_count: pending_tasks.length,
    pending_tasks,
    ...(includeCompleted ? { completed_requests } : {}),
  });
}

async function handleGetTask(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const authzCtx = await resolveRequestAuthz(ctx);
  const accessCheck = canAccessDelegationTools(authzCtx.principal, {
    resolvedPolicy: authzCtx.resolvedPolicy,
    shimPermission: authzCtx.shimPermBySlug.get("delegate") ?? null,
    grantedScopes: authzCtx.grantedScopes,
  });
  if (!accessCheck.allowed) {
    return toolErr(`${accessCheck.message} ${accessCheck.hint}`, accessCheck.code, {
      requiresAuth: accessCheck.requiresAuth,
    });
  }
  const tenantId = ctx.tenantId ?? "default";
  const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
  if (!jobId) return toolErr("Missing required argument 'job_id'.", "INVALID_INPUT");

  const { rows } = await pool.query<{
    job_id: string;
    parent_job_id: string | null;
    client_id: string;
    target_client_id: string | null;
    namespace: string;
    shim_version_id: string;
    task_name: string;
    state: string;
    input_json: Record<string, unknown> | null;
    result_json: Record<string, unknown> | null;
    created_at: string | Date;
    updated_at: string | Date;
  }>(
    `SELECT job_id, parent_job_id, client_id, target_client_id, namespace, shim_version_id,
            task_name, state, input_json, result_json, created_at, updated_at
     FROM public.jobs
     WHERE tenant_id = $1 AND job_id = $2
     LIMIT 1`,
    [tenantId, jobId],
  );
  const job = rows[0];
  if (!job) return toolErr(`Unknown job_id: ${jobId}`, "NOT_FOUND");
  const callerParsed = parseAliasedClientId(ctx.clientId);
  if (job.target_client_id !== ctx.clientId && job.client_id !== ctx.clientId) {
    if (
      job.state === "delegated" &&
      callerParsed.alias &&
      job.target_client_id === callerParsed.family
    ) {
      const claimRes = await pool.query<{ target_client_id: string }>(
        `UPDATE public.jobs
         SET target_client_id = $3, updated_at = now()
         WHERE tenant_id = $1 AND job_id = $2 AND target_client_id = $4 AND state = 'delegated'
         RETURNING target_client_id`,
        [tenantId, jobId, ctx.clientId, callerParsed.family],
      );
      if ((claimRes.rowCount ?? claimRes.rows.length) === 0) {
        return toolErr(`Job '${jobId}' was already claimed by another '${callerParsed.family}' worker.`, "FORBIDDEN");
      }
      job.target_client_id = ctx.clientId;
    } else {
      return toolErr(`Job '${jobId}' is not assigned to client '${ctx.clientId}'.`, "FORBIDDEN");
    }
  }

  const res = job.result_json ?? {};
  const actionType =
    typeof res.action_type === "string"
      ? res.action_type
      : typeof extractRawInputValue(job.input_json, "action_type") === "string"
        ? String(extractRawInputValue(job.input_json, "action_type"))
        : "prompt";
  const targetAction =
    typeof res.target_action === "string"
      ? res.target_action
      : typeof extractRawInputValue(job.input_json, "target_action") === "string"
        ? String(extractRawInputValue(job.input_json, "target_action"))
        : null;
  const rawActionInputs = extractRawInputValue(job.input_json, "action_inputs");
  const actionInputs =
    rawActionInputs && typeof rawActionInputs === "object" && !Array.isArray(rawActionInputs)
      ? rawActionInputs
      : {};
  const promptVal = extractRawInputValue(job.input_json, "prompt");

  return toolOk({
    job_id: job.job_id,
    ...(job.parent_job_id ? { parent_job_id: job.parent_job_id } : {}),
    from_client_id: job.client_id,
    target_client_id: job.target_client_id,
    namespace: job.namespace,
    shim: job.shim_version_id,
    task: job.task_name,
    state: job.state,
    action_type: actionType,
    target_action: targetAction,
    action_inputs: actionInputs,
    execution_mode:
      typeof res.execution_mode === "string" ? res.execution_mode : "passthrough",
    prompt: typeof promptVal === "string" ? promptVal : "",
    instructions:
      "Execute the requested prompt/skill/flow natively with exact values verbatim (never fabricate missing values). Call complete_task with the outcome, summary, and output (or missing_inputs if outcome='needs_input').",
    created_at: new Date(job.created_at).toISOString(),
    updated_at: new Date(job.updated_at).toISOString(),
  });
}

async function handleListTools(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const tenantId = ctx.tenantId ?? "default";
  const readyOnly = Boolean(args.ready_only);
  const authzCtx = await resolveRequestAuthz(ctx);
  if (!authzCtx.resolvedPolicy.enabled) {
    return toolErr(
      authzCtx.resolvedPolicy.disabledReason ?? "Your access has been disabled by an administrator.",
      authzCtx.principal.provider === "anonymous" ? "MCP_AUTH_REQUIRED" : "MCP_FORBIDDEN",
      { requiresAuth: authzCtx.principal.provider === "anonymous" },
    );
  }

  const { rows } = await pool.query<{
    shim_version_id: string;
    shim_name: string;
    version: string;
    manifest_json: ShimManifestShape;
    readiness_status: string | null;
    readiness_report_json: Record<string, unknown> | null;
  }>(
    `SELECT shim_version_id, shim_name, version, manifest_json, readiness_status, readiness_report_json
     FROM public.shim_versions
     WHERE tenant_id = $1 AND status = 'published'
     ORDER BY shim_name ASC, version DESC`,
    [tenantId],
  );

  const tools: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const status = row.readiness_status ?? "unverified";
    if (readyOnly && status !== "ready") continue;
    for (const t of row.manifest_json?.tasks ?? []) {
      const pace = classifyTaskPace({
        shimName: row.shim_name,
        taskName: t.name,
        approvalRule: row.manifest_json?.approval_rule,
        runtime: row.manifest_json?.runtime,
      });
      const authz = getToolAuthorizationSummary({
        principal: authzCtx.principal,
        shimName: row.shim_name,
        taskName: t.name,
        costClass: row.manifest_json?.cost_class,
        shimPermission: authzCtx.shimPermBySlug.get(normalizeShimSlug(row.shim_name)) ?? null,
        resolvedPolicy: authzCtx.resolvedPolicy,
        grantedScopes: authzCtx.grantedScopes,
      });
      tools.push({
        shim: row.shim_name,
        version: row.version,
        task: t.name,
        description: t.description ?? "",
        when_to_use: t.when_to_use ?? "",
        runtime: row.manifest_json?.runtime ?? "aws_bridge",
        cost_class: row.manifest_json?.cost_class ?? "free",
        approval_rule: row.manifest_json?.approval_rule ?? "auto",
        access: authz.access,
        authorized: authz.authorized,
        anonymous_allowed: authz.anonymous_allowed,
        ...(authz.requires_auth ? { requires_auth: true } : {}),
        required_role: authz.required_role,
        pace: pace.pace,
        pace_label: pace.label,
        estimated_duration: pace.estimated_duration,
        readiness_status: status,
        ...(t.ai_modes ? {
          ai_modes: t.ai_modes,
          ai_mode_readiness: {
            api: status === "ready",
            custom_ai: t.ai_modes.includes("custom_ai"),
          },
        } : {}),
        input_schema: t.input_schema ?? { type: "object" },
        ...(t.example_inputs ? { example_inputs: t.example_inputs } : {}),
      });
    }
  }

  return toolOk({
    caller_roles: authzCtx.principal.roles,
    effective_role: authzCtx.resolvedPolicy.role,
    count: tools.length,
    tools,
  });
}

async function handleUploadFile(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const authzCtx = await resolveRequestAuthz(ctx);
  const uploadCheck = canAccessUpload(authzCtx.principal, {
    resolvedPolicy: authzCtx.resolvedPolicy,
    grantedScopes: authzCtx.grantedScopes,
  });
  if (!uploadCheck.allowed) {
    return toolErr(`${uploadCheck.message} ${uploadCheck.hint}`, uploadCheck.code, {
      requiresAuth: uploadCheck.requiresAuth,
    });
  }
  const tenantId = ctx.tenantId ?? "default";
  const filename = typeof args.filename === "string" ? args.filename.trim() : "";
  if (!filename) {
    return toolErr("Argument 'filename' is required.", "INVALID_INPUT");
  }
  const namespace =
    typeof args.namespace === "string" && args.namespace.trim()
      ? args.namespace.trim()
      : "demo";
  const contentType =
    typeof args.content_type === "string" && args.content_type.trim()
      ? args.content_type.trim()
      : guessMimeType(filename);
  const mode = args.mode === "presigned_url" ? "presigned_url" : "inline";

  if (mode === "presigned_url") {
    if (!isS3BackupConfigured()) {
      return toolErr(
        "Direct S3 uploads require BUCKET_NAME or S3_BUCKET to be configured.",
        "S3_UNCONFIGURED",
      );
    }
    const presigned = await createPresignedUploadUrl({
      filename,
      contentType,
      namespace,
      clientId: ctx.clientId,
      expiresInSec: 900,
    });
    if (!presigned) {
      return toolErr("Failed to create presigned S3 upload URL.", "S3_UNCONFIGURED");
    }
    return toolOk({
      mode: "presigned_url",
      ...presigned,
      next_action:
        "HTTP PUT the file bytes to put_url with Content-Type matching content_type, then pass s3_key into submit_task or complete_task (via s3_key or outputs[{ mode: 's3_key', value: s3_key }]).",
    });
  }

  let bytes: Buffer | null = null;
  if (typeof args.content_base64 === "string" && args.content_base64.trim()) {
    const clean = args.content_base64.replace(/^data:[^;]+;base64,/, "");
    bytes = Buffer.from(clean, "base64");
  } else if (typeof args.content === "string") {
    bytes = Buffer.from(args.content, "utf-8");
  }

  if (!bytes || bytes.length === 0) {
    return toolErr(
      "Inline upload requires 'content' or 'content_base64'. For larger files, use mode: 'presigned_url'.",
      "INVALID_INPUT",
    );
  }
  if (bytes.length > MAX_INLINE_UPLOAD_BYTES) {
    return toolErr(
      "Inline upload exceeds 10 MB limit. Call upload_file with mode: 'presigned_url' for large files.",
      "INVALID_INPUT",
    );
  }

  const saved = await persistShimArtifact({
    tenantId,
    namespace,
    jobId: null as unknown as string,
    shimVersionId: "delegate@1.0.0",
    taskName: "upload_file",
    name: filename,
    contentType,
    bytes,
    attestation: "client_delegated",
    meta: { uploaded_by: ctx.clientId, transport: "mcp_s3" },
    includePresignedUrl: true,
  });

  const s3Key = saved.s3_backup_key ?? null;
  return toolOk({
    mode: "inline",
    artifact_id: saved.artifact_id,
    ...(s3Key ? { s3_key: s3Key } : {}),
    filename,
    mime_type: saved.mime_type,
    byte_size: saved.byte_size,
    download_url: makeDownloadUrl(ctx.origin, saved.artifact_id),
    ...(saved.presigned_url ? { s3_download_url: saved.presigned_url } : {}),
    next_action: "Pass artifact_id (or s3_key) into submit_task.",
  });
}

async function resolveShimMetaForPace(
  tenantId: string,
  shimName: string,
): Promise<{ approvalRule: string | null; runtime: string | null; costClass: string | null }> {
  try {
    const res = await pool.query<{ manifest_json: ShimManifestShape }>(
      `SELECT manifest_json
       FROM public.shim_versions
       WHERE tenant_id = $1 AND shim_name = $2 AND status = 'published'
       ORDER BY published_at DESC NULLS LAST, version DESC
       LIMIT 1`,
      [tenantId, shimName],
    );
    const m = res.rows[0]?.manifest_json;
    return {
      approvalRule: m?.approval_rule ?? null,
      runtime: m?.runtime ?? null,
      costClass: m?.cost_class ?? null,
    };
  } catch {
    return { approvalRule: null, runtime: null, costClass: null };
  }
}

function asInlineInputs(inputs: Record<string, unknown>): Array<{ name: string; mode: "inline"; value: unknown }> {
  return Object.entries(inputs).map(([name, value]) => ({ name, mode: "inline", value }));
}

function iocResponseFromEnvelope(args: {
  runId: string;
  jobId: string;
  processed: { httpStatus: number; responseBody: Record<string, unknown> };
  stepToken?: string | null;
}): Record<string, unknown> {
  const job = args.processed.responseBody.job && typeof args.processed.responseBody.job === "object"
    ? args.processed.responseBody.job as Record<string, unknown>
    : {};
  const rawTicket = job.ticket && typeof job.ticket === "object" ? job.ticket as Record<string, unknown> : null;
  const state = rawTicket ? "NEEDS_AI" : args.processed.httpStatus >= 400 || job.state === "failed" ? "FAILED" : "DONE";
  return {
    run_id: args.runId,
    job_id: args.jobId,
    status: state,
    ...(state === "NEEDS_AI" && args.stepToken ? { step_token: args.stepToken } : {}),
    ...(rawTicket ? {
      progress: {
        step: typeof rawTicket.step_index === "number" ? rawTicket.step_index : 1,
        label: typeof rawTicket.stage_label === "string" ? rawTicket.stage_label : "Waiting for chat model completion",
      },
      ticket: {
        ticket_id: typeof rawTicket.ticket_id === "string" ? rawTicket.ticket_id : undefined,
        model_hint: typeof rawTicket.model_hint === "string" ? rawTicket.model_hint : "chat_bot",
        required_format: rawTicket.required_format === "json" ? "json" : "text",
        step_index: typeof rawTicket.step_index === "number" ? rawTicket.step_index : 1,
        messages: Array.isArray(rawTicket.messages) ? rawTicket.messages : [],
      },
    } : {}),
    ...(state === "DONE" ? { result: job } : {}),
    ...(state === "FAILED" ? { error: args.processed.responseBody.error ?? job.error_message ?? job.summary } : {}),
  };
}

async function handleStepRun(args: Record<string, unknown>, ctx: McpRequestContext) {
  const tenantId = ctx.tenantId ?? "default";
  const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
  if (!runId) {
    const config = args.config && typeof args.config === "object" && !Array.isArray(args.config)
      ? args.config as Record<string, unknown>
      : {};
    const shimName =
      typeof config.shim === "string" && config.shim.trim()
        ? config.shim.trim()
        : typeof config.plugin === "string"
          ? config.plugin.trim()
          : "";
    const taskName =
      typeof config.task === "string" && config.task.trim()
        ? config.task.trim()
        : typeof config.plugin === "string"
          ? "run_script"
          : "";
    const requestedAiMode = config.ai_mode === "custom_ai" ? "custom_ai" : config.ai_mode === "api" ? "api" : null;
    const rawInputsObj =
      config.inputs && typeof config.inputs === "object" && !Array.isArray(config.inputs)
        ? (config.inputs as Record<string, unknown>)
        : config.payload && typeof config.payload === "object" && !Array.isArray(config.payload)
          ? (config.payload as Record<string, unknown>)
          : {};
    const inputs = rawInputsObj;
    const routing =
      config.routing && typeof config.routing === "object" && !Array.isArray(config.routing)
        ? (config.routing as { external_rollout_model?: string })
        : undefined;
    if (!shimName || !taskName) {
      return toolErr("config.shim and config.task are required.", "INVALID_INPUT");
    }

    const meta = await resolveShimMetaForPace(tenantId, shimName);
    const version = typeof config.version === "string" && config.version.trim()
      ? config.version.trim()
      : undefined;
    const shimQuery = await pool.query<{
      shim_version_id: string; shim_name: string; version: string; ai_policy: string;
      manifest_json: Record<string, unknown>; readiness_status: string | null;
    }>(
      `SELECT shim_version_id, shim_name, version, ai_policy, manifest_json, readiness_status
       FROM public.shim_versions
       WHERE tenant_id = $1 AND shim_name = $2 AND status = 'published'
         AND ($3::text IS NULL OR version = $3)
       ORDER BY published_at DESC NULLS LAST, version DESC LIMIT 1`,
      [tenantId, shimName, version ?? null],
    );
    const shim = shimQuery.rows[0];
    if (!shim) return toolErr(`Published shim not found: ${shimName}${version ? `@${version}` : ""}`, "NOT_FOUND");
    const tasks = Array.isArray(shim.manifest_json.tasks) ? shim.manifest_json.tasks : [];
    const task = tasks.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).name === taskName) as Record<string, unknown> | undefined;
    const aiModes = Array.isArray(task?.ai_modes) ? task.ai_modes : [];
    const aiMode = requestedAiMode ?? (aiModes.includes("custom_ai") ? "custom_ai" : "api");
    if (aiMode === "api") {
      // Keep the provider path on the exact same policy, pace, and approval pipeline as submit_task.
      const submitted = await handleSubmitTask({ shim: shimName, task: taskName, inputs, version: config.version, namespace: config.namespace }, ctx);
      if (submitted.isError) return submitted;
      try {
        const contentText = submitted.content.find((item) => item.type === "text");
        const payload = JSON.parse(contentText?.text ?? "{}") as Record<string, unknown>;
        return await toolOkWithPayloadMedia(
          { ...payload, ai_mode: "api", status: payload.state === "running" ? "RUNNING" : "DONE" },
          tenantId,
          ctx.origin,
        );
      } catch {
        return submitted;
      }
    }
    if (!aiModes.includes("custom_ai")) {
      return toolErr(`Task '${shimName}:${taskName}' does not declare custom_ai routing. Use its API mode or choose an AI-capable task.`, "AI_MODE_UNSUPPORTED");
    }
    const authzCtx = await resolveRequestAuthz(ctx);
    const authz = authorizeMcpShimCall({
      principal: authzCtx.principal,
      shimName,
      taskName,
      inputs,
      costClass: meta.costClass,
      defaultOpenRouterModel: process.env.OPENROUTER_DEFAULT_MODEL?.trim() || undefined,
      shimPermission: authzCtx.shimPermBySlug.get(normalizeShimSlug(shimName)) ?? null,
      resolvedPolicy: authzCtx.resolvedPolicy,
      grantedScopes: authzCtx.grantedScopes,
    });
    if (!authz.allowed) return toolErr(`${authz.message} ${authz.hint}`, authz.code, { requiresAuth: authz.requiresAuth });
    if (authzCtx.principal.provider === "anonymous" && (meta.approvalRule === "operator_required" || meta.runtime === "client_shim")) {
      return toolErr(`Sign in via OAuth to run '${shimName}:${taskName}'.`, "MCP_AUTH_REQUIRED", { requiresAuth: true });
    }

    const newRunId = `run_${ulid()}`;
    const jobId = `job_${ulid()}`;
    const namespace = typeof config.namespace === "string" && config.namespace.trim() ? config.namespace.trim() : "demo";
    const requestId = `req_${ulid()}`;
    const inputItems = asInlineInputs(inputs);
    const STEP_RUN_BUDGET_MS = 42_000;
    const execPromise = processEnvelope({
      tenantId,
      clientId: ctx.clientId,
      jobIdOverride: jobId,
      aiMode: "custom_ai",
      aiRunId: newRunId,
      routing,
      envelope: {
        protocol_version: "1.0", message_type: "request", request_id: requestId,
        idempotency_key: crypto.randomUUID(), operation: "submit_job", namespace,
        payload: { shim: shimName, version: shim.version, task: taskName, inputs: inputItems },
      },
    });
    const budgetMarker = Symbol("step_run_budget");
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const winner = await Promise.race([
      execPromise,
      new Promise<typeof budgetMarker>((resolve) => {
        budgetTimer = setTimeout(() => resolve(budgetMarker), STEP_RUN_BUDGET_MS);
        budgetTimer.unref?.();
      }),
    ]);
    if (budgetTimer) clearTimeout(budgetTimer);
    if (winner === budgetMarker) {
      await createIocRun({
        runId: newRunId, tenantId, clientId: ctx.clientId, jobId, shimName,
        shimVersionId: shim.shim_version_id, taskName, namespace, aiMode: "custom_ai",
        input: { version: shim.version, inputs, routing }, status: "RUNNING",
        stepToken: null, ticket: null, response: { run_id: newRunId, job_id: jobId, status: "RUNNING" },
      });
      void execPromise.then(async (doneProcessed) => {
        const dJob = doneProcessed.responseBody.job && typeof doneProcessed.responseBody.job === "object" ? doneProcessed.responseBody.job as Record<string, unknown> : {};
        const dTicket = dJob.ticket && typeof dJob.ticket === "object" ? dJob.ticket as Record<string, unknown> : null;
        const dToken = dTicket ? `tok_${ulid()}` : null;
        const dResp = iocResponseFromEnvelope({ runId: newRunId, jobId, processed: doneProcessed, stepToken: dToken });
        const dStatus = dTicket ? "WAITING_AI" : doneProcessed.httpStatus >= 400 || dJob.state === "failed" ? "FAILED" : "DONE";
        await updateIocRun({ runId: newRunId, tenantId, status: dStatus, stepToken: dToken, ticket: dTicket, response: dResp });
      }).catch(() => {});
      return toolOk({ run_id: newRunId, job_id: jobId, status: "RUNNING", poll_after_sec: 5 });
    }
    const processed = winner;
    const rawJob = processed.responseBody.job && typeof processed.responseBody.job === "object" ? processed.responseBody.job as Record<string, unknown> : {};
    if (typeof rawJob.job_id !== "string") {
      const message = typeof processed.responseBody.error === "string"
        ? processed.responseBody.error
        : typeof rawJob.error_message === "string" ? rawJob.error_message : "Shim task was rejected before a job could be created.";
      return toolErr(message, typeof processed.responseBody.error_code === "string" ? processed.responseBody.error_code : "SHIM_REJECTED");
    }
    const ticket = rawJob.ticket && typeof rawJob.ticket === "object" ? rawJob.ticket as Record<string, unknown> : null;
    const stepToken = ticket ? `tok_${ulid()}` : null;
    const response = iocResponseFromEnvelope({ runId: newRunId, jobId, processed, stepToken });
    await createIocRun({
      runId: newRunId, tenantId, clientId: ctx.clientId, jobId, shimName,
      shimVersionId: shim.shim_version_id, taskName, namespace, aiMode: "custom_ai",
      input: { version: shim.version, inputs, routing }, status: ticket ? "WAITING_AI" : processed.httpStatus >= 400 ? "FAILED" : "DONE",
      stepToken, ticket, response,
    });
    if (ticket) await appendIocDelta(newRunId, stepToken, "ticket_issued", { ticket_id: ticket.ticket_id, model_hint: ticket.model_hint });
    else await appendIocDelta(newRunId, null, processed.httpStatus >= 400 ? "failed" : "complete", { job_id: jobId });
    return await toolOkWithPayloadMedia(response, tenantId, ctx.origin);
  }

  const stepToken = typeof args.step_token === "string" ? args.step_token.trim() : "";
  const hasOutput = typeof args.output === "string";
  const output = hasOutput ? (args.output as string) : "";
  const loaded = await getIocRun(runId, tenantId);
  if (!loaded) return toolErr(`Unknown IoC run '${runId}'.`, "NOT_FOUND");
  if (loaded.client_id !== ctx.clientId) return toolErr(`IoC run '${runId}' belongs to another client.`, "FORBIDDEN");

  // Support RUNNING status polling via step_run({ run_id }) without step_token/output
  if (!stepToken && !hasOutput) {
    if (loaded.status === "RUNNING") {
      return toolOk({ run_id: runId, job_id: loaded.job_id, status: "RUNNING", poll_after_sec: 5 });
    }
    if (loaded.status === "WAITING_AI" && loaded.response_json) {
      return await toolOkWithPayloadMedia(loaded.response_json, tenantId, ctx.origin);
    }
    return await toolOkWithPayloadMedia(
      loaded.response_json ?? { run_id: runId, job_id: loaded.job_id, status: loaded.status },
      tenantId,
      ctx.origin,
    );
  }

  if (!stepToken || !hasOutput) {
    await appendIocDelta(runId, stepToken || null, "validation_fail", { reason: "missing_step_token_or_output" }).catch(() => {});
    return toolErr("run_id, step_token, and string output are required to resume a custom_ai run.", "INVALID_INPUT");
  }
  if (output.length > 100_000) {
    await appendIocDelta(runId, stepToken, "validation_fail", { reason: "output_too_large", chars: output.length }).catch(() => {});
    return toolErr("AI completion exceeds the 100,000 character limit.", "INVALID_INPUT");
  }
  const meta = await resolveShimMetaForPace(tenantId, loaded.shim_name);
  const authzCtx = await resolveRequestAuthz(ctx);
  const authz = authorizeMcpShimCall({
    principal: authzCtx.principal,
    shimName: loaded.shim_name,
    taskName: loaded.task_name,
    inputs: (loaded.input_json.inputs as Record<string, unknown>) ?? {},
    costClass: meta.costClass,
    defaultOpenRouterModel: process.env.OPENROUTER_DEFAULT_MODEL?.trim() || undefined,
    shimPermission: authzCtx.shimPermBySlug.get(normalizeShimSlug(loaded.shim_name)) ?? null,
    resolvedPolicy: authzCtx.resolvedPolicy,
    grantedScopes: authzCtx.grantedScopes,
  });
  if (!authz.allowed) return toolErr(`${authz.message} ${authz.hint}`, authz.code, { requiresAuth: authz.requiresAuth });
  if (loaded.status === "DONE" || loaded.status === "FAILED") {
    return await toolOkWithPayloadMedia(loaded.response_json ?? { run_id: runId, status: loaded.status }, tenantId, ctx.origin);
  }
  const resumeAfterInterruptedStep = loaded.status === "RUNNING" && loaded.processed_tokens.includes(stepToken);
  if (loaded.processed_tokens.includes(stepToken) && !resumeAfterInterruptedStep) {
    return await toolOkWithPayloadMedia({ ...(loaded.response_json ?? {}), idempotent_replay: true }, tenantId, ctx.origin);
  }
  if (!resumeAfterInterruptedStep && (loaded.status !== "WAITING_AI" || loaded.step_token !== stepToken)) {
    return toolErr("step_token is stale or does not match the active ticket.", "STALE_STEP_TOKEN");
  }

  let normalizedOutput = output;
  if (!resumeAfterInterruptedStep && loaded.ticket_json?.required_format === "json") {
    const trimmed = output.trim();
    const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    const candidate = fenceMatch ? (fenceMatch[1] ?? "").trim() : trimmed;
    try {
      JSON.parse(candidate);
      normalizedOutput = candidate;
    } catch {
      await appendIocDelta(runId, stepToken, "validation_fail", {
        reason: "invalid_json_output",
        chars: output.length,
      }).catch(() => {});
      return toolErr(
        `Active ticket requires valid JSON. Re-call step_run with run_id '${runId}', the same step_token '${stepToken}', and a valid JSON string in output.`,
        "VALIDATION_FAILED",
      );
    }
  }

  let accepted;
  try {
    if (resumeAfterInterruptedStep) {
      const claim = await claimInterruptedIocRun({ runId, tenantId, clientId: ctx.clientId, stepToken });
      if (!claim.claimed) return toolOk({ run_id: runId, job_id: loaded.job_id, status: "RUNNING", poll_after_sec: 2 });
      accepted = { run: loaded, answers: loaded.answers_json, processedTokens: loaded.processed_tokens, replay: false };
    } else {
      accepted = await submitIocAnswer({ runId, tenantId, clientId: ctx.clientId, stepToken, output: normalizedOutput });
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "IOC_STEP_ERROR";
    return toolErr(code === "IOC_STEP_TOKEN_STALE" ? "step_token is stale or does not match the active ticket." : code === "IOC_RUN_FORBIDDEN" ? "This IoC run belongs to another client." : "Could not accept this AI completion.", code);
  }
  if (accepted.replay) {
    return await toolOkWithPayloadMedia({ ...(accepted.run.response_json ?? {}), idempotent_replay: true }, tenantId, ctx.origin);
  }

  const requestId = `req_${ulid()}`;
  const RESUME_BUDGET_MS = 42_000;
  const resumePromise = processEnvelope({
    tenantId, clientId: ctx.clientId, jobIdOverride: loaded.job_id,
    aiMode: "custom_ai", aiAnswers: accepted.answers, aiRunId: runId,
    routing: (loaded.input_json.routing as { external_rollout_model?: string } | undefined),
    envelope: {
      protocol_version: "1.0", message_type: "request", request_id: requestId,
      idempotency_key: crypto.randomUUID(), operation: "submit_job", namespace: loaded.namespace,
      payload: {
        shim: loaded.shim_name,
        version: loaded.shim_version_id.slice(loaded.shim_name.length + 1),
        task: loaded.task_name,
        inputs: asInlineInputs((loaded.input_json.inputs as Record<string, unknown>) ?? {}),
      },
    },
  });
  const resumeBudgetMarker = Symbol("resume_budget");
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  const resumeWinner = await Promise.race([
    resumePromise,
    new Promise<typeof resumeBudgetMarker>((resolve) => {
      resumeTimer = setTimeout(() => resolve(resumeBudgetMarker), RESUME_BUDGET_MS);
      resumeTimer.unref?.();
    }),
  ]);
  if (resumeTimer) clearTimeout(resumeTimer);
  if (resumeWinner === resumeBudgetMarker) {
    void resumePromise.then(async (doneProcessed) => {
      const dJob = doneProcessed.responseBody.job && typeof doneProcessed.responseBody.job === "object" ? doneProcessed.responseBody.job as Record<string, unknown> : {};
      const dTicket = dJob.ticket && typeof dJob.ticket === "object" ? dJob.ticket as Record<string, unknown> : null;
      const dToken = dTicket ? `tok_${ulid()}` : null;
      const dResp = iocResponseFromEnvelope({ runId, jobId: loaded.job_id, processed: doneProcessed, stepToken: dToken });
      const dStatus = dTicket ? "WAITING_AI" : doneProcessed.httpStatus >= 400 || dJob.state === "failed" ? "FAILED" : "DONE";
      await updateIocRun({
        runId, tenantId, status: dStatus, stepToken: dToken, answers: accepted.answers,
        processedTokens: accepted.processedTokens, ticket: dTicket, response: dResp,
      });
    }).catch(() => {});
    return toolOk({ run_id: runId, job_id: loaded.job_id, status: "RUNNING", poll_after_sec: 5 });
  }
  const processed = resumeWinner;
  const rawJob = processed.responseBody.job && typeof processed.responseBody.job === "object" ? processed.responseBody.job as Record<string, unknown> : {};
  const ticket = rawJob.ticket && typeof rawJob.ticket === "object" ? rawJob.ticket as Record<string, unknown> : null;
  const nextToken = ticket ? `tok_${ulid()}` : null;
  const response = iocResponseFromEnvelope({ runId, jobId: loaded.job_id, processed, stepToken: nextToken });
  const status = ticket ? "WAITING_AI" : processed.httpStatus >= 400 || rawJob.state === "failed" ? "FAILED" : "DONE";
  await updateIocRun({
    runId, tenantId, status, stepToken: nextToken, answers: accepted.answers,
    processedTokens: accepted.processedTokens, ticket, response,
  });
  if (ticket) await appendIocDelta(runId, nextToken, "ticket_issued", { ticket_id: ticket.ticket_id, model_hint: ticket.model_hint });
  else await appendIocDelta(runId, null, status === "FAILED" ? "failed" : "complete", { job_id: loaded.job_id });
  return await toolOkWithPayloadMedia(response, tenantId, ctx.origin);
}

async function handleSubmitTaskWithAiDefault(args: Record<string, unknown>, ctx: McpRequestContext) {
  const aiMode = args.ai_mode === "api" ? "api" : args.ai_mode === "custom_ai" ? "custom_ai" : null;
  if (aiMode === "api") return handleSubmitTask(args, ctx);
  const shimName = typeof args.shim === "string" ? args.shim.trim() : "";
  const taskName = typeof args.task === "string" ? args.task.trim() : "";
  if (!shimName || !taskName) return handleSubmitTask(args, ctx);
  const tenantId = ctx.tenantId ?? "default";
  const version = typeof args.version === "string" && args.version.trim() ? args.version.trim() : undefined;
  const result = await pool.query<{ manifest_json: Record<string, unknown> }>(
    `SELECT manifest_json FROM public.shim_versions
     WHERE tenant_id = $1 AND shim_name = $2 AND status = 'published'
       AND ($3::text IS NULL OR version = $3)
     ORDER BY published_at DESC NULLS LAST, version DESC LIMIT 1`,
    [tenantId, shimName, version ?? null],
  );
  const tasks = Array.isArray(result.rows[0]?.manifest_json?.tasks) ? result.rows[0].manifest_json.tasks : [];
  const task = tasks.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).name === taskName) as Record<string, unknown> | undefined;
  const supportsCustomAi = Array.isArray(task?.ai_modes) && task.ai_modes.includes("custom_ai");
  if (aiMode !== "custom_ai" && !supportsCustomAi) return handleSubmitTask(args, ctx);
  return handleStepRun({
    config: {
      shim: shimName,
      task: taskName,
      inputs: args.inputs,
      version: args.version,
      namespace: args.namespace,
      ai_mode: "custom_ai",
    },
  }, ctx);
}

async function handleSubmitTask(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const tenantId = ctx.tenantId ?? "default";
  const shim = typeof args.shim === "string" ? args.shim.trim() : "";
  const task = typeof args.task === "string" ? args.task.trim() : "";
  if (!shim || !task) {
    return toolErr("Arguments 'shim' and 'task' are required.", "INVALID_INPUT");
  }

  const reqId = `req_${ulid()}`;
  const jobId = `job_${ulid()}`;
  const idempotencyKey =
    typeof args.idempotency_key === "string" && args.idempotency_key.trim()
      ? args.idempotency_key.trim()
      : crypto.randomUUID();
  const namespace =
    typeof args.namespace === "string" && args.namespace.trim()
      ? args.namespace.trim()
      : "demo";
  const inputs =
    args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
      ? args.inputs
      : {};
  const explicitMode: TaskExecutionMode =
    args.mode === "fast" || args.mode === "medium" || args.mode === "later"
      ? args.mode
      : "auto";

  const meta = await resolveShimMetaForPace(tenantId, shim);
  const authzCtx = await resolveRequestAuthz(ctx);
  const authz = authorizeMcpShimCall({
    principal: authzCtx.principal,
    shimName: shim,
    taskName: task,
    inputs: inputs as Record<string, unknown>,
    costClass: meta.costClass,
    defaultOpenRouterModel: process.env.OPENROUTER_DEFAULT_MODEL?.trim() || undefined,
    shimPermission: authzCtx.shimPermBySlug.get(normalizeShimSlug(shim)) ?? null,
    resolvedPolicy: authzCtx.resolvedPolicy,
    grantedScopes: authzCtx.grantedScopes,
  });
  if (!authz.allowed) {
    return toolErr(`${authz.message} ${authz.hint}`, authz.code, {
      requiresAuth: authz.requiresAuth,
    });
  }
  if (
    authzCtx.principal.provider === "anonymous" &&
    (meta.approvalRule === "operator_required" || meta.runtime === "client_shim")
  ) {
    return toolErr(
      `Sign in via OAuth to run '${shim}:${task}'. Anonymous access is limited to immediate, no-consequence shims.`,
      "MCP_AUTH_REQUIRED",
      { requiresAuth: true },
    );
  }

  const paceInfo = classifyTaskPace({
    shimName: shim,
    taskName: task,
    approvalRule: meta.approvalRule,
    runtime: meta.runtime,
    explicitMode,
  });

  const requestedWait =
    typeof args.wait_seconds === "number" && Number.isFinite(args.wait_seconds)
      ? Math.min(Math.max(args.wait_seconds, 0), 55)
      : paceInfo.default_wait_sec;

  const execPromise = processEnvelope({
    tenantId,
    clientId: ctx.clientId,
    jobIdOverride: jobId,
    envelope: {
      protocol_version: "1.0",
      message_type: "request",
      request_id: reqId,
      idempotency_key: idempotencyKey,
      operation: "submit_job",
      namespace,
      payload: {
        shim,
        ...(typeof args.version === "string" && args.version.trim()
          ? { version: args.version.trim() }
          : {}),
        task,
        inputs,
      },
    },
  });

  // For medium/later paces, race against requestedWait so the chat client never times out.
  const shouldRace = paceInfo.pace === "medium" || paceInfo.pace === "later" || requestedWait < 55;
  let processed: Awaited<typeof execPromise> | null = null;

  if (shouldRace) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMarker = Symbol("timeout");
    const winner = await Promise.race([
      execPromise,
      new Promise<typeof timeoutMarker>((resolve) => {
        timer = setTimeout(() => resolve(timeoutMarker), Math.max(250, requestedWait * 1000));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (winner === timeoutMarker) {
      // Keep running quietly in background; log any unexpected rejection.
      void execPromise.catch(() => {});
      return toolOk({
        request_id: reqId,
        job_id: jobId,
        state: "running",
        pace: paceInfo.pace,
        pace_label: paceInfo.label,
        estimated_duration: paceInfo.estimated_duration,
        poll_after_sec: paceInfo.poll_after_sec,
        next_action: `Still working (${paceInfo.label}). Call get_result with job_id '${jobId}' (optionally wait_seconds: 25) to check status and get the download link.`,
      });
    }
    processed = winner;
  } else {
    processed = await execPromise;
  }

  if (processed.httpStatus >= 400) {
    const errJob =
      processed.responseBody.job && typeof processed.responseBody.job === "object"
        ? (processed.responseBody.job as Record<string, unknown>)
        : null;
    const errMsg =
      typeof processed.responseBody.error === "string" && processed.responseBody.error
        ? processed.responseBody.error
        : typeof errJob?.error_message === "string" && errJob.error_message
          ? errJob.error_message
          : typeof errJob?.summary === "string" && errJob.summary
            ? errJob.summary
            : typeof processed.responseBody.message === "string" && processed.responseBody.message
              ? processed.responseBody.message
              : "Task rejected by ShimShimma.";
    const errCode =
      typeof processed.responseBody.error_code === "string"
        ? processed.responseBody.error_code
        : typeof errJob?.error_code === "string"
          ? errJob.error_code
          : undefined;
    return toolErr(errMsg, errCode);
  }

  const jobObj =
    processed.responseBody.job && typeof processed.responseBody.job === "object"
      ? (processed.responseBody.job as Record<string, unknown>)
      : null;

  let downloadUrl: string | null = null;
  let s3DownloadUrl: string | null = null;
  const artId =
    jobObj && typeof jobObj.artifact_id === "string" && jobObj.artifact_id.startsWith("art_")
      ? jobObj.artifact_id
      : (() => {
          const raw = jobObj && typeof jobObj.download_url === "string" ? jobObj.download_url : "";
          const m = raw.match(/\/api\/artifacts\/(art_[0-9A-Za-z_-]+)\/download/);
          return m?.[1] ?? null;
        })();

  if (artId) {
    downloadUrl = makeDownloadUrl(ctx.origin, artId);
  }
  if (jobObj && typeof jobObj.s3_backup_key === "string" && isS3BackupConfigured()) {
    s3DownloadUrl = await getPresignedAssetUrl(jobObj.s3_backup_key, 3600);
  }

  const returnedState = typeof jobObj?.state === "string" ? jobObj.state : null;
  const isAsyncPending = returnedState === "held" || returnedState === "delegated";

  const responsePayload = {
    request_id: reqId,
    job_id: typeof jobObj?.job_id === "string" ? jobObj.job_id : jobId,
    state: returnedState,
    pace: isAsyncPending ? "later" : paceInfo.pace,
    pace_label: isAsyncPending ? "Come back later" : paceInfo.label,
    summary: typeof jobObj?.summary === "string" ? jobObj.summary : null,
    ...(downloadUrl ? { download_url: downloadUrl } : {}),
    ...(s3DownloadUrl ? { s3_download_url: s3DownloadUrl } : {}),
    ...(returnedState === "held"
      ? {
          poll_after_sec: 60,
          next_action:
            "This shim requires operator approval in ShimShimma Studio before running. Check back later with get_result.",
        }
      : returnedState === "delegated"
        ? {
            poll_after_sec: 60,
            next_action:
              "Handed off to the target chat. Check back later with get_result or list_tasks.",
          }
        : {}),
    result: jobObj,
  };
  return await toolOkWithInlineMedia(responsePayload, tenantId, returnedState === "succeeded" ? artId : null, downloadUrl);
}

async function handleCompleteTask(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const authzCtx = await resolveRequestAuthz(ctx);
  const accessCheck = canAccessDelegationTools(authzCtx.principal, {
    resolvedPolicy: authzCtx.resolvedPolicy,
    shimPermission: authzCtx.shimPermBySlug.get("delegate") ?? null,
    grantedScopes: authzCtx.grantedScopes,
  });
  if (!accessCheck.allowed) {
    return toolErr(`${accessCheck.message} ${accessCheck.hint}`, accessCheck.code, {
      requiresAuth: accessCheck.requiresAuth,
    });
  }
  const tenantId = ctx.tenantId ?? "default";
  const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!jobId || !summary) {
    return toolErr("Arguments 'job_id' and 'summary' are required.", "INVALID_INPUT");
  }

  const outcome =
    args.outcome === "needs_input" || args.outcome === "failed" ? args.outcome : "succeeded";

  const { rows } = await pool.query<{
    job_id: string;
    namespace: string;
    target_client_id: string | null;
    state: string;
    delegation_token: string | null;
  }>(
    `SELECT job_id, namespace, target_client_id, state, delegation_token
     FROM public.jobs
     WHERE tenant_id = $1 AND job_id = $2
     LIMIT 1`,
    [tenantId, jobId],
  );
  const job = rows[0];
  if (!job) return toolErr(`Unknown job_id: ${jobId}`, "NOT_FOUND");
  if (job.state !== "delegated") {
    return toolErr(`Job '${jobId}' is in state '${job.state}', expected 'delegated'.`, "CONFLICT");
  }
  if (job.target_client_id !== ctx.clientId) {
    return toolErr(
      `Job '${jobId}' is assigned to '${job.target_client_id ?? "unknown"}', not '${ctx.clientId}'.`,
      "FORBIDDEN",
    );
  }
  if (!job.delegation_token) {
    return toolErr(`Job '${jobId}' is missing its server delegation token.`, "INTERNAL_ERROR");
  }

  const outputs: Array<{
    name: string;
    mode: "inline" | "inline_base64" | "s3_key" | "artifact_id";
    mime_type: string;
    value: string;
  }> = [];

  if (Array.isArray(args.outputs)) {
    for (let idx = 0; idx < args.outputs.length; idx++) {
      const o = args.outputs[idx];
      if (!o || typeof o !== "object" || Array.isArray(o)) continue;
      const rec = o as Record<string, unknown>;
      const explicitMode = typeof rec.mode === "string" ? rec.mode.trim() : "";
      const aliasS3Key = typeof rec.s3_key === "string" ? rec.s3_key.trim() : "";
      const aliasArtId = typeof rec.artifact_id === "string" ? rec.artifact_id.trim() : "";
      const mode: "inline" | "inline_base64" | "s3_key" | "artifact_id" =
        explicitMode === "s3_key" || (!explicitMode && aliasS3Key)
          ? "s3_key"
          : explicitMode === "artifact_id" || (!explicitMode && aliasArtId)
            ? "artifact_id"
            : explicitMode === "inline_base64"
              ? "inline_base64"
              : "inline";
      const value =
        mode === "s3_key"
          ? typeof rec.value === "string" && rec.value.trim()
            ? rec.value.trim()
            : aliasS3Key
          : mode === "artifact_id"
            ? typeof rec.value === "string" && rec.value.trim()
              ? rec.value.trim()
              : aliasArtId
            : typeof rec.value === "string"
              ? rec.value
              : JSON.stringify(rec.value ?? "");
      if (!value && (mode === "s3_key" || mode === "artifact_id")) continue;
      const defaultName =
        mode === "s3_key"
          ? value.split("/").pop()?.trim() || `output_${idx + 1}`
          : `output_${idx + 1}`;
      const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : defaultName;
      const mimeType =
        typeof rec.mime_type === "string" && rec.mime_type.trim()
          ? rec.mime_type.trim()
          : mode === "s3_key"
            ? guessMimeType(name || value)
            : "text/plain";
      outputs.push({ name, mode, mime_type: mimeType, value });
    }
  }

  const seenS3Keys = new Set(
    outputs.filter((o) => o.mode === "s3_key").map((o) => o.value),
  );
  const seenArtIds = new Set(
    outputs.filter((o) => o.mode === "artifact_id").map((o) => o.value),
  );

  const pushS3Key = (rawKey: unknown) => {
    if (typeof rawKey !== "string") return;
    const key = rawKey.trim();
    if (!key || seenS3Keys.has(key)) return;
    seenS3Keys.add(key);
    const basename = key.split("/").pop()?.trim() || "upload.bin";
    outputs.push({
      name: basename,
      mode: "s3_key",
      mime_type: guessMimeType(basename),
      value: key,
    });
  };
  pushS3Key(args.s3_key);
  if (Array.isArray(args.s3_keys)) {
    for (const k of args.s3_keys) pushS3Key(k);
  }
  if (typeof args.artifact_id === "string" && args.artifact_id.trim()) {
    const artId = args.artifact_id.trim();
    if (!seenArtIds.has(artId)) {
      seenArtIds.add(artId);
      outputs.push({
        name: artId,
        mode: "artifact_id",
        mime_type: "application/octet-stream",
        value: artId,
      });
    }
  }

  if (typeof args.output === "string" && !Array.isArray(args.outputs)) {
    outputs.push({
      name: "reply",
      mode: "inline",
      mime_type: "text/plain",
      value: args.output,
    });
  } else if (outputs.length === 0 && outcome === "succeeded") {
    outputs.push({
      name: "reply",
      mode: "inline",
      mime_type: "text/plain",
      value: summary,
    });
  }

  // Auto-detect staged uploads/... keys referenced inside plain-text replies
  if (outcome === "succeeded" && isS3BackupConfigured()) {
    const detectedKeys = extractReferencedStagedS3Keys(args.output, args.summary);
    const toPrepend: Array<{ name: string; mode: "s3_key"; mime_type: string; value: string }> = [];
    for (const key of detectedKeys) {
      if (seenS3Keys.has(key)) continue;
      const head = await headAssetInS3(key);
      if (!head) continue;
      seenS3Keys.add(key);
      const basename = key.split("/").pop()?.trim() || "upload.bin";
      toPrepend.push({
        name: basename,
        mode: "s3_key",
        mime_type: guessMimeType(basename),
        value: key,
      });
    }
    if (toPrepend.length > 0) {
      outputs.unshift(...toPrepend);
    }
  }

  const missingInputs = Array.isArray(args.missing_inputs)
    ? args.missing_inputs.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
    : undefined;

  const processed = await processEnvelope({
    tenantId,
    clientId: ctx.clientId,
    envelope: {
      protocol_version: "1.0",
      message_type: "request",
      request_id: `req_${ulid()}`,
      idempotency_key: crypto.randomUUID(),
      operation: "complete_delegation",
      namespace: job.namespace || "demo",
      payload: {
        job_id: job.job_id,
        delegation_token: job.delegation_token,
        outcome,
        summary,
        outputs,
        ...(missingInputs && missingInputs.length > 0 ? { missing_inputs: missingInputs } : {}),
      },
    },
  });

  if (processed.httpStatus >= 400) {
    return toolErr(
      typeof processed.responseBody.error === "string"
        ? processed.responseBody.error
        : "Failed to complete delegation.",
    );
  }

  const jobBody =
    processed.responseBody.job && typeof processed.responseBody.job === "object"
      ? (processed.responseBody.job as Record<string, unknown>)
      : {};
  const rawOutputs = Array.isArray(jobBody.outputs) ? jobBody.outputs : [];
  const artifacts = rawOutputs
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
    .map((o) => {
      const artId = typeof o.artifact_id === "string" ? o.artifact_id : "";
      const s3Download = typeof o.s3_download_url === "string" ? o.s3_download_url : undefined;
      return {
        artifact_id: artId,
        name: typeof o.name === "string" ? o.name : artId,
        mime_type: typeof o.mime_type === "string" ? o.mime_type : "application/octet-stream",
        byte_size: typeof o.byte_size === "number" ? o.byte_size : Number(o.byte_size ?? 0),
        download_url: artId
          ? makeDownloadUrl(ctx.origin, artId)
          : typeof o.download_url === "string"
            ? o.download_url
            : "",
        ...(s3Download ? { s3_download_url: s3Download } : {}),
      };
    });

  return toolOk({
    job_id: job.job_id,
    outcome,
    state: outcome === "succeeded" ? "succeeded" : "failed",
    summary,
    ...(artifacts.length > 0 ? { artifacts } : {}),
  });
}

async function handleGetResult(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const authzCtx = await resolveRequestAuthz(ctx);
  if (authzCtx.principal.provider === "anonymous" && !authzCtx.resolvedPolicy.enabled) {
    return toolErr(
      authzCtx.resolvedPolicy.disabledReason ?? "Anonymous MCP access is disabled. Sign in via OAuth.",
      "MCP_AUTH_REQUIRED",
      { requiresAuth: true },
    );
  }
  const tenantId = ctx.tenantId ?? "default";
  const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
  if (!jobId) return toolErr("Missing required argument 'job_id'.", "INVALID_INPUT");

  const waitSeconds =
    typeof args.wait_seconds === "number" && Number.isFinite(args.wait_seconds)
      ? Math.min(Math.max(args.wait_seconds, 0), 45)
      : 0;
  const deadlineMs = Date.now() + waitSeconds * 1000;

  type JobRow = {
    job_id: string;
    client_id: string;
    target_client_id: string | null;
    shim_version_id: string;
    task_name: string;
    state: string;
    result_json: Record<string, unknown> | null;
    created_at: string | Date;
    updated_at: string | Date;
  };

  let job: JobRow | undefined;
  while (true) {
    const { rows } = await pool.query<JobRow>(
      `SELECT job_id, client_id, target_client_id, shim_version_id, task_name, state, result_json, created_at, updated_at
       FROM public.jobs
       WHERE tenant_id = $1 AND job_id = $2
       LIMIT 1`,
      [tenantId, jobId],
    );
    job = rows[0];
    if (!job) return toolErr(`Unknown job_id: ${jobId}`, "NOT_FOUND");
    if (job.client_id !== ctx.clientId && job.target_client_id !== ctx.clientId) {
      if (authzCtx.principal.provider === "anonymous") {
        return toolErr(
          `Sign in via OAuth to inspect job '${jobId}'.`,
          "MCP_AUTH_REQUIRED",
          { requiresAuth: true },
        );
      }
      return toolErr(`Job '${jobId}' does not belong to client '${ctx.clientId}'.`, "FORBIDDEN");
    }

    const canPoll =
      !TERMINAL_STATES.has(job.state) &&
      job.state !== "held" &&
      job.state !== "delegated" &&
      Date.now() < deadlineMs;
    if (!canPoll) break;
    await new Promise((r) => setTimeout(r, Math.min(1_500, Math.max(100, deadlineMs - Date.now()))));
  }

  const artRes = await pool.query<{
    artifact_id: string;
    mime_type: string;
    byte_size: string;
    s3_key?: string | null;
    s3_backup_key?: string | null;
  }>(
    `SELECT artifact_id, mime_type, byte_size::text, s3_key, s3_backup_key
     FROM public.artifacts
     WHERE tenant_id = $1 AND source_job_id = $2
     ORDER BY created_at ASC`,
    [tenantId, job.job_id],
  );

  const res = job.result_json ?? {};
  const s3Enabled = isS3BackupConfigured();
  const artifacts = await Promise.all(
    artRes.rows.map(async (a) => {
      const resolvedKey =
        a.s3_backup_key || (a.s3_key && isValidStagedS3Key(a.s3_key) ? a.s3_key : null);
      const s3Url =
        s3Enabled && resolvedKey
          ? await getPresignedAssetUrl(resolvedKey, 3600)
          : null;
      return {
        artifact_id: a.artifact_id,
        mime_type: a.mime_type,
        byte_size: Number(a.byte_size),
        download_url: makeDownloadUrl(ctx.origin, a.artifact_id),
        ...(s3Url ? { s3_download_url: s3Url } : {}),
      };
    }),
  );

  const primaryArtifact =
    artifacts.find((a) => !a.mime_type.toLowerCase().startsWith("text/plain")) ?? artifacts[0];
  const hasMediaArtifact = artifacts.some(
    (a) => !a.mime_type.toLowerCase().startsWith("text/plain"),
  );
  const referencedS3Keys =
    !hasMediaArtifact && s3Enabled
      ? extractReferencedStagedS3Keys(res.summary, res.outputs)
      : [];
  const legacyS3Download =
    referencedS3Keys.length > 0
      ? await getPresignedAssetUrl(referencedS3Keys[0]!, 3600)
      : null;

  const primaryDownload =
    primaryArtifact?.download_url ??
    (typeof res.artifact_id === "string" && res.artifact_id.startsWith("art_")
      ? makeDownloadUrl(ctx.origin, res.artifact_id)
      : null);
  const primaryS3Download =
    primaryArtifact?.s3_download_url ??
    legacyS3Download ??
    (s3Enabled && typeof res.s3_backup_key === "string"
      ? await getPresignedAssetUrl(res.s3_backup_key, 3600)
      : null);

  const paceInfo = classifyTaskPace({
    shimName: job.shim_version_id,
    taskName: job.task_name,
    explicitMode:
      job.state === "held" || job.state === "delegated" ? "later" : "auto",
  });

  const responsePayload = {
    job_id: job.job_id,
    shim: job.shim_version_id,
    task: job.task_name,
    state: job.state,
    pace: paceInfo.pace,
    pace_label: paceInfo.label,
    summary: typeof res.summary === "string" ? res.summary : null,
    ...(!TERMINAL_STATES.has(job.state) ? { poll_after_sec: paceInfo.poll_after_sec } : {}),
    ...(typeof res.outcome === "string" ? { outcome: res.outcome } : {}),
    ...(typeof res.error_code === "string" ? { error_code: res.error_code } : {}),
    ...(typeof res.error_message === "string" ? { error: sanitizeErrorMessage(res.error_message) } : {}),
    ...(typeof res.error_hint === "string" ? { error_hint: res.error_hint } : {}),
    ...(Array.isArray(res.missing_inputs) ? { missing_inputs: res.missing_inputs } : {}),
    ...(primaryDownload ? { download_url: primaryDownload } : {}),
    ...(primaryS3Download ? { s3_download_url: primaryS3Download } : {}),
    ...(referencedS3Keys.length > 0 ? { referenced_s3_keys: referencedS3Keys } : {}),
    artifacts,
    created_at: new Date(job.created_at).toISOString(),
    updated_at: new Date(job.updated_at).toISOString(),
  };
  return await toolOkWithInlineMedia(
    responsePayload,
    tenantId,
    job.state === "succeeded" && primaryArtifact && /^(image|audio|video)\//.test(primaryArtifact.mime_type)
      ? primaryArtifact.artifact_id
      : null,
    primaryDownload,
  );
}

function formatMcpAuthoringActor(
  ctx: McpRequestContext,
  principal: McpPrincipalAuth,
): string {
  const identity = (principal.email || principal.subject || "").trim();
  if (identity) {
    return `oauth:${identity.slice(0, 120)}`;
  }
  if (ctx.oauthClientId) {
    return `oauth:${ctx.clientId}`;
  }
  return `mcp:${ctx.clientId}`;
}

async function assertShimAuthoringAccess(
  ctx: McpRequestContext,
  opts: {
    action: McpShimAuthoringAction;
    targetShim?: string | null;
  },
): Promise<
  | { ok: true; actor: string; authzCtx: RequestAuthzContext }
  | { ok: false; err: ReturnType<typeof toolErr> }
> {
  const authzCtx = await resolveRequestAuthz(ctx);
  const slug = opts.targetShim ? normalizeShimSlug(opts.targetShim) : "";
  const shimPermission = slug ? authzCtx.shimPermBySlug.get(slug) ?? null : null;
  const check = authorizeMcpShimAuthoring({
    principal: authzCtx.principal,
    action: opts.action,
    targetShim: slug || null,
    shimPermission,
    resolvedPolicy: authzCtx.resolvedPolicy,
    grantedScopes: authzCtx.grantedScopes,
  });
  if (!check.allowed) {
    return {
      ok: false,
      err: toolErr(`${check.message} ${check.hint}`, check.code, {
        requiresAuth: check.requiresAuth,
      }),
    };
  }
  return {
    ok: true,
    actor: formatMcpAuthoringActor(ctx, authzCtx.principal),
    authzCtx,
  };
}

async function handleGetShimFormat(args: Record<string, unknown>) {
  const includeBlueprints = args.include_blueprints !== false;
  return toolOk({
    ...SHIM_FORMAT_SPEC,
    markdown_guide: renderShimFormatMarkdown(),
    ...(includeBlueprints
      ? {
          starter_blueprints: SHIM_STARTER_BLUEPRINTS.map((bp) => ({
            id: bp.id,
            category: bp.category,
            title: bp.title,
            tagline: bp.tagline,
            entrypoint: bp.entrypoint,
            manifest: bp.manifest,
            source_code: bp.sourceCode,
          })),
        }
      : {}),
  });
}

async function handleGetShimBundle(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const target = typeof args.shim === "string" ? args.shim.trim() : "";
  const admin = await assertShimAuthoringAccess(ctx, {
    action: "inspect",
    targetShim: target || null,
  });
  if (!admin.ok) return admin.err;

  if (!target) {
    return toolErr("Argument 'shim' is required.", "INVALID_INPUT");
  }

  const all = await loadInstalledShims({ includeUnpublished: true });
  const found =
    all.find((s) => s.shim_version_id === target) ??
    all.find((s) => s.shim_name === target) ??
    null;
  if (!found) {
    return toolErr(`Shim not found: ${target}`, "NOT_FOUND");
  }

  const cleanOrigin = ctx.origin.replace(/\/+$/, "");
  return toolOk({
    shim_version_id: found.shim_version_id,
    shim_name: found.shim_name,
    version: found.version,
    status: found.status,
    runtime: found.runtime,
    revision: found.revision,
    readiness_status: found.readiness_status,
    entrypoint: found.entrypoint ?? "index.mjs",
    manifest: found.manifest_json,
    source_code: found.source_code,
    recent_revisions: found.recent_revisions,
    download_url: `${cleanOrigin}/api/shims/${encodeURIComponent(found.shim_version_id)}/download`,
  });
}

async function handleTryShimDraft(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const manifestObj =
    args.manifest && typeof args.manifest === "object" && !Array.isArray(args.manifest)
      ? (args.manifest as Record<string, unknown>)
      : null;
  const draftSlug = typeof manifestObj?.name === "string" ? manifestObj.name.trim() : null;
  const admin = await assertShimAuthoringAccess(ctx, {
    action: "try_draft",
    targetShim: draftSlug,
  });
  if (!admin.ok) return admin.err;
  const sourceCode = typeof args.source_code === "string" ? args.source_code : "";
  const defaultEntry = manifestObj.runtime === "python_venv" ? "main.py" : "index.mjs";
  const entrypoint = typeof args.entrypoint === "string" && args.entrypoint.trim() ? args.entrypoint.trim() : defaultEntry;
  if (!manifestObj) {
    return toolErr("Argument 'manifest' (object) is required.", "INVALID_INPUT");
  }
  if (!isValidEntrypointFilename(entrypoint)) {
    return toolErr(
      "Argument 'entrypoint' must be a plain .mjs, .js, or .py filename (e.g. 'index.mjs' or 'main.py').",
      "INVALID_INPUT",
    );
  }
  if (Buffer.byteLength(sourceCode, "utf-8") > 200_000) {
    return toolErr("Argument 'source_code' exceeds maximum 200,000 bytes.", "INVALID_INPUT");
  }

  const zod = UploadShimManifestSchema.safeParse(manifestObj);
  if (!zod.success) {
    const issue = zod.error.issues[0];
    return toolErr(
      `Manifest validation failed (${issue?.path.join(".") || "manifest"}): ${issue?.message ?? "invalid"}`,
      "INVALID_INPUT",
    );
  }

  const secPolicy = validateShimSecretsPolicy(manifestObj.secrets);
  const netPolicy = validateShimNetworkPolicy(manifestObj.network);
  if (!secPolicy.valid || !netPolicy.valid) {
    return toolErr(
      `Policy check failed: ${[
        ...secPolicy.deniedSecrets,
        ...secPolicy.invalidNames,
        ...netPolicy.blockedHosts,
        ...netPolicy.invalidEntries,
      ].join(", ")}`,
      "POLICY_DENIED",
    );
  }

  const pre = precheckJsShimSource(sourceCode, entrypoint);
  if (!pre.ok) {
    return toolErr(pre.errors.join(" "), "INVALID_CODE");
  }

  const readyCheck = await runJsShimReadyCheck({
    sourceCode,
    entrypoint,
    manifest: manifestObj,
    timeoutMs: 10_000,
  });
  if (!readyCheck.compiled) {
    return toolErr(readyCheck.error || "Failed to compile draft in sandbox.", "SANDBOX_ERROR");
  }

  const tasks = Array.isArray(manifestObj.tasks)
    ? manifestObj.tasks.filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
    : [];
  const defaultTaskObj = tasks[0];
  const defaultTaskName = typeof defaultTaskObj?.name === "string" ? defaultTaskObj.name : "run";

  const extractDefaults = (taskObj?: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (taskObj && Array.isArray(taskObj.example_inputs)) {
      for (const item of taskObj.example_inputs) {
        if (item && typeof item === "object" && "name" in item) {
          const rec = item as { name?: unknown; value?: unknown };
          if (typeof rec.name === "string") out[rec.name] = rec.value;
        }
      }
    }
    return out;
  };

  type RunSpec = { label: string; task: string; inputs: Record<string, unknown> };
  const rawVariants = Array.isArray(args.variants) ? args.variants.slice(0, 6) : [];
  const specs: RunSpec[] =
    rawVariants.length > 0
      ? rawVariants.map((v, idx) => {
          const rec = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
          const taskName =
            typeof rec.task === "string" && rec.task.trim() ? rec.task.trim() : defaultTaskName;
          const matchedTask = tasks.find((t) => t.name === taskName) ?? defaultTaskObj;
          const inputsObj =
            rec.inputs && typeof rec.inputs === "object" && !Array.isArray(rec.inputs)
              ? (rec.inputs as Record<string, unknown>)
              : extractDefaults(matchedTask);
          return {
            label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : `variant_${idx + 1}`,
            task: taskName,
            inputs: inputsObj,
          };
        })
      : [
          (() => {
            const taskName =
              typeof args.task === "string" && args.task.trim() ? args.task.trim() : defaultTaskName;
            const matchedTask = tasks.find((t) => t.name === taskName) ?? defaultTaskObj;
            const inputsObj =
              args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
                ? (args.inputs as Record<string, unknown>)
                : extractDefaults(matchedTask);
            return { label: "default", task: taskName, inputs: inputsObj };
          })(),
        ];

  const results: Array<Record<string, unknown>> = [];
  for (const spec of specs) {
    const t0 = Date.now();
    const matchedTask = tasks.find((t) => t.name === spec.task);
    let params = spec.inputs;
    if (matchedTask && matchedTask.input_schema && typeof matchedTask.input_schema === "object") {
      const check = validateTaskInputs(matchedTask.input_schema as Record<string, unknown>, params);
      if (!check.ok) {
        results.push({
          label: spec.label,
          task: spec.task,
          ok: false,
          status: "failed",
          duration_ms: Date.now() - t0,
          error: `Input schema error (${check.field_path || "inputs"}): ${check.message}`,
          logs: [],
          outputs: [],
        });
        continue;
      }
      params = check.value;
    }

    const exec = await runJsShimInAmplify({
      sourceCode,
      entrypoint,
      manifest: manifestObj,
      task: spec.task,
      params,
      timeoutMs: 12_000,
    });
    results.push({
      label: spec.label,
      task: spec.task,
      ok: exec.status === "succeeded",
      status: exec.status,
      duration_ms: Date.now() - t0,
      summary: exec.summary,
      outputs: exec.outputs,
      logs: exec.logs,
      ...(exec.error ? { error: exec.error } : {}),
    });
  }

  const passedCount = results.filter((r) => r.ok === true).length;
  return toolOk({
    ok: passedCount === results.length,
    shim_version_id: `${String(manifestObj.name)}@${String(manifestObj.version)}`,
    ready: {
      passed: readyCheck.readyHookPassed,
      summary: readyCheck.readySummary ?? "ready() passed",
      logs: readyCheck.logs,
    },
    passed_count: passedCount,
    total_runs: results.length,
    runs: results,
    next_action:
      passedCount === results.length
        ? "All sandbox checks passed. Call publish_shim to install or save a new revision."
        : "Review the failed run details above, refine manifest/source_code, and re-run try_shim_draft.",
  });
}

async function handlePublishShim(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const tenantId = ctx.tenantId ?? "default";
  const manifestObj =
    args.manifest && typeof args.manifest === "object" && !Array.isArray(args.manifest)
      ? (args.manifest as Record<string, unknown>)
      : null;
  const targetSlug = typeof manifestObj?.name === "string" ? manifestObj.name.trim() : null;
  const admin = await assertShimAuthoringAccess(ctx, {
    action: "publish",
    targetShim: targetSlug,
  });
  if (!admin.ok) return admin.err;

  if (!manifestObj) {
    return toolErr("Argument 'manifest' (object) is required.", "INVALID_INPUT");
  }

  const entrypoint = typeof args.entrypoint === "string" && args.entrypoint.trim() ? args.entrypoint.trim() : "index.mjs";
  const sourceCode = typeof args.source_code === "string" ? args.source_code : undefined;
  const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 500) : undefined;

  if (!isValidEntrypointFilename(entrypoint)) {
    return toolErr(
      "Argument 'entrypoint' must be a plain .mjs or .js filename (e.g. 'index.mjs').",
      "INVALID_INPUT",
    );
  }
  if (sourceCode !== undefined && Buffer.byteLength(sourceCode, "utf-8") > 200_000) {
    return toolErr("Argument 'source_code' exceeds maximum 200,000 bytes.", "INVALID_INPUT");
  }

  if (args.dry_run === true) {
    const dry = await dryRunShimDeployment({
      tenantId,
      manifest: manifestObj,
      entrypoint,
      sourceCode,
    });
    return toolOk({
      ok: dry.ok,
      dry_run: true,
      readiness: dry.readiness,
      deploy_stages: dry.stages,
      ...(dry.error ? { error: dry.error } : {}),
    });
  }

  const parsed = UploadShimPayload.safeParse({
    manifest: manifestObj,
    entrypoint,
    source_code: sourceCode ?? "",
    uploaded_by: admin.actor,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return toolErr(
      `Validation failed (${issue?.path.join(".") || "payload"}): ${issue?.message ?? "invalid shim"}`,
      "INVALID_INPUT",
    );
  }

  const shimVersionId = `${String(parsed.data.manifest.name)}@${String(parsed.data.manifest.version)}`;
  const installedShims = await loadInstalledShims({ includeUnpublished: true });
  const existing =
    installedShims.find((s) => s.shim_version_id === shimVersionId) ??
    installedShims.find((s) => s.shim_name === String(parsed.data.manifest.name));

  if (existing) {
    const updated = await updateShimVersion({
      tenantId,
      shimVersionId: existing.shim_version_id,
      manifest: parsed.data.manifest as Record<string, unknown>,
      entrypoint: parsed.data.entrypoint,
      sourceCode: parsed.data.source_code || undefined,
      updatedBy: admin.actor,
      reason,
    });
    const cleanOrigin = ctx.origin.replace(/\/+$/, "");
    return toolOk({
      ok: true,
      mode: "updated",
      shim_version_id: updated.shim_version_id,
      version: updated.version,
      revision: updated.revision,
      category: updated.category,
      category_label: updated.category_label,
      change_detected: updated.change_detected,
      diff_summary: updated.diff.summary,
      readiness: updated.readiness,
      download_url: `${cleanOrigin}/api/shims/${encodeURIComponent(updated.shim_version_id)}/download`,
    });
  }

  const saved = await upsertShimVersion({
    tenantId,
    manifest: parsed.data.manifest as Record<string, unknown> & ShimManifestLike,
    entrypoint: parsed.data.entrypoint,
    sourceCode: parsed.data.source_code,
    uploadedBy: admin.actor,
    reason,
    requireReady: true,
  });

  const cleanOrigin = ctx.origin.replace(/\/+$/, "");
  return toolOk({
    ok: true,
    mode: "created",
    shim_version_id: saved.shim_version_id,
    version: saved.version,
    revision: saved.revision,
    category: saved.category,
    category_label: saved.category_label,
    change_detected: saved.change_detected,
    diff_summary: saved.diff.summary,
    readiness: saved.readiness,
    download_url: `${cleanOrigin}/api/shims/${encodeURIComponent(saved.shim_version_id)}/download`,
  });
}

async function handleCloneShim(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const tenantId = ctx.tenantId ?? "default";
  const sourceId = typeof args.source_shim === "string" ? args.source_shim.trim() : "";
  const requestedNewName = typeof args.new_name === "string" ? args.new_name.trim() : "";
  const admin = await assertShimAuthoringAccess(ctx, {
    action: "clone",
    targetShim: sourceId || null,
  });
  if (!admin.ok) return admin.err;

  if (requestedNewName) {
    const targetCheck = await assertShimAuthoringAccess(ctx, {
      action: "clone",
      targetShim: requestedNewName,
    });
    if (!targetCheck.ok) return targetCheck.err;
  }

  if (!sourceId) {
    return toolErr("Argument 'source_shim' is required.", "INVALID_INPUT");
  }

  const all = await loadInstalledShims({ includeUnpublished: true });
  const source =
    all.find((s) => s.shim_version_id === sourceId) ??
    all.find((s) => s.shim_name === sourceId) ??
    null;
  if (!source) {
    return toolErr(`Source shim not found: ${sourceId}`, "NOT_FOUND");
  }

  const existingNames = new Set(all.map((s) => s.shim_name));
  let newName = typeof args.new_name === "string" && args.new_name.trim() ? args.new_name.trim() : "";
  if (!newName) {
    newName = `${source.shim_name}-copy`;
    let idx = 2;
    while (existingNames.has(newName) && idx < 50) {
      newName = `${source.shim_name}-copy-${idx}`;
      idx += 1;
    }
  }

  const requestedVersion =
    typeof args.new_version === "string" && args.new_version.trim() ? args.new_version.trim() : "1.0.0";
  if (!/^\d+\.\d+\.\d+$/.test(requestedVersion)) {
    return toolErr("Argument 'new_version' must be a valid semver string (e.g. '1.0.0').", "INVALID_INPUT");
  }

  const draft = buildClonedShimDraft({
    sourceManifest: source.manifest_json,
    sourceEntrypoint: source.entrypoint,
    sourceCode: source.source_code,
    newName,
    newVersion: requestedVersion,
    description: typeof args.description === "string" ? args.description.slice(0, 500) : undefined,
  });

  if (args.publish_now === true) {
    const saved = await upsertShimVersion({
      tenantId,
      manifest: draft.manifest as Record<string, unknown> & ShimManifestLike,
      entrypoint: draft.entrypoint,
      sourceCode: draft.sourceCode,
      uploadedBy: admin.actor,
      reason: `Cloned from ${source.shim_version_id}`,
      requireReady: false,
    });
    const cleanOrigin = ctx.origin.replace(/\/+$/, "");
    return toolOk({
      ok: true,
      published: true,
      cloned_from: source.shim_version_id,
      shim_version_id: saved.shim_version_id,
      revision: saved.revision,
      manifest: draft.manifest,
      entrypoint: draft.entrypoint,
      source_code: draft.sourceCode,
      download_url: `${cleanOrigin}/api/shims/${encodeURIComponent(saved.shim_version_id)}/download`,
    });
  }

  return toolOk({
    ok: true,
    published: false,
    cloned_from: source.shim_version_id,
    shim_version_id: `${String(draft.manifest.name)}@${String(draft.manifest.version)}`,
    manifest: draft.manifest,
    entrypoint: draft.entrypoint,
    source_code: draft.sourceCode,
    next_action: "Modify manifest/source_code, test with try_shim_draft, then call publish_shim.",
  });
}

async function handleGetShimHistory(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const target = typeof args.shim === "string" ? args.shim.trim() : "";
  const admin = await assertShimAuthoringAccess(ctx, {
    action: "history",
    targetShim: target || null,
  });
  if (!admin.ok) return admin.err;

  if (!target) {
    return toolErr("Argument 'shim' is required.", "INVALID_INPUT");
  }

  const all = await loadInstalledShims({ includeUnpublished: true });
  const found =
    all.find((s) => s.shim_version_id === target) ??
    all.find((s) => s.shim_name === target) ??
    null;
  if (!found) {
    return toolErr(`Shim not found: ${target}`, "NOT_FOUND");
  }

  return toolOk({
    shim_version_id: found.shim_version_id,
    shim_name: found.shim_name,
    status: found.status,
    current_revision: found.revision,
    readiness_status: found.readiness_status,
    revisions: found.recent_revisions,
    next_action:
      found.recent_revisions.length > 1
        ? "Call rollback_shim with target_revision to restore any earlier version, or action: 'pause' / 'resume'."
        : "Save updates via publish_shim (with a reason) to build a revision timeline.",
  });
}

async function handleRollbackShim(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  const tenantId = ctx.tenantId ?? "default";
  const target = typeof args.shim === "string" ? args.shim.trim() : "";
  const admin = await assertShimAuthoringAccess(ctx, {
    action: "rollback",
    targetShim: target || null,
  });
  if (!admin.ok) return admin.err;

  if (!target) {
    return toolErr("Argument 'shim' is required.", "INVALID_INPUT");
  }

  const all = await loadInstalledShims({ includeUnpublished: true });
  const found =
    all.find((s) => s.shim_version_id === target) ??
    all.find((s) => s.shim_name === target) ??
    null;
  if (!found) {
    return toolErr(`Shim not found: ${target}`, "NOT_FOUND");
  }

  const action =
    args.action === "pause" || args.action === "resume" || args.action === "restore"
      ? args.action
      : typeof args.target_revision === "number"
        ? "restore"
        : "resume";
  const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 500) : undefined;

  if (args.target_revision !== undefined) {
    if (
      typeof args.target_revision !== "number" ||
      !Number.isInteger(args.target_revision) ||
      args.target_revision < 1
    ) {
      return toolErr("Argument 'target_revision' must be a positive integer (>= 1).", "INVALID_INPUT");
    }
  }

  if (action === "pause") {
    const res = await unpublishShimVersion({
      tenantId,
      shimVersionId: found.shim_version_id,
      actor: admin.actor,
      reason,
    });
    return toolOk({
      ok: true,
      action: "pause",
      shim_version_id: res.shim_version_id,
      status: res.shim_status,
      revision: res.revision,
    });
  }

  const targetRevision =
    typeof args.target_revision === "number" && Number.isInteger(args.target_revision) && args.target_revision >= 1
      ? args.target_revision
      : undefined;
  const res = await republishShimVersion({
    tenantId,
    shimVersionId: found.shim_version_id,
    actor: admin.actor,
    targetRevision,
    reason,
  });
  return toolOk({
    ok: true,
    action: targetRevision !== undefined ? "restore" : "resume",
    shim_version_id: res.shim_version_id,
    status: res.shim_status,
    revision: res.revision,
    ...(targetRevision !== undefined ? { restored_from_revision: targetRevision } : {}),
    diff_summary: res.diff.summary,
  });
}

async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpRequestContext,
) {
  switch (name) {
    case "list_tasks":
    case "down":
      return handleListTasks(args, ctx);
    case "get_task":
      return handleGetTask(args, ctx);
    case "list_tools":
      return handleListTools(args, ctx);
    case "upload_file":
      return handleUploadFile(args, ctx);
    case "step_run":
      return handleStepRun(args, ctx);
    case "submit_task":
      return handleSubmitTaskWithAiDefault(args, ctx);
    case "complete_task":
      return handleCompleteTask(args, ctx);
    case "get_result":
      return handleGetResult(args, ctx);
    case "get_shim_format":
      return handleGetShimFormat(args);
    case "get_shim_bundle":
      return handleGetShimBundle(args, ctx);
    case "try_shim_draft":
      return handleTryShimDraft(args, ctx);
    case "publish_shim":
      return handlePublishShim(args, ctx);
    case "clone_shim":
      return handleCloneShim(args, ctx);
    case "get_shim_history":
      return handleGetShimHistory(args, ctx);
    case "rollback_shim":
      return handleRollbackShim(args, ctx);
    default:
      return toolErr(`Unknown MCP tool: ${name}`, "UNKNOWN_TOOL");
  }
}

export async function handleMcpJsonRpcMessage(
  raw: unknown,
  ctx: McpRequestContext,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request object." },
      },
    };
  }

  const req = raw as JsonRpcRequest;
  const id = req.id !== undefined ? req.id : null;
  const method = typeof req.method === "string" ? req.method : "";
  const isNotification = req.id === undefined;
  const rpcLog = createLogger("mcp.rpc", {
    client_id: ctx.clientId,
    auth_provider: ctx.principal?.provider,
    roles: ctx.principal?.roles,
  });

  if (isNotification && (method === "notifications/initialized" || method === "notifications/cancelled")) {
    rpcLog.debug("mcp.rpc.notification", { method });
    return { status: 202, body: null };
  }

  rpcLog.debug("mcp.rpc.received", { method });

  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            prompts: { listChanged: false },
            resources: { listChanged: false },
          },
          serverInfo: {
            name: "shimshimma",
            title: "Shim Shimma",
            version: "1.0.0",
          },
          instructions: MCP_SERVER_INSTRUCTIONS,
        },
      },
    };
  }

  if (method === "resources/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          resources: MCP_RESOURCES,
        },
      },
    };
  }

  if (method === "resources/read") {
    const params = req.params ?? {};
    const uri = typeof params.uri === "string" ? params.uri.trim() : "";
    if (uri === "shimshimma://spec/shim-format-v2") {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(
                  {
                    ...SHIM_FORMAT_SPEC,
                    starter_blueprints: SHIM_STARTER_BLUEPRINTS.map((bp) => ({
                      id: bp.id,
                      category: bp.category,
                      title: bp.title,
                      tagline: bp.tagline,
                      entrypoint: bp.entrypoint,
                      manifest: bp.manifest,
                      source_code: bp.sourceCode,
                    })),
                  },
                  null,
                  2,
                ),
              },
            ],
          },
        },
      };
    }
    if (uri === "shimshimma://spec/shim-format-v2.md") {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: "text/markdown",
                text: renderShimFormatMarkdown(),
              },
            ],
          },
        },
      };
    }
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown resource URI: ${uri || "(missing uri)"}` },
      },
    };
  }

  if (method === "prompts/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          prompts: MCP_PROMPTS,
        },
      },
    };
  }

  if (method === "prompts/get") {
    const params = req.params ?? {};
    const promptName = typeof params.name === "string" ? params.name : "";
    const promptResult = getMcpPromptMessages(promptName);
    if (!promptResult) {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown prompt: ${promptName || "(missing name)"}` },
        },
      };
    }
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: promptResult,
      },
    };
  }

  if (method === "ping") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
  }

  if (method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOL_DEFINITIONS,
        },
      },
    };
  }

  if (method === "tools/call") {
    const params = req.params ?? {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    if (!toolName) {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing params.name for tools/call." },
        },
      };
    }
    const toolStartedAt = Date.now();
    rpcLog.debug("mcp.tool.start", { tool: toolName });
    try {
      const result = await callMcpTool(toolName, toolArgs, ctx);
      const duration_ms = Math.max(0, Date.now() - toolStartedAt);
      if ("requiresAuth" in result && result.requiresAuth) {
        rpcLog.warn("mcp.tool.denied", {
          tool: toolName,
          reason: "requires_auth",
          duration_ms,
        });
        const cleanResult = {
          content: result.content,
          isError: true,
        };
        return {
          status: 401,
          body: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32001,
              message: "Authentication required. Sign in via OAuth to use this shim.",
            },
            result: cleanResult,
          },
        };
      }
      if ("isError" in result && result.isError) {
        rpcLog.warn("mcp.tool.error_result", { tool: toolName, duration_ms });
      } else {
        rpcLog.info("mcp.tool.complete", { tool: toolName, duration_ms });
      }
      return { status: 200, body: { jsonrpc: "2.0", id, result } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rpcLog.error("mcp.tool.error", err, {
        tool: toolName,
        duration_ms: Math.max(0, Date.now() - toolStartedAt),
      });
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: toolErr(msg, "INTERNAL_ERROR"),
        },
      };
    }
  }

  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    },
  };
}
