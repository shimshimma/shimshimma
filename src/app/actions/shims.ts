"use server";

import crypto from "node:crypto";
import { revalidatePath } from "next/cache";
import { ulid } from "ulid";
import { pool } from "@/aws/db";
import { logInfo } from "@/core/logger";
import { getWebTryBlockReason } from "@/core/ui-labels";
import { assertOperatorAuthorized } from "@/core/operator-auth";
import {
  republishShimVersion,
  uninstallShimVersion,
  unpublishShimVersion,
} from "@/runtime/lifecycle";
import { executeDynamicJsShim, runDirectBuiltInTask } from "@/runtime/runtime";
import type { PersistedArtifact, ShimManifestShape } from "@/runtime/types";
import { authorizeAction, type ActionResult } from "./shared";

export interface ShimQuickRunOutput {
  name?: string;
  mimeType?: string;
  downloadUrl: string;
  inlineUrl?: string;
}

export interface ShimQuickRunResult {
  ok: boolean;
  message: string;
  jobId?: string;
  errorHint?: string;
  outputJson?: string;
  downloadUrl?: string;
  inlineUrl?: string;
  mimeType?: string;
  outputs?: ShimQuickRunOutput[];
}

function extractQuickRunOutputs(raw: unknown): ShimQuickRunOutput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list: ShimQuickRunOutput[] = [];
  for (const item of raw) {
    const art = item as PersistedArtifact | undefined;
    if (art && typeof art.download_url === "string" && art.download_url) {
      list.push({
        name: typeof art.name === "string" ? art.name : undefined,
        mimeType: typeof art.mime_type === "string" ? art.mime_type : undefined,
        downloadUrl: art.download_url,
        inlineUrl: typeof art.inline_url === "string" ? art.inline_url : undefined,
      });
    }
  }
  return list.length > 0 ? list : undefined;
}

export async function unpublishShimAction(input: {
  shimVersionId: string;
  reason?: string;
}): Promise<ActionResult> {
  try {
    await assertOperatorAuthorized();
    const result = await unpublishShimVersion({
      tenantId: "default",
      shimVersionId: input.shimVersionId,
      actor: "amplify_ui",
      reason: input.reason?.trim() || undefined,
    });
    revalidatePath("/");
    logInfo("admin.shim.mutated", {
      component: "admin.shims",
      action: "unpublish",
      shim: result.shim_version_id,
      revision: result.revision,
    });
    return {
      ok: true,
      message: `Unpublished ${result.shim_version_id} (rev ${result.revision}). Bundle & revision history preserved.`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "Failed to unpublish shim.",
    };
  }
}

export async function republishShimAction(input: {
  shimVersionId: string;
  targetRevision?: number;
  reason?: string;
}): Promise<ActionResult> {
  try {
    await assertOperatorAuthorized();
    const result = await republishShimVersion({
      tenantId: "default",
      shimVersionId: input.shimVersionId,
      actor: "amplify_ui",
      targetRevision: input.targetRevision,
      reason: input.reason?.trim() || undefined,
    });
    revalidatePath("/");
    logInfo("admin.shim.mutated", {
      component: "admin.shims",
      action: input.targetRevision !== undefined ? "rollback" : "republish",
      shim: result.shim_version_id,
      revision: result.revision,
      ...(input.targetRevision !== undefined ? { target_revision: input.targetRevision } : {}),
    });
    return {
      ok: true,
      message:
        input.targetRevision !== undefined
          ? `Rolled back ${result.shim_version_id} to rev ${input.targetRevision} (now rev ${result.revision}).`
          : `Republished ${result.shim_version_id} (rev ${result.revision}).`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "Failed to republish shim.",
    };
  }
}

export async function uninstallShimAction(input: {
  shimVersionId: string;
  purgeBundle?: boolean;
  reason?: string;
}): Promise<ActionResult> {
  try {
    await assertOperatorAuthorized();
    const result = await uninstallShimVersion({
      tenantId: "default",
      shimVersionId: input.shimVersionId,
      actor: "amplify_ui",
      purgeBundle: Boolean(input.purgeBundle),
      reason: input.reason?.trim() || undefined,
    });
    revalidatePath("/");
    logInfo("admin.shim.mutated", {
      component: "admin.shims",
      action: "uninstall",
      shim: result.shim_version_id,
      revision: result.revision,
      bundle_purged: result.bundle_purged,
    });
    return {
      ok: true,
      message: `Revoked ${result.shim_version_id} (rev ${result.revision})${result.bundle_purged ? ", bundle purged" : ""}.`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "Failed to revoke shim.",
    };
  }
}

export async function runShimTaskAction(input: {
  shimVersionId: string;
  taskName: string;
  inputsJson: string;
}): Promise<ShimQuickRunResult> {
  return authorizeAction("Tool run failed.", async () => {
    let parsedInputs: Record<string, unknown> = {};
    if (input.inputsJson.trim()) {
      const parsed = JSON.parse(input.inputsJson) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, message: "Inputs must be a JSON object." };
      }
      parsedInputs = parsed as Record<string, unknown>;
    }

    const { rows } = await pool.query<{
      shim_version_id: string;
      shim_name: string;
      version: string;
      ai_policy: string;
      manifest_json: ShimManifestShape;
      readiness_status: string | null;
      entrypoint: string | null;
      source_code: string | null;
    }>(
      `SELECT sv.shim_version_id, sv.shim_name, sv.version, sv.ai_policy, sv.manifest_json,
              sv.readiness_status, sb.entrypoint, sb.source_code
       FROM public.shim_versions sv
       LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
       WHERE sv.shim_version_id = $1 AND sv.tenant_id = 'default'
       LIMIT 1`,
      [input.shimVersionId.trim()],
    );
    const row = rows[0];
    if (!row) {
      return { ok: false, message: `Tool not found: ${input.shimVersionId}` };
    }

    const runtime = row.manifest_json?.runtime ?? "aws_bridge";
    const tryBlockReason = getWebTryBlockReason(
      {
        runtime,
        ai_policy: row.ai_policy,
        readiness_status: row.readiness_status,
        tasks: Array.isArray(row.manifest_json?.tasks) ? row.manifest_json.tasks : [],
      },
      input.taskName,
    );
    if (tryBlockReason) {
      return { ok: false, message: tryBlockReason };
    }
    if (runtime === "amplify_js") {
      if (!row.entrypoint || !row.source_code) {
        return { ok: false, message: "Custom tool code is missing." };
      }
      const rawInputs = Object.entries(parsedInputs).map(([name, value]) => ({
        name,
        mode: "inline" as const,
        value,
      }));
      const exec = await executeDynamicJsShim({
        tenantId: "default",
        clientId: "amplify_ui",
        namespace: "demo",
        requestId: `req_${ulid()}`,
        idempotencyKey: crypto.randomUUID(),
        operation: "direct_action",
        jobId: `job_${ulid()}`,
        shimVersionId: row.shim_version_id,
        taskName: input.taskName,
        aiPolicy: row.ai_policy,
        manifest: row.manifest_json ?? {},
        readinessStatus: row.readiness_status,
        entrypoint: row.entrypoint,
        sourceCode: row.source_code,
        rawInputs,
      });
      revalidatePath("/");
      const ok = exec.httpStatus < 400 && exec.responseBody.status === "ok";
      const jr = exec.jobResult;
      const firstOut = Array.isArray(jr.outputs) ? (jr.outputs[0] as PersistedArtifact | undefined) : undefined;
      return {
        ok,
        message:
          typeof jr.summary === "string"
            ? jr.summary
            : typeof exec.responseBody.error === "string"
              ? exec.responseBody.error
              : ok
                ? "Finished."
                : "Failed.",
        errorHint: typeof jr.error_hint === "string" ? jr.error_hint : undefined,
        jobId:
          exec.responseBody.job && typeof exec.responseBody.job === "object"
            ? String((exec.responseBody.job as Record<string, unknown>).job_id ?? "")
            : undefined,
        outputJson: JSON.stringify(jr, null, 2).slice(0, 6000),
        downloadUrl: firstOut?.download_url ?? (typeof jr.download_url === "string" ? jr.download_url : undefined),
        inlineUrl: firstOut?.inline_url ?? (typeof jr.inline_url === "string" ? jr.inline_url : undefined),
        mimeType: firstOut?.mime_type,
        outputs: extractQuickRunOutputs(jr.outputs),
      };
    }

    if (runtime !== "aws_bridge") {
      return {
        ok: false,
        message: "Use the Home composer to hand off tasks to another connected chat.",
      };
    }

    const res = await runDirectBuiltInTask({
      shimName: row.shim_name,
      version: row.version,
      taskName: input.taskName,
      inputs: parsedInputs,
    });
    revalidatePath("/");
    const jr = res.jobResult;
    const firstOut = Array.isArray(jr.outputs) ? (jr.outputs[0] as PersistedArtifact | undefined) : undefined;
    const downloadUrl =
      typeof jr.download_url === "string" ? jr.download_url : firstOut?.download_url;
    const inlineUrl =
      typeof jr.inline_url === "string"
        ? jr.inline_url
        : firstOut?.inline_url ?? (downloadUrl ? `${downloadUrl}?inline=1` : undefined);
    const mimeType =
      typeof jr.content_type === "string"
        ? jr.content_type
        : typeof jr.mime_type === "string"
          ? jr.mime_type
          : firstOut?.mime_type;

    return {
      ok: res.ok,
      jobId: res.jobId,
      message: res.ok ? res.summary : (res.error ?? res.summary),
      errorHint: typeof jr.error_hint === "string" ? jr.error_hint : undefined,
      outputJson: JSON.stringify(jr, null, 2).slice(0, 6000),
      downloadUrl,
      inlineUrl,
      mimeType,
      outputs: extractQuickRunOutputs(jr.outputs),
    };
  });
}

