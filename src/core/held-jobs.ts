// src/core/held-jobs.ts
// Operator approval workflow for shims configured with approval_rule: 'operator_required'.
import { ulid } from "ulid";
import { pool } from "@/aws/db";
import { isJsShimEntrypoint } from "@/runtime/js-runner";
import { isPythonShimEntrypoint } from "@/runtime/python-runner";
import {
  executeBuiltInShim,
  executeDynamicJsShim,
  executeDynamicPythonShim,
} from "@/runtime/runtime";
import { getBuiltInShim } from "@/runtime/registry";
import type { ShimManifestShape } from "@/runtime/types";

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
  const runtime = shim.manifest_json?.runtime ?? job.runtime;

  try {
    let execRes: { httpStatus: number; jobResult: Record<string, unknown> };
    if (runtime === "aws_bridge" || getBuiltInShim(shim.shim_name)) {
      execRes = await executeBuiltInShim({
        tenantId,
        clientId: job.client_id,
        namespace: job.namespace,
        requestId: job.request_id ?? `req_${ulid()}`,
        idempotencyKey: execIdempKey,
        operation: "approve_held_job",
        jobId: execJobId,
        shimVersionId: shim.shim_version_id,
        shimName: shim.shim_name,
        taskName: job.task_name,
        aiPolicy: shim.ai_policy,
        manifest: shim.manifest_json,
        rawInputs,
        inputRecord: job.input_json as Record<string, unknown>,
      });
    } else {
      const bundleRes = await pool.query<{ entrypoint: string; source_code: string }>(
        `SELECT entrypoint, source_code FROM public.shim_bundles
         WHERE shim_version_id = $1 AND tenant_id = $2 LIMIT 1`,
        [shim.shim_version_id, tenantId],
      );
      const bundle = bundleRes.rows[0];
      if (!bundle) {
        throw new Error(`Missing code bundle for '${shim.shim_version_id}'.`);
      }
      if (runtime === "python_venv" || isPythonShimEntrypoint(bundle.entrypoint)) {
        execRes = await executeDynamicPythonShim({
          tenantId,
          clientId: job.client_id,
          namespace: job.namespace,
          requestId: job.request_id ?? `req_${ulid()}`,
          idempotencyKey: execIdempKey,
          operation: "approve_held_job",
          jobId: execJobId,
          shimVersionId: shim.shim_version_id,
          taskName: job.task_name,
          aiPolicy: shim.ai_policy,
          manifest: shim.manifest_json,
          readinessStatus: shim.readiness_status,
          entrypoint: bundle.entrypoint,
          sourceCode: bundle.source_code,
          rawInputs,
          inputRecord: job.input_json as Record<string, unknown>,
        });
      } else if (isJsShimEntrypoint(bundle.entrypoint)) {
        execRes = await executeDynamicJsShim({
          tenantId,
          clientId: job.client_id,
          namespace: job.namespace,
          requestId: job.request_id ?? `req_${ulid()}`,
          idempotencyKey: execIdempKey,
          operation: "approve_held_job",
          jobId: execJobId,
          shimVersionId: shim.shim_version_id,
          taskName: job.task_name,
          aiPolicy: shim.ai_policy,
          manifest: shim.manifest_json,
          readinessStatus: shim.readiness_status,
          entrypoint: bundle.entrypoint,
          sourceCode: bundle.source_code,
          rawInputs,
          inputRecord: job.input_json as Record<string, unknown>,
        });
      } else {
        throw new Error(`Unsupported runtime '${runtime}' for held job execution.`);
      }
    }

    const ok = execRes.httpStatus < 400;
    const finalState = ok ? "succeeded" : "failed";
    const summary =
      typeof execRes.jobResult.summary === "string"
        ? execRes.jobResult.summary
        : ok
          ? `Approved and executed by ${args.approvedBy}`
          : "Execution failed after approval";

    await pool.query(
      `UPDATE public.jobs
       SET state = $2, result_json = $3::jsonb, updated_at = now()
       WHERE job_id = $1 AND tenant_id = $4`,
      [
        job.job_id,
        finalState,
        JSON.stringify({
          ...execRes.jobResult,
          approved_by: args.approvedBy,
          executed_job_id: execJobId,
        }),
        tenantId,
      ],
    );
    return { ok, state: finalState, summary };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await pool.query(
      `UPDATE public.jobs
       SET state = 'failed', result_json = $2::jsonb, updated_at = now()
       WHERE job_id = $1 AND tenant_id = $3`,
      [job.job_id, JSON.stringify({ summary: msg.slice(0, 240), error_message: msg }), tenantId],
    );
    return { ok: false, state: "failed", summary: msg };
  }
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
