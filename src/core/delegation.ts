// lib/delegation.ts
// Extracted cross-client delegation runtime (delegate_task, delegate_fanout,
// complete_delegation, stale expiry sweeper) and held-job approval workflow.
import crypto from "node:crypto";
import { ulid } from "ulid";
import { backupTaskToS3 } from "@/aws/s3";
import {
  buildTieredClientId,
  canClientAcceptDelegation,
  normalizeClientTier,
  resolveClientRolePolicy,
  resolveClientTier,
  type ClientTier,
} from "@/core/client-roles";
import { pool } from "@/aws/db";
import { recordSystemError } from "@/core/error-log";
import { isJsShimEntrypoint } from "@/runtime/js-runner";
import { logWarn } from "@/core/logger";
import {
  executeBuiltInShim,
  executeDynamicJsShim,
  persistShimArtifact,
} from "@/runtime/runtime";
import { validateTaskInputs } from "@/runtime/schema-validator";
import type { ShimManifestShape } from "@/runtime/types";

export type DelegationActionType = "prompt" | "skill" | "flow" | "tool";
export type DelegationExecutionMode = "passthrough" | "direct";

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

export function resolveDelegationAction(
  capability: string,
  inputMap: Record<string, unknown>,
): {
  actionType: DelegationActionType;
  targetAction: string | null;
  actionInputs: Record<string, unknown>;
  executionMode: DelegationExecutionMode;
} {
  const capLow = capability.trim().toLowerCase();
  const rawType = typeof inputMap.action_type === "string" ? inputMap.action_type.trim().toLowerCase() : "";
  const actionType: DelegationActionType =
    rawType === "skill" || rawType === "flow" || rawType === "tool" || rawType === "prompt"
      ? rawType
      : capLow === "skill" || capLow.startsWith("skill:") || capLow.startsWith("skill/")
        ? "skill"
        : capLow === "flow" || capLow.startsWith("flow:") || capLow.startsWith("flow/")
          ? "flow"
          : capLow === "tool" || capLow.startsWith("tool:") || capLow.startsWith("tool/")
            ? "tool"
            : "prompt";

  const rawTargetAction =
    typeof inputMap.target_action === "string" && inputMap.target_action.trim()
      ? inputMap.target_action.trim()
      : "";
  const colonIdx = capability.indexOf(":");
  const inferredAction = colonIdx >= 0 ? capability.slice(colonIdx + 1).trim() : "";
  const targetAction = rawTargetAction || inferredAction || null;

  const actionInputs = isPlainRecord(inputMap.action_inputs) ? inputMap.action_inputs : {};

  const rawMode =
    typeof inputMap.execution_mode === "string" ? inputMap.execution_mode.trim().toLowerCase() : "";
  const executionMode: DelegationExecutionMode =
    rawMode === "passthrough" || rawMode === "direct"
      ? rawMode
      : actionType !== "prompt" || Boolean(targetAction)
        ? "passthrough"
        : "direct";

  return { actionType, targetAction, actionInputs, executionMode };
}

export function buildDelegationAssignment(args: {
  jobId: string;
  parentJobId?: string;
  fromClientId: string;
  targetClientId: string;
  targetTier?: ClientTier | null;
  shimVersionId: string;
  taskName: string;
  namespace: string;
  capability: string;
  promptText: string;
  rawInputs: unknown;
  delegationToken: string;
  actionType: DelegationActionType;
  targetAction: string | null;
  actionInputs: Record<string, unknown>;
  executionMode: DelegationExecutionMode;
}): Record<string, unknown> {
  const instructions: string[] = [];

  if (args.executionMode === "passthrough" || args.actionType !== "prompt") {
    const label = args.targetAction ? `${args.actionType} '${args.targetAction}'` : args.actionType;
    instructions.push(
      `Execute your actual native ${label} in '${args.targetClientId}' — do not simulate, approximate, or run a substitute locally.`,
    );
  } else {
    instructions.push(`Execute the requested prompt directly within '${args.targetClientId}'.`);
  }

  instructions.push(
    "Fill required skill, flow, or prompt-template fields verbatim from action_inputs and prompt. Derive only unambiguous values; never run with literal placeholders ({{...}}, <...>, TBD) or fabricated data.",
    "If a truly required input is missing and cannot be safely inferred, reply via complete_delegation with outcome: 'needs_input' and list each field in missing_inputs (outputs may be empty). If execution fails or the named skill/flow does not exist, reply with outcome: 'failed'.",
  );

  if (args.targetClientId.toLowerCase() === "quick" || args.actionType === "flow") {
    instructions.push(
      "AWS Quick rule: dispatch flows and any platform action that may trigger an interactive confirmation via a background task with the exact values passed straight in verbatim — never inline from the live chat turn.",
    );
  }

  return {
    protocol_version: "1.0",
    message_type: "assignment",
    job_id: args.jobId,
    ...(args.parentJobId ? { parent_job_id: args.parentJobId } : {}),
    from_client_id: args.fromClientId,
    target_client_id: args.targetClientId,
    ...(args.targetTier ? { target_tier: args.targetTier } : {}),
    shim: args.shimVersionId,
    task: args.taskName,
    capability: args.capability,
    execution_mode: args.executionMode,
    action_type: args.actionType,
    target_action: args.targetAction,
    action_inputs: args.actionInputs,
    prompt: args.promptText,
    inputs: args.rawInputs,
    delegation_token: args.delegationToken,
    assigned_at: new Date().toISOString(),
    execution_instructions: instructions,
    how_to_reply: `Follow execution_instructions, then call the MCP complete_task tool for job_id '${args.jobId}' (outcome: 'succeeded' | 'needs_input' | 'failed', summary, and output or missing_inputs).`,
    requester_check_hint: `Requester '${args.fromClientId}' can call MCP get_result with { job_id: '${args.jobId}' }.`,
  };
}

export async function handleClientShimSubmit(args: {
  tenantId: string;
  clientId: string;
  namespace: string;
  requestId: string;
  idempotencyKey: string;
  operation: string;
  jobId: string;
  shimVersionId: string;
  taskName: string;
  aiPolicy: string;
  manifest: ShimManifestShape;
  rawInputs: Array<{ name: string; mode: string; value?: unknown }>;
  inputRecord: Record<string, unknown>;
}): Promise<{
  httpStatus: number;
  responseBody: Record<string, unknown>;
}> {
  const rawInputMap: Record<string, unknown> = {};
  for (const item of args.rawInputs) rawInputMap[item.name] = item.value;

  const taskDef = args.manifest.tasks?.find((t) => t.name === args.taskName);
  if (args.manifest.tasks && args.manifest.tasks.length > 0 && !taskDef) {
    const msg = `Unknown task '${args.taskName}' for client_shim '${args.shimVersionId}'. Valid tasks: ${args.manifest.tasks.map((t) => t.name).join(", ")}`;
    return {
      httpStatus: 400,
      responseBody: {
        status: "rejected",
        error: msg,
        repair_hint: { field_path: "task", message: msg },
      },
    };
  }

  const schemaRes = validateTaskInputs(taskDef?.input_schema, rawInputMap);
  if (!schemaRes.ok) {
    return {
      httpStatus: 400,
      responseBody: {
        status: "rejected",
        error: schemaRes.message,
        repair_hint: { field_path: schemaRes.field_path, message: schemaRes.message },
      },
    };
  }

  const inputMap = schemaRes.value;
  const capability =
    typeof inputMap.capability === "string" && inputMap.capability.trim()
      ? inputMap.capability.trim()
      : "prompt";
  const promptText = typeof inputMap.prompt === "string" ? inputMap.prompt : "";
  const requestedTier = normalizeClientTier(inputMap.target_tier);
  const { actionType, targetAction, actionInputs, executionMode } = resolveDelegationAction(
    capability,
    inputMap,
  );
  const actionDesc = targetAction ? `${actionType}:${targetAction}` : capability;

  if (args.taskName === "delegate_fanout") {
    const rawTargets = Array.isArray(inputMap.targets) ? inputMap.targets : [];
    const rawUniqueTargets = Array.from(
      new Set(
        rawTargets
          .filter((t): t is string => typeof t === "string")
          .map((t) => t.trim())
          .filter(Boolean),
      ),
    );
    if (rawUniqueTargets.length === 0) {
      return {
        httpStatus: 400,
        responseBody: {
          status: "rejected",
          error: "Input 'targets' must include at least one non-empty target_client_id.",
          repair_hint: {
            field_path: "targets",
            message: "Provide at least one non-empty client ID in 'targets'.",
          },
        },
      };
    }

    const candidateIds = Array.from(
      new Set(
        requestedTier
          ? rawUniqueTargets.flatMap((t) => [t, buildTieredClientId(t, requestedTier)].filter(Boolean))
          : rawUniqueTargets,
      ),
    );

    const { rows: targetProfiles } = await pool.query<{
      client_id: string;
      verified_capabilities: string[] | null;
      probe_results_json: Record<string, unknown> | null;
    }>(
      `SELECT client_id, verified_capabilities, probe_results_json
       FROM public.client_profiles
       WHERE tenant_id = $1 AND client_id = ANY($2::text[])`,
      [args.tenantId, candidateIds],
    );
    const profileById = new Map(targetProfiles.map((tp) => [tp.client_id, tp]));

    const resolvedTargets: string[] = [];
    for (const rawTarget of rawUniqueTargets) {
      let chosenTarget = rawTarget;
      if (requestedTier) {
        const directProfile = profileById.get(rawTarget);
        const directTier = directProfile
          ? resolveClientTier({ tier: directProfile.probe_results_json?.tier, clientId: rawTarget })
          : null;
        const tieredId = buildTieredClientId(rawTarget, requestedTier);
        if (directTier === requestedTier) {
          chosenTarget = rawTarget;
        } else if (tieredId && tieredId !== rawTarget) {
          chosenTarget = tieredId;
        }
        const chosenProfile = profileById.get(chosenTarget);
        if (chosenProfile) {
          const chosenTier = resolveClientTier({
            tier: chosenProfile.probe_results_json?.tier,
            clientId: chosenTarget,
          });
          if (chosenTier !== requestedTier) {
            return {
              httpStatus: 400,
              responseBody: {
                status: "rejected",
                error_code: "TARGET_TIER_MISMATCH",
                error: `Target '${chosenTarget}' is registered as tier '${chosenTier}', not '${requestedTier}'.`,
                error_hint: `Pick a '${requestedTier}' client or update '${chosenTarget}' in Permissions → Connected assistants & apps.`,
                repair_hint: { field_path: "target_tier", message: `Target '${chosenTarget}' does not match tier '${requestedTier}'.` },
              },
            };
          }
        }
      }

      const tp = profileById.get(chosenTarget);
      if (tp) {
        const policy = resolveClientRolePolicy({
          role: tp.probe_results_json?.role,
          accepts_delegations: tp.probe_results_json?.accepts_delegations,
          can_request: tp.probe_results_json?.can_request,
          accepted_action_types: tp.probe_results_json?.accepted_action_types,
          capabilities: tp.verified_capabilities ?? [],
        });
        const check = canClientAcceptDelegation(policy, actionType);
        if (!check.ok) {
          return {
            httpStatus: 400,
            responseBody: {
              status: "rejected",
              error_code: check.code,
              error: `Target '${tp.client_id}': ${check.reason}`,
              error_hint: check.hint,
              repair_hint: { field_path: "targets", message: check.reason },
            },
          };
        }
      }

      if (!resolvedTargets.includes(chosenTarget)) {
        resolvedTargets.push(chosenTarget);
      }
    }
    const targets = resolvedTargets;

    const parentSummary = `Fanout delegated to ${targets.join(", ")} (${actionDesc})`;
    const parentBackupKey = await backupTaskToS3(args.jobId, {
      job_id: args.jobId,
      request_id: args.requestId,
      namespace: args.namespace,
      client_id: args.clientId,
      targets,
      ...(requestedTier ? { target_tier: requestedTier } : {}),
      shim: args.shimVersionId,
      task: args.taskName,
      runtime: "client_shim",
      state: "delegated",
      capability,
      action_type: actionType,
      target_action: targetAction,
      execution_mode: executionMode,
      inputs: args.rawInputs,
    }).catch(() => null);

    await pool.query(
      `INSERT INTO public.jobs
         (job_id, tenant_id, request_id, idempotency_key, client_id, target_client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, s3_backup_key, input_json, result_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'client_shim', $10, 'client_delegated', 'delegated', $11, $12::jsonb, $13::jsonb)`,
      [
        args.jobId,
        args.tenantId,
        args.requestId,
        args.idempotencyKey,
        args.clientId,
        targets.join(","),
        args.namespace,
        args.shimVersionId,
        args.taskName,
        args.aiPolicy,
        parentBackupKey,
        JSON.stringify(args.inputRecord),
        JSON.stringify({
          summary: parentSummary,
          targets,
          ...(requestedTier ? { target_tier: requestedTier } : {}),
          action_type: actionType,
          target_action: targetAction,
          execution_mode: executionMode,
        }),
      ],
    );

    const children: Array<Record<string, unknown>> = [];
    for (let idx = 0; idx < targets.length; idx += 1) {
      const target = targets[idx];
      if (!target) continue;
      const childJobId = `job_${ulid()}`;
      const childToken = `dtok_${crypto.randomBytes(12).toString("hex")}`;
      const childIdempKey = `${args.idempotencyKey}:fanout:${idx}:${target}`;

      const childBackupKey = await backupTaskToS3(childJobId, {
        job_id: childJobId,
        parent_job_id: args.jobId,
        request_id: args.requestId,
        namespace: args.namespace,
        client_id: args.clientId,
        target_client_id: target,
        ...(requestedTier ? { target_tier: requestedTier } : {}),
        shim: args.shimVersionId,
        task: args.taskName,
        runtime: "client_shim",
        state: "delegated",
        capability,
        action_type: actionType,
        target_action: targetAction,
        execution_mode: executionMode,
        inputs: args.rawInputs,
      }).catch(() => null);

      await pool.query(
        `INSERT INTO public.jobs
           (job_id, tenant_id, parent_job_id, request_id, idempotency_key, client_id, target_client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, delegation_token, s3_backup_key, input_json, result_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'client_shim', $11, 'client_delegated', 'delegated', $12, $13, $14::jsonb, $15::jsonb)`,
        [
          childJobId,
          args.tenantId,
          args.jobId,
          args.requestId,
          childIdempKey,
          args.clientId,
          target,
          args.namespace,
          args.shimVersionId,
          args.taskName,
          args.aiPolicy,
          childToken,
          childBackupKey,
          JSON.stringify(args.inputRecord),
          JSON.stringify({
            summary: `Delegated to ${target} (${actionDesc})`,
            parent_job_id: args.jobId,
            ...(requestedTier ? { target_tier: requestedTier } : {}),
            action_type: actionType,
            target_action: targetAction,
            execution_mode: executionMode,
          }),
        ],
      );

      children.push({
        job_id: childJobId,
        target_client_id: target,
        ...(requestedTier ? { target_tier: requestedTier } : {}),
        state: "delegated",
        s3_backup_key: childBackupKey,
      });
    }

    return {
      httpStatus: 200,
      responseBody: {
        status: "ok",
        request_id: args.requestId,
        operation: args.operation,
        job: {
          job_id: args.jobId,
          state: "delegated",
          runtime: "client_shim",
          attestation: "client_delegated",
          from_client_id: args.clientId,
          targets,
          ...(requestedTier ? { target_tier: requestedTier } : {}),
          action_type: actionType,
          target_action: targetAction,
          execution_mode: executionMode,
          children,
          s3_backup_key: parentBackupKey,
          summary: parentSummary,
        },
      },
    };
  }

  const rawTargetClientId =
    typeof inputMap.target_client_id === "string" && inputMap.target_client_id.trim()
      ? inputMap.target_client_id.trim()
      : "gemini";
  const tieredId = requestedTier ? buildTieredClientId(rawTargetClientId, requestedTier) : rawTargetClientId;
  const candidateSingleIds = Array.from(
    new Set([rawTargetClientId, ...(tieredId ? [tieredId] : [])]),
  );

  const { rows: singleTargetRows } = await pool.query<{
    client_id: string;
    verified_capabilities: string[] | null;
    probe_results_json: Record<string, unknown> | null;
  }>(
    `SELECT client_id, verified_capabilities, probe_results_json
     FROM public.client_profiles
     WHERE tenant_id = $1 AND client_id = ANY($2::text[])`,
    [args.tenantId, candidateSingleIds],
  );
  const singleProfileById = new Map(singleTargetRows.map((row) => [row.client_id, row]));

  let targetClientId = rawTargetClientId;
  if (requestedTier) {
    const rawProfile = singleProfileById.get(rawTargetClientId);
    const rawTier = rawProfile
      ? resolveClientTier({ tier: rawProfile.probe_results_json?.tier, clientId: rawTargetClientId })
      : null;
    if (rawTier === requestedTier) {
      targetClientId = rawTargetClientId;
    } else if (tieredId && tieredId !== rawTargetClientId) {
      targetClientId = tieredId;
    }
    const chosenProfile = singleProfileById.get(targetClientId);
    if (chosenProfile) {
      const chosenTier = resolveClientTier({
        tier: chosenProfile.probe_results_json?.tier,
        clientId: targetClientId,
      });
      if (chosenTier !== requestedTier) {
        return {
          httpStatus: 400,
          responseBody: {
            status: "rejected",
            error_code: "TARGET_TIER_MISMATCH",
            error: `Target '${targetClientId}' is registered as tier '${chosenTier}', not '${requestedTier}'.`,
            error_hint: `Pick a '${requestedTier}' client or update '${targetClientId}' in Permissions → Connected assistants & apps.`,
            repair_hint: { field_path: "target_tier", message: `Target '${targetClientId}' does not match tier '${requestedTier}'.` },
          },
        };
      }
    }
  }

  const chosenSingleProfile = singleProfileById.get(targetClientId);
  if (chosenSingleProfile) {
    const tp = chosenSingleProfile;
    const policy = resolveClientRolePolicy({
      role: tp.probe_results_json?.role,
      accepts_delegations: tp.probe_results_json?.accepts_delegations,
      can_request: tp.probe_results_json?.can_request,
      accepted_action_types: tp.probe_results_json?.accepted_action_types,
      capabilities: tp.verified_capabilities ?? [],
    });
    const check = canClientAcceptDelegation(policy, actionType);
    if (!check.ok) {
      return {
        httpStatus: 400,
        responseBody: {
          status: "rejected",
          error_code: check.code,
          error: `Target '${targetClientId}': ${check.reason}`,
          error_hint: check.hint,
          repair_hint: { field_path: "target_client_id", message: check.reason },
        },
      };
    }
  }

  const delegationToken = `dtok_${crypto.randomBytes(12).toString("hex")}`;
  const assignment = buildDelegationAssignment({
    jobId: args.jobId,
    fromClientId: args.clientId,
    targetClientId,
    targetTier: requestedTier,
    shimVersionId: args.shimVersionId,
    taskName: args.taskName,
    namespace: args.namespace,
    capability,
    promptText,
    rawInputs: args.rawInputs,
    delegationToken,
    actionType,
    targetAction,
    actionInputs,
    executionMode,
  });

  const delegatedBackupKey = await backupTaskToS3(args.jobId, {
    job_id: args.jobId,
    request_id: args.requestId,
    namespace: args.namespace,
    client_id: args.clientId,
    target_client_id: targetClientId,
    ...(requestedTier ? { target_tier: requestedTier } : {}),
    shim: args.shimVersionId,
    task: args.taskName,
    runtime: "client_shim",
    state: "delegated",
    capability,
    action_type: actionType,
    target_action: targetAction,
    execution_mode: executionMode,
    inputs: args.rawInputs,
  }).catch(() => null);

  await pool.query(
    `INSERT INTO public.jobs
       (job_id, tenant_id, request_id, idempotency_key, client_id, target_client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, delegation_token, s3_backup_key, input_json, result_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'client_shim', $10, 'client_delegated', 'delegated', $11, $12, $13::jsonb, $14::jsonb)`,
    [
      args.jobId,
      args.tenantId,
      args.requestId,
      args.idempotencyKey,
      args.clientId,
      targetClientId,
      args.namespace,
      args.shimVersionId,
      args.taskName,
      args.aiPolicy,
      delegationToken,
      delegatedBackupKey,
      JSON.stringify(args.inputRecord),
      JSON.stringify({
        summary: `Delegated to ${targetClientId} (${actionDesc})`,
        ...(requestedTier ? { target_tier: requestedTier } : {}),
        action_type: actionType,
        target_action: targetAction,
        execution_mode: executionMode,
      }),
    ],
  );

  return {
    httpStatus: 200,
    responseBody: {
      status: "ok",
      request_id: args.requestId,
      operation: args.operation,
      job: {
        job_id: args.jobId,
        state: "delegated",
        runtime: "client_shim",
        attestation: "client_delegated",
        from_client_id: args.clientId,
        target_client_id: targetClientId,
        ...(requestedTier ? { target_tier: requestedTier } : {}),
        action_type: actionType,
        target_action: targetAction,
        execution_mode: executionMode,
        delegation_token: delegationToken,
        assignment,
        s3_backup_key: delegatedBackupKey,
        summary: `Delegated to ${targetClientId} (${actionDesc})`,
      },
    },
  };
}

async function rollupFanoutParent(parentJobId: string, tenantId: string): Promise<void> {
  const { rows: siblings } = await pool.query<{
    job_id: string;
    target_client_id: string | null;
    state: string;
    result_json: Record<string, unknown> | null;
  }>(
    `SELECT job_id, target_client_id, state, result_json
     FROM public.jobs
     WHERE parent_job_id = $1 AND tenant_id = $2
     ORDER BY created_at ASC`,
    [parentJobId, tenantId],
  );
  const terminalStates = new Set(["succeeded", "failed", "expired"]);
  if (siblings.length > 0 && siblings.every((s) => terminalStates.has(s.state))) {
    const allSucceeded = siblings.every((s) => s.state === "succeeded");
    const succeededCount = siblings.filter((s) => s.state === "succeeded").length;
    const parentState = allSucceeded ? "succeeded" : "failed";
    const parentSummary = `Fanout finished: ${succeededCount}/${siblings.length} succeeded`;
    await pool.query(
      `UPDATE public.jobs
       SET state = $2, result_json = $3::jsonb, updated_at = now()
       WHERE job_id = $1`,
      [
        parentJobId,
        parentState,
        JSON.stringify({
          summary: parentSummary,
          children: siblings.map((s) => ({
            job_id: s.job_id,
            target_client_id: s.target_client_id,
            state: s.state,
            outcome: typeof s.result_json?.outcome === "string" ? s.result_json.outcome : s.state,
            summary: typeof s.result_json?.summary === "string" ? s.result_json.summary : null,
          })),
        }),
      ],
    );
  }
}

export async function handleCompleteDelegation(args: {
  tenantId: string;
  clientId: string;
  requestId: string;
  operation: string;
  payload: {
    job_id: string;
    delegation_token: string;
    outcome: "succeeded" | "needs_input" | "failed";
    missing_inputs?: string[];
    summary: string;
    outputs: Array<{
      name: string;
      mode: "inline" | "inline_base64";
      mime_type: string;
      value: string;
    }>;
  };
}): Promise<{
  httpStatus: number;
  responseBody: Record<string, unknown>;
}> {
  const p = args.payload;
  const { rows: jobRows } = await pool.query<{
    job_id: string;
    parent_job_id: string | null;
    tenant_id: string;
    namespace: string;
    client_id: string;
    target_client_id: string | null;
    shim_version_id: string;
    task_name: string;
    state: string;
    delegation_token: string | null;
  }>(
    `SELECT job_id, parent_job_id, tenant_id, namespace, client_id, target_client_id, shim_version_id, task_name, state, delegation_token
     FROM public.jobs
     WHERE job_id = $1 AND tenant_id = $2`,
    [p.job_id, args.tenantId],
  );
  const job = jobRows[0];
  if (!job) {
    return {
      httpStatus: 404,
      responseBody: { status: "error", error: `Unknown job_id: ${p.job_id}` },
    };
  }
  if (job.state !== "delegated") {
    return {
      httpStatus: 409,
      responseBody: {
        status: "error",
        error: `Job ${job.job_id} is in state '${job.state}', expected 'delegated'`,
      },
    };
  }
  if (!job.delegation_token || job.delegation_token !== p.delegation_token) {
    return {
      httpStatus: 401,
      responseBody: { status: "error", error: "Invalid delegation_token" },
    };
  }

  const outcome = p.outcome;
  const finalState = outcome === "succeeded" ? "succeeded" : "failed";
  const missingInputs = p.missing_inputs;

  const savedOutputs = [];
  for (const out of p.outputs) {
    const bytes =
      out.mode === "inline_base64"
        ? Buffer.from(out.value, "base64")
        : Buffer.from(out.value, "utf-8");
    const saved = await persistShimArtifact({
      tenantId: job.tenant_id,
      namespace: job.namespace,
      jobId: job.job_id,
      shimVersionId: job.shim_version_id,
      taskName: job.task_name,
      name: out.name,
      contentType: out.mime_type,
      bytes,
      attestation: "client_delegated",
      meta: {
        from_client_id: job.client_id,
        completed_by: args.clientId,
        outcome,
        attestation: "client_delegated",
      },
    });
    savedOutputs.push({
      artifact_id: saved.artifact_id,
      name: saved.name,
      mime_type: saved.mime_type,
      byte_size: saved.byte_size,
      sha256: saved.sha256,
      download_url: saved.download_url,
      s3_backup_key: saved.s3_backup_key,
    });
  }

  const completedBackupKey = await backupTaskToS3(job.job_id, {
    job_id: job.job_id,
    parent_job_id: job.parent_job_id,
    namespace: job.namespace,
    from_client_id: job.client_id,
    target_client_id: job.target_client_id,
    completed_by: args.clientId,
    shim: job.shim_version_id,
    task: job.task_name,
    state: finalState,
    outcome,
    ...(missingInputs ? { missing_inputs: missingInputs } : {}),
    summary: p.summary,
    outputs: savedOutputs,
  }).catch(() => null);

  await pool.query(
    `UPDATE public.jobs
     SET state = $2, s3_backup_key = $3, result_json = $4::jsonb, updated_at = now()
     WHERE job_id = $1`,
    [
      job.job_id,
      finalState,
      completedBackupKey,
      JSON.stringify({
        summary: p.summary,
        outcome,
        ...(missingInputs ? { missing_inputs: missingInputs } : {}),
        completed_by: args.clientId,
        outputs: savedOutputs,
      }),
    ],
  );

  if (outcome === "failed") {
    recordSystemError({
      severity: "error",
      category: "delegation",
      code: "DELEGATION_FAILED",
      message: p.summary || "Remote chat reported delegation failure",
      hint: `Check the reply from '${args.clientId}' and verify required inputs were supplied.`,
      job_id: job.job_id,
      request_id: args.requestId,
      client_id: args.clientId,
    });
  }

  if (job.parent_job_id) {
    await rollupFanoutParent(job.parent_job_id, job.tenant_id);
  }

  return {
    httpStatus: 200,
    responseBody: {
      status: "ok",
      request_id: args.requestId,
      operation: args.operation,
      job: {
        job_id: job.job_id,
        ...(job.parent_job_id ? { parent_job_id: job.parent_job_id } : {}),
        state: finalState,
        outcome,
        ...(missingInputs ? { missing_inputs: missingInputs } : {}),
        attestation: "client_delegated",
        from_client_id: job.client_id,
        completed_by: args.clientId,
        s3_backup_key: completedBackupKey,
        summary: p.summary,
        outputs: savedOutputs,
      },
    },
  };
}

export async function expireStaleDelegations(
  tenantId = "default",
  ttlHours = Number(process.env.DELEGATION_TTL_HOURS ?? "24"),
): Promise<{ expired_count: number; expired_job_ids: string[] }> {
  const safeTtlHours = Number.isFinite(ttlHours) && ttlHours > 0 ? Math.min(ttlHours, 24 * 30) : 24;
  const { rows } = await pool.query<{ job_id: string; parent_job_id: string | null }>(
    `UPDATE public.jobs
     SET state = 'expired',
         result_json = COALESCE(result_json, '{}'::jsonb) || $2::jsonb,
         updated_at = now()
     WHERE tenant_id = $1
       AND state = 'delegated'
       AND updated_at < now() - make_interval(hours => $3::double precision)
     RETURNING job_id, parent_job_id`,
    [
      tenantId,
      JSON.stringify({
        outcome: "expired",
        summary: `Delegation expired after ${safeTtlHours}h without a reply`,
      }),
      safeTtlHours,
    ],
  );

  for (const row of rows) {
    recordSystemError({
      severity: "warn",
      category: "delegation",
      code: "DELEGATION_EXPIRED",
      message: `Delegation ${row.job_id} expired after ${safeTtlHours}h without a reply`,
      hint: "Open the target chat client and say 'shimshimma' (or enable a periodic check).",
      job_id: row.job_id,
    });
  }

  const parentIds = Array.from(
    new Set(rows.map((r) => r.parent_job_id).filter((id): id is string => Boolean(id))),
  );
  for (const pid of parentIds) {
    await rollupFanoutParent(pid, tenantId).catch((err) => {
      logWarn("delegation.parent_rollup_failed", { parent_job_id: pid, error: err });
    });
  }
  return {
    expired_count: rows.length,
    expired_job_ids: rows.map((r) => r.job_id),
  };
}

export async function approveHeldJob(args: {
  tenantId?: string;
  jobId: string;
  approvedBy: string;
  note?: string;
}): Promise<{ ok: boolean; state: string; summary: string }> {
  const tenantId = args.tenantId ?? "default";
  const { rows: jobRows } = await pool.query<{
    job_id: string;
    request_id: string | null;
    idempotency_key: string;
    client_id: string;
    namespace: string;
    shim_version_id: string;
    task_name: string;
    runtime: string;
    ai_policy: string;
    state: string;
    input_json: { inputs?: Array<{ name: string; mode: string; value?: unknown }> };
  }>(
    `SELECT job_id, request_id, idempotency_key, client_id, namespace,
            shim_version_id, task_name, runtime, ai_policy, state, input_json
     FROM public.jobs
     WHERE job_id = $1 AND tenant_id = $2`,
    [args.jobId, tenantId],
  );
  const job = jobRows[0];
  if (!job) {
    return { ok: false, state: "not_found", summary: `Job '${args.jobId}' not found.` };
  }
  if (job.state !== "held") {
    return {
      ok: false,
      state: job.state,
      summary: `Job '${args.jobId}' is in state '${job.state}', expected 'held'.`,
    };
  }

  const { rows: shimRows } = await pool.query<{
    shim_version_id: string;
    shim_name: string;
    ai_policy: string;
    manifest_json: ShimManifestShape;
    readiness_status: string | null;
  }>(
    `SELECT shim_version_id, shim_name, ai_policy, manifest_json, readiness_status
     FROM public.shim_versions
     WHERE shim_version_id = $1 AND tenant_id = $2 AND status = 'published'`,
    [job.shim_version_id, tenantId],
  );
  const shim = shimRows[0];
  if (!shim) {
    return { ok: false, state: "held", summary: `Published shim '${job.shim_version_id}' not found.` };
  }

  const claimed = await pool.query(
    `UPDATE public.jobs SET state = 'running', updated_at = now()
     WHERE job_id = $1 AND tenant_id = $2 AND state = 'held'`,
    [job.job_id, tenantId],
  );
  if ((claimed.rowCount ?? 0) === 0) {
    return { ok: false, state: "running", summary: `Job '${args.jobId}' was already acted on.` };
  }

  const execJobId = `job_${ulid()}`;
  const execIdempKey = `${job.idempotency_key}:approved:${execJobId}`;
  const rawInputs = Array.isArray(job.input_json?.inputs) ? job.input_json.inputs : [];
  const reqId = job.request_id || `req_${ulid()}`;
  let httpStatus = 500;
  let responseBody: Record<string, unknown> = {};

  if (job.runtime === "aws_bridge") {
    const res = await executeBuiltInShim({
      tenantId,
      clientId: job.client_id,
      namespace: job.namespace,
      requestId: reqId,
      idempotencyKey: execIdempKey,
      operation: "submit_job",
      jobId: execJobId,
      shimVersionId: shim.shim_version_id,
      shimName: shim.shim_name,
      taskName: job.task_name,
      aiPolicy: shim.ai_policy,
      manifest: shim.manifest_json ?? {},
      rawInputs,
      inputRecord: job.input_json,
    });
    httpStatus = res.httpStatus;
    responseBody = res.responseBody;
  } else if (job.runtime === "client_shim") {
    const res = await handleClientShimSubmit({
      tenantId,
      clientId: job.client_id,
      namespace: job.namespace,
      requestId: reqId,
      idempotencyKey: execIdempKey,
      operation: "submit_job",
      jobId: execJobId,
      shimVersionId: shim.shim_version_id,
      taskName: job.task_name,
      aiPolicy: shim.ai_policy,
      manifest: shim.manifest_json ?? {},
      rawInputs,
      inputRecord: job.input_json,
    });
    httpStatus = res.httpStatus;
    responseBody = res.responseBody;
  } else {
    const bundleRes = await pool.query<{ entrypoint: string; source_code: string }>(
      `SELECT entrypoint, source_code FROM public.shim_bundles
       WHERE shim_version_id = $1 AND tenant_id = $2 LIMIT 1`,
      [shim.shim_version_id, tenantId],
    );
    const bundle = bundleRes.rows[0];
    if (!bundle || !isJsShimEntrypoint(bundle.entrypoint)) {
      const msg = "Unsupported runtime for approved job (no JS/MJS bundle).";
      await pool.query(
        `UPDATE public.jobs SET state = 'failed', result_json = $2::jsonb, updated_at = now()
         WHERE job_id = $1`,
        [job.job_id, JSON.stringify({ summary: msg, error_message: msg, approved_by: args.approvedBy })],
      );
      return { ok: false, state: "failed", summary: msg };
    }
    const res = await executeDynamicJsShim({
      tenantId,
      clientId: job.client_id,
      namespace: job.namespace,
      requestId: reqId,
      idempotencyKey: execIdempKey,
      operation: "submit_job",
      jobId: execJobId,
      shimVersionId: shim.shim_version_id,
      taskName: job.task_name,
      aiPolicy: shim.ai_policy,
      manifest: shim.manifest_json ?? {},
      readinessStatus: shim.readiness_status,
      entrypoint: bundle.entrypoint,
      sourceCode: bundle.source_code,
      rawInputs,
      inputRecord: job.input_json,
    });
    httpStatus = res.httpStatus;
    responseBody = res.responseBody;
  }

  const jobObj = isPlainRecord(responseBody.job) ? responseBody.job : {};
  const finalState =
    typeof jobObj.state === "string"
      ? jobObj.state
      : httpStatus < 400
        ? "succeeded"
        : "failed";
  const summary =
    typeof jobObj.summary === "string"
      ? `Approved by ${args.approvedBy}: ${jobObj.summary}`
      : `Approved by ${args.approvedBy} (${finalState})`;

  await pool.query(
    `UPDATE public.jobs
     SET state = $2,
         result_json = $3::jsonb,
         updated_at = now()
     WHERE job_id = $1`,
    [
      job.job_id,
      finalState,
      JSON.stringify({
        summary,
        approved_by: args.approvedBy,
        ...(args.note ? { approval_note: args.note } : {}),
        executed_job_id: execJobId,
        ...(typeof jobObj.artifact_id === "string" ? { artifact_id: jobObj.artifact_id } : {}),
        ...(typeof jobObj.download_url === "string" ? { download_url: jobObj.download_url } : {}),
        ...(typeof jobObj.error_message === "string" ? { error_message: jobObj.error_message } : {}),
      }),
    ],
  );

  return { ok: httpStatus < 400, state: finalState, summary };
}

export async function rejectHeldJob(args: {
  tenantId?: string;
  jobId: string;
  rejectedBy: string;
  reason?: string;
}): Promise<{ ok: boolean; state: string; summary: string }> {
  const tenantId = args.tenantId ?? "default";
  const reason = args.reason?.trim() || "Rejected by operator";
  const summary = `Rejected by ${args.rejectedBy}: ${reason}`.slice(0, 240);
  const { rows } = await pool.query<{
    job_id: string;
    client_id: string;
    request_id: string | null;
  }>(
    `UPDATE public.jobs
     SET state = 'failed',
         result_json = $3::jsonb,
         updated_at = now()
     WHERE job_id = $1 AND tenant_id = $2 AND state = 'held'
     RETURNING job_id, client_id, request_id`,
    [
      args.jobId,
      tenantId,
      JSON.stringify({
        summary,
        outcome: "rejected",
        rejected_by: args.rejectedBy,
        error_message: reason,
      }),
    ],
  );
  const row = rows[0];
  if (!row) {
    return {
      ok: false,
      state: "not_found",
      summary: `Held job '${args.jobId}' not found or already resolved.`,
    };
  }
  return { ok: true, state: "failed", summary };
}
