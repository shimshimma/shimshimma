"use server";

import crypto from "node:crypto";
import { revalidatePath } from "next/cache";
import { ulid } from "ulid";
import { approveHeldJob, rejectHeldJob } from "@/core/delegation";
import { processEnvelope } from "@/core/envelope-processor";
import {
  isOperatorAuthConfigured,
  signArtifactDownloadToken,
} from "@/core/operator-auth";
import { authorizeAction, type ActionResult } from "./shared";

const JOB_ID_RE = /^job_[0-9A-Za-z_-]{6,64}$/;
const MAX_NOTE_LENGTH = 1_000;
const MAX_PROMPT_LENGTH = 32_000;

export async function approveHeldJobAction(input: {
  jobId: string;
  note?: string;
}): Promise<ActionResult> {
  return authorizeAction("Failed to approve held job.", async () => {
    const jobId = input.jobId.trim();
    if (!JOB_ID_RE.test(jobId)) {
      return { ok: false, message: "Invalid job ID." };
    }
    const note = input.note?.trim().slice(0, MAX_NOTE_LENGTH) || undefined;
    const res = await approveHeldJob({
      tenantId: "default",
      jobId,
      approvedBy: "amplify_ui",
      note,
    });
    revalidatePath("/");
    return { ok: res.ok, message: res.summary };
  });
}

export async function rejectHeldJobAction(input: {
  jobId: string;
  reason?: string;
}): Promise<ActionResult> {
  return authorizeAction("Failed to reject held job.", async () => {
    const jobId = input.jobId.trim();
    if (!JOB_ID_RE.test(jobId)) {
      return { ok: false, message: "Invalid job ID." };
    }
    const reason = input.reason?.trim().slice(0, MAX_NOTE_LENGTH) || undefined;
    const res = await rejectHeldJob({
      tenantId: "default",
      jobId,
      rejectedBy: "amplify_ui",
      reason,
    });
    revalidatePath("/");
    return { ok: res.ok, message: res.summary };
  });
}

export async function delegateTaskAction(input: {
  targetClientId: string;
  actionType: "prompt" | "skill" | "flow" | "tool";
  targetAction?: string;
  actionInputsJson?: string;
  prompt: string;
  namespace?: string;
}): Promise<ActionResult & { jobId?: string }> {
  return authorizeAction("Failed to send delegation.", async () => {
    const targetClientId = input.targetClientId.trim();
    const prompt = input.prompt.trim();
    if (!targetClientId || !prompt) {
      return { ok: false, message: "Target client ID and prompt are required." };
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      return { ok: false, message: `Prompt exceeds maximum length of ${MAX_PROMPT_LENGTH} characters.` };
    }
    let parsedInputs: Record<string, unknown> | undefined;
    if (input.actionInputsJson?.trim()) {
      const parsed = JSON.parse(input.actionInputsJson) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, message: "action_inputs must be a JSON object." };
      }
      parsedInputs = parsed as Record<string, unknown>;
    }
    const capability = input.actionType === "prompt" ? "text_prompt" : input.actionType;
    const inputs: Array<{ name: string; mode: "inline"; value: unknown }> = [
      { name: "target_client_id", mode: "inline", value: targetClientId },
      { name: "capability", mode: "inline", value: capability },
      { name: "action_type", mode: "inline", value: input.actionType },
      { name: "prompt", mode: "inline", value: prompt },
    ];
    if (input.targetAction?.trim()) {
      inputs.push({ name: "target_action", mode: "inline", value: input.targetAction.trim() });
    }
    if (parsedInputs) {
      inputs.push({ name: "action_inputs", mode: "inline", value: parsedInputs });
    }
    if (input.actionType !== "prompt") {
      inputs.push({ name: "execution_mode", mode: "inline", value: "passthrough" });
    }

    const reqId = `req_${ulid()}`;
    const res = await processEnvelope({
      tenantId: "default",
      clientId: "amplify_ui",
      envelope: {
        protocol_version: "1.0",
        message_type: "request",
        request_id: reqId,
        idempotency_key: crypto.randomUUID(),
        operation: "submit_job",
        namespace: input.namespace?.trim() || "demo",
        payload: {
          shim: "delegate",
          version: "1.0.0",
          task: "delegate_task",
          inputs,
        },
      },
    });
    revalidatePath("/");
    const jobObj =
      res.responseBody.job && typeof res.responseBody.job === "object"
        ? (res.responseBody.job as Record<string, unknown>)
        : null;
    if (res.httpStatus >= 400) {
      return {
        ok: false,
        message: typeof res.responseBody.error === "string" ? res.responseBody.error : "Delegation rejected.",
      };
    }
    const jobId = typeof jobObj?.job_id === "string" ? jobObj.job_id : undefined;
    return {
      ok: true,
      jobId,
      message: `Delegated ${jobId ?? reqId} → ${targetClientId} (${input.actionType}${input.targetAction?.trim() ? `:${input.targetAction.trim()}` : ""}).`,
    };
  });
}

export async function getSignedArtifactLinkAction(input: {
  artifactId: string;
}): Promise<{ ok: boolean; url?: string; message?: string }> {
  return authorizeAction("Failed to create download link.", async () => {
    const id = input.artifactId.trim();
    if (!/^art_[0-9A-Za-z_-]{6,64}$/.test(id)) {
      return { ok: false, message: "Invalid file ID." };
    }
    const basePath = `/api/artifacts/${id}/download`;
    if (!isOperatorAuthConfigured()) {
      return { ok: true, url: basePath };
    }
    const token = signArtifactDownloadToken(id, 3600);
    if (!token) {
      return { ok: true, url: basePath };
    }
    return {
      ok: true,
      url: `${basePath}?exp=${token.exp}&sig=${encodeURIComponent(token.sig)}`,
    };
  });
}
