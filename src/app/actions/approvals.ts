"use server";

import { revalidatePath } from "next/cache";
import { approveHeldJob, rejectHeldJob } from "@/core/held-jobs";
import { logInfo } from "@/core/logger";
import { authorizeAction, type ActionResult } from "./shared";

export async function approveHeldJobAction(input: {
  jobId: string;
  note?: string;
}): Promise<ActionResult> {
  return authorizeAction("Failed to approve job.", async () => {
    const res = await approveHeldJob({
      tenantId: "default",
      jobId: input.jobId,
      approvedBy: "operator",
      note: input.note,
    });
    revalidatePath("/");
    logInfo("admin.job.approved", {
      component: "admin.approvals",
      job_id: input.jobId,
      state: res.state,
    });
    return { ok: res.ok, message: res.summary };
  });
}

export async function rejectHeldJobAction(input: {
  jobId: string;
  reason?: string;
}): Promise<ActionResult> {
  return authorizeAction("Failed to reject job.", async () => {
    const res = await rejectHeldJob({
      tenantId: "default",
      jobId: input.jobId,
      rejectedBy: "operator",
      reason: input.reason,
    });
    revalidatePath("/");
    logInfo("admin.job.rejected", {
      component: "admin.approvals",
      job_id: input.jobId,
      state: res.state,
    });
    return { ok: res.ok, message: res.summary };
  });
}
