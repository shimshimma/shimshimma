// lib/zod-schemas.ts
// Single source of truth for protocol_version "1.0" validation on the server.
// Strict Zod contracts for MCP/Server Action envelopes and shim manifests.
// so unknown fields fail fast with a typed repair_hint instead of silently drifting.
import { z } from "zod";

export const InboxOperation = z.enum(["submit_job", "complete_delegation"]);

export const InputItemSchema = z.object({
  name: z.string().min(1),
  mode: z.enum(["inline", "ref"]),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.unknown()), z.record(z.unknown())]).optional(),
}).strict();

export const SubmitJobPayload = z
  .object({
    shim: z.string().min(1),
    version: z.string().min(1),
    task: z.string().min(1),
    inputs: z.array(InputItemSchema).default([]),
  })
  .strict();

export const DelegationOutputSchema = z
  .object({
    name: z.string().min(1).max(120),
    mode: z.enum(["inline", "inline_base64", "s3_key", "artifact_id"]),
    mime_type: z.string().min(1).default("text/plain"),
    value: z.string(),
  })
  .strict();

export const CompleteDelegationPayload = z
  .object({
    job_id: z.string().startsWith("job_"),
    delegation_token: z.string().min(1),
    outcome: z.enum(["succeeded", "needs_input", "failed"]).default("succeeded"),
    missing_inputs: z.array(z.string().min(1).max(160)).max(50).optional(),
    summary: z.string().max(240).default("Delegation completed"),
    outputs: z.array(DelegationOutputSchema).default([]),
  })
  .strict()
  .refine((v) => v.outcome !== "succeeded" || v.outputs.length > 0, {
    message: "At least one output is required when outcome is 'succeeded'",
  });

export const ShimReadinessSpecSchema = z
  .object({
    strategy: z
      .enum(["js_ready_hook", "python_ready_hook", "smoke_task", "secrets_check", "bridge_probe", "client_registry"])
      .optional(),
    smoke_task: z.string().min(1).max(80).optional(),
    smoke_params: z.record(z.unknown()).optional(),
    notes: z.string().max(400).optional(),
  })
  .strict();

export const UploadShimManifestSchema = z
  .object({
    schema_version: z.string().min(1).max(20).optional(),
    name: z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9_/-]*$/i, "Invalid shim name"),
    version: z.string().min(1).max(40).regex(/^[0-9A-Za-z._-]+$/, "Invalid version"),
    runtime: z.enum(["amplify_js", "python_venv", "aws_bridge", "client_shim"]).default("amplify_js"),
    ai_policy: z.enum(["none", "hosted_api", "local_model"]).default("none"),
    cost_class: z.enum(["free", "low", "medium", "high"]).default("free"),
    approval_rule: z.enum(["auto", "operator_required"]).default("auto"),
    category: z.string().min(1).max(64).optional(),
    description: z.string().max(500).optional(),
    readiness: ShimReadinessSpecSchema.optional(),
    aws_bridge: z.record(z.unknown()).optional(),
    client_protocol: z.record(z.unknown()).optional(),
    packages: z.array(z.string().min(1).max(120)).max(32).optional(),
    network: z.array(z.string().min(1).max(255)).max(32).default([]),
    secrets: z.array(z.string().min(1).max(64)).max(32).default([]),
    tasks: z
      .array(
        z
          .object({
            name: z.string().min(1).max(80),
            ai_modes: z.array(z.enum(["api", "custom_ai"])).max(2).optional(),
            description: z.string().max(500).optional(),
            when_to_use: z.string().max(300).optional(),
            example_inputs: z.array(InputItemSchema).max(25).optional(),
            input_schema: z.record(z.unknown()).default({ type: "object" }),
            output_schema: z.record(z.unknown()).default({ type: "object" }),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict();

export const UploadShimPayload = z
  .object({
    manifest: UploadShimManifestSchema,
    entrypoint: z
      .string()
      .min(1)
      .max(68)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(?:mjs|js|py)$/, "Entrypoint must be a plain .mjs, .js, or .py filename")
      .refine((v) => !v.includes(".."), "Entrypoint must not contain '..'")
      .default("index.mjs"),
    source_code: z.string().min(1).max(200_000),
    uploaded_by: z.string().min(1).max(120).default("user"),
  })
  .strict();

export const InboxEnvelope = z.object({
  protocol_version: z.literal("1.0"),
  message_type: z.literal("request"),
  request_id: z.string().startsWith("req_"),
  idempotency_key: z.string().uuid(),
  operation: InboxOperation,
  namespace: z.string().min(1),
  payload: z.record(z.unknown()),
}).strict();
