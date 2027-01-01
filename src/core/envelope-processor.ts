// lib/envelope-processor.ts
// Pure in-process handler for protocol_version "1.0" envelopes submitted via
// MCP or in-app server actions (`submit_job` and `complete_delegation`).
// All built-in (aws_bridge) and dynamic (amplify_js) shim executions delegate
// to the unified runtime layer in @/runtime/.
import crypto from "node:crypto";
import { ulid } from "ulid";
import {
  canClientSubmitJobs,
  resolveClientRolePolicy,
} from "@/core/client-roles";
import { pool } from "@/aws/db";
import { hydrateAppSecretsCache } from "@/core/secrets-store";
import { isJsShimEntrypoint } from "@/runtime/js-runner";
import { isPythonShimEntrypoint } from "@/runtime/python-runner";
import type { IocRoutingConfig } from "@/runtime/ioc-mailbox-proxy";
import {
  handleClientShimSubmit,
  handleCompleteDelegation,
} from "@/core/delegation";
import {
  buildEnvelopeRepairExample,
  normalizeIncomingEnvelope,
} from "@/core/envelope-normalizer";
import { recordSystemError } from "@/core/error-log";
import { logWarn } from "@/core/logger";
import { listBuiltInShimNames } from "@/runtime/registry";
import {
  executeBuiltInShim,
  executeDynamicJsShim,
  executeDynamicPythonShim,
} from "@/runtime/runtime";
import type { ShimManifestShape } from "@/runtime/types";
import {
  CompleteDelegationPayload,
  InboxEnvelope,
  SubmitJobPayload,
} from "@/core/zod-schemas";

async function storeIdempotency(
  tenantId: string,
  idempotencyKey: string,
  operation: string,
  requestHash: string,
  responseJson: Record<string, unknown>,
) {
  await pool.query(
    `INSERT INTO public.idempotency_responses (tenant_id, idempotency_key, operation, request_hash, response_json)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
    [tenantId, idempotencyKey, operation, requestHash, JSON.stringify(responseJson)],
  );
}

const NextResponse = {
  json(body: Record<string, unknown>, init?: { status?: number }) {
    return {
      httpStatus: init?.status ?? 200,
      responseBody: body,
    };
  },
};

export async function processEnvelope(args: {
  await hydrateAppSecretsCache(args.tenantId ?? 'default');
  tenantId?: string;
  clientId: string;
  envelope: unknown;
  jobIdOverride?: string;
  aiMode?: "api" | "custom_ai";
  aiAnswers?: string[];
  aiRunId?: string;
  routing?: IocRoutingConfig;
}): Promise<{ httpStatus: number; responseBody: Record<string, unknown> }> {
  const principal = { tenantId: args.tenantId ?? "default" };
  const clientId = args.clientId || "gemini";
  try {
    const { normalized, repairsApplied } = normalizeIncomingEnvelope(args.envelope);
    let candidate = normalized;

    // Auto-default omitted payload.version to the latest published version of that shim
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const envObj = candidate as Record<string, unknown>;
      const op = envObj.operation;
      if (
        op === "submit_job" &&
        envObj.payload &&
        typeof envObj.payload === "object" &&
        !Array.isArray(envObj.payload)
      ) {
        const payloadObj = envObj.payload as Record<string, unknown>;
        const targetShim =
          typeof payloadObj.shim === "string" && payloadObj.shim.trim()
            ? payloadObj.shim.trim()
            : "";
        if (targetShim && (!payloadObj.version || typeof payloadObj.version !== "string")) {
          const vRes = await pool
            .query<{ version: string }>(
              `SELECT version FROM public.shim_versions
               WHERE tenant_id = $1 AND shim_name = $2 AND status = 'published'
               ORDER BY published_at DESC NULLS LAST, version DESC
               LIMIT 1`,
              [principal.tenantId, targetShim],
            )
            .catch(() => ({ rows: [] as Array<{ version: string }> }));
          const latestVersion = vRes.rows[0]?.version;
          if (latestVersion) {
            candidate = {
              ...envObj,
              payload: { ...payloadObj, version: latestVersion },
            };
            repairsApplied.push(`defaulted version to '${latestVersion}'`);
          }
        }
      }
    }

    const envParsed = InboxEnvelope.safeParse(candidate);
    if (!envParsed.success) {
      const rawOp =
        candidate && typeof candidate === "object" && "operation" in candidate && typeof candidate.operation === "string"
          ? candidate.operation
          : undefined;
      return {
        httpStatus: 400,
        responseBody: {
          status: "rejected",
          error: "INVALID_ENVELOPE",
          repair_hint: {
            field_path: envParsed.error.issues[0]?.path.join(".") ?? "",
            message: envParsed.error.issues[0]?.message ?? "Envelope failed schema validation",
          },
          example_envelope: buildEnvelopeRepairExample(rawOp),
        },
      };
    }

    if (repairsApplied.length > 0) {
      logWarn("envelope.auto_normalized", {
        client_id: clientId,
        request_id: envParsed.data.request_id,
        repairs: repairsApplied,
      });
    }

    const env = envParsed.data;
    const requestHash = crypto.createHash("sha256").update(JSON.stringify(env)).digest("hex");

    // Check idempotency cache
    const replay = await pool.query<{ response_json: Record<string, unknown> }>(
      `SELECT response_json FROM public.idempotency_responses
       WHERE tenant_id = $1 AND idempotency_key = $2`,
      [principal.tenantId, env.idempotency_key],
    );
    if (replay.rows[0]) {
      return {
        httpStatus: 200,
        responseBody: {
          ...replay.rows[0].response_json,
          idempotent_replay: true,
        },
      };
    }

    let responseBody: Record<string, unknown>;
    let httpStatus = 200;

    if (env.operation === "submit_job") {
      if (clientId && clientId !== "amplify_ui") {
        const { rows: requesterRows } = await pool.query<{
          verified_capabilities: string[] | null;
          probe_results_json: Record<string, unknown> | null;
        }>(
          `SELECT verified_capabilities, probe_results_json
           FROM public.client_profiles WHERE tenant_id = $1 AND client_id = $2`,
          [principal.tenantId, clientId],
        );
        if (requesterRows[0]) {
          const rp = requesterRows[0];
          const policy = resolveClientRolePolicy({
            role: rp.probe_results_json?.role,
            accepts_delegations: rp.probe_results_json?.accepts_delegations,
            can_request: rp.probe_results_json?.can_request,
            accepted_action_types: rp.probe_results_json?.accepted_action_types,
            capabilities: rp.verified_capabilities ?? [],
          });
          const canReq = canClientSubmitJobs(policy);
          if (!canReq.ok) {
            return NextResponse.json(
              {
                status: "rejected",
                error_code: canReq.code,
                error: canReq.reason,
                error_hint: canReq.hint,
              },
              { status: 403 },
            );
          }
        }
      }
      const p = SubmitJobPayload.safeParse(env.payload);
      if (!p.success) {
        return NextResponse.json(
          { status: "rejected", error: p.error.issues[0]?.message ?? "invalid submit_job payload" },
          { status: 400 },
        );
      }
      const shimName = p.data.shim;
      const shimVersionId = `${shimName}@${p.data.version}`;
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
        [shimVersionId, principal.tenantId],
      );
      const shim = shimRows[0];
      if (!shim) {
        return NextResponse.json(
          { status: "error", error: `Published shim not found: ${shimVersionId}` },
          { status: 404 },
        );
      }

      const manifest = shim.manifest_json ?? {};
      const runtime = manifest.runtime ?? "amplify_js";
      const aiPolicy = manifest.ai_policy ?? shim.ai_policy;
      const effectiveApproval = manifest.approval_rule ?? "auto";

      const jobId =
        args.jobIdOverride && /^job_[0-9A-Za-z]+$/.test(args.jobIdOverride)
          ? args.jobIdOverride
          : `job_${ulid()}`;
      const attestation =
        runtime === "client_shim" ? "client_delegated" : "bridge_verified";

      if (effectiveApproval === "operator_required") {
        await pool.query(
          `INSERT INTO public.jobs
             (job_id, tenant_id, request_id, idempotency_key, client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json, result_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'held', $12::jsonb, $13::jsonb)`,
          [
            jobId,
            principal.tenantId,
            env.request_id,
            env.idempotency_key,
            clientId,
            env.namespace,
            shim.shim_version_id,
            p.data.task,
            runtime,
            aiPolicy,
            attestation,
            JSON.stringify(p.data),
            JSON.stringify({ summary: "Held pending operator approval" }),
          ],
        );
        responseBody = {
          status: "ok",
          request_id: env.request_id,
          operation: env.operation,
          job: { job_id: jobId, state: "held", summary: "Held pending operator approval" },
        };
      } else if (runtime === "aws_bridge") {
        const execRes = await executeBuiltInShim({
          tenantId: principal.tenantId,
          clientId,
          namespace: env.namespace,
          requestId: env.request_id,
          idempotencyKey: env.idempotency_key,
          operation: env.operation,
          jobId,
          shimVersionId: shim.shim_version_id,
          shimName: shim.shim_name,
          taskName: p.data.task,
          aiPolicy,
          manifest,
          rawInputs: p.data.inputs,
          inputRecord: p.data as Record<string, unknown>,
          aiMode: args.aiMode,
          aiAnswers: args.aiAnswers,
          aiRunId: args.aiRunId,
        });
        httpStatus = execRes.httpStatus;
        responseBody = execRes.responseBody;
      } else if (runtime === "client_shim") {
        const res = await handleClientShimSubmit({
          tenantId: principal.tenantId,
          clientId,
          namespace: env.namespace,
          requestId: env.request_id,
          idempotencyKey: env.idempotency_key,
          operation: env.operation,
          jobId,
          shimVersionId: shim.shim_version_id,
          taskName: p.data.task,
          aiPolicy,
          manifest,
          rawInputs: p.data.inputs,
          inputRecord: p.data as Record<string, unknown>,
        });
        if (res.httpStatus >= 400) {
          return NextResponse.json(res.responseBody, { status: res.httpStatus });
        }
        httpStatus = res.httpStatus;
        responseBody = res.responseBody;
      } else {
        // Execute dynamic JS/MJS shims natively inside Amplify (no external worker!)
        const bundleRes = await pool.query<{
          entrypoint: string;
          source_code: string;
        }>(
          `SELECT entrypoint, source_code
           FROM public.shim_bundles
           WHERE shim_version_id = $1 AND tenant_id = $2
           LIMIT 1`,
          [shim.shim_version_id, principal.tenantId],
        );
        const bundle = bundleRes.rows[0];

        if (bundle && (runtime === "python_venv" || isPythonShimEntrypoint(bundle.entrypoint))) {
          const execRes = await executeDynamicPythonShim({
            tenantId: principal.tenantId,
            clientId,
            namespace: env.namespace,
            requestId: env.request_id,
            idempotencyKey: env.idempotency_key,
            operation: env.operation,
            jobId,
            shimVersionId: shim.shim_version_id,
            taskName: p.data.task,
            aiPolicy,
            manifest,
            readinessStatus: shim.readiness_status,
            entrypoint: bundle.entrypoint,
            sourceCode: bundle.source_code,
            rawInputs: p.data.inputs,
            inputRecord: p.data as Record<string, unknown>,
            aiMode: args.aiMode,
            aiAnswers: args.aiAnswers,
            aiRunId: args.aiRunId,
            routing: args.routing,
          });
          httpStatus = execRes.httpStatus;
          responseBody = execRes.responseBody;
        } else if (bundle && isJsShimEntrypoint(bundle.entrypoint)) {
          const execRes = await executeDynamicJsShim({
            tenantId: principal.tenantId,
            clientId,
            namespace: env.namespace,
            requestId: env.request_id,
            idempotencyKey: env.idempotency_key,
            operation: env.operation,
            jobId,
            shimVersionId: shim.shim_version_id,
            taskName: p.data.task,
            aiPolicy,
            manifest,
            readinessStatus: shim.readiness_status,
            entrypoint: bundle.entrypoint,
            sourceCode: bundle.source_code,
            rawInputs: p.data.inputs,
            inputRecord: p.data as Record<string, unknown>,
            aiMode: args.aiMode,
            aiAnswers: args.aiAnswers,
            aiRunId: args.aiRunId,
          });
          httpStatus = execRes.httpStatus;
          responseBody = execRes.responseBody;
        } else {
          const builtins = listBuiltInShimNames().join(", ");
          const msg = `UNSUPPORTED_RUNTIME_IN_AMPLIFY: ShimShimma runs 100% self-contained inside AWS Amplify (Node.js) with no external worker. Use a built-in Amplify shim (${builtins}), a .js/.mjs dynamic shim, or client_shim delegation.`;
          await pool.query(
            `INSERT INTO public.jobs
               (job_id, tenant_id, request_id, idempotency_key, client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json, result_json)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'bridge_verified', 'failed', $11::jsonb, $12::jsonb)`,
            [
              jobId,
              principal.tenantId,
              env.request_id,
              env.idempotency_key,
              clientId,
              env.namespace,
              shim.shim_version_id,
              p.data.task,
              runtime,
              aiPolicy,
              JSON.stringify(p.data),
              JSON.stringify({ summary: msg.slice(0, 240), error_message: msg }),
            ],
          );
          httpStatus = 422;
          responseBody = {
            status: "rejected",
            request_id: env.request_id,
            operation: env.operation,
            error: msg,
            job: {
              job_id: jobId,
              state: "failed",
              runtime,
              summary: msg.slice(0, 240),
            },
          };
        }
      }
    } else if (env.operation === "complete_delegation") {
      const p = CompleteDelegationPayload.safeParse(env.payload);
      if (!p.success) {
        return NextResponse.json(
          { status: "rejected", error: p.error.issues[0]?.message ?? "invalid complete_delegation payload" },
          { status: 400 },
        );
      }

      const res = await handleCompleteDelegation({
        tenantId: principal.tenantId,
        clientId,
        requestId: env.request_id,
        operation: env.operation,
        payload: p.data,
      });
      if (res.httpStatus >= 400) {
        return NextResponse.json(res.responseBody, { status: res.httpStatus });
      }
      httpStatus = res.httpStatus;
      responseBody = res.responseBody;
    } else {
      return NextResponse.json(
        { status: "error", error: `Operation '${env.operation}' not implemented in ShimShimma envelope processor` },
        { status: 501 },
      );
    }

    if (responseBody.status === "rejected" && httpStatus >= 400) {
      recordSystemError({
        severity: "warn",
        category: "envelope",
        code: typeof responseBody.error_code === "string" ? responseBody.error_code : "ENVELOPE_REJECTED",
        message: typeof responseBody.error === "string" ? responseBody.error : "Request rejected",
        hint: typeof responseBody.error_hint === "string" ? responseBody.error_hint : undefined,
        request_id: env.request_id,
        client_id: clientId,
        http_status: httpStatus,
      });
    }

    await storeIdempotency(principal.tenantId, env.idempotency_key, env.operation, requestHash, responseBody);
    return { httpStatus, responseBody };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const maybeStatus =
      typeof err === "object" && err !== null && "httpStatus" in err && typeof err.httpStatus === "number"
        ? err.httpStatus
        : 500;
    recordSystemError({
      severity: "error",
      category: "envelope",
      code: "ENVELOPE_PROCESS_ERROR",
      message: msg,
      hint: "Inspect the request JSON shape and check server logs for details.",
      http_status: maybeStatus,
    });
    return {
      httpStatus: maybeStatus,
      responseBody: { status: "error", error: msg },
    };
  }
}
