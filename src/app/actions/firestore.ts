"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { restoreFirestoreSnapshotToAiStudioStore } from "@/aistudio/store";
import { isUsingAiStudioStore } from "@/aws/db";
import { invalidatePermissionsCache } from "@/mcp/permissions-store";
import { authorizeAction, type ActionResult } from "./shared";

const VALID_ROLES = ["anonymous", "viewer", "free", "paid", "protected", "admin"] as const;
const VALID_JOB_STATES = [
  "queued",
  "leased",
  "running",
  "held",
  "delegated",
  "succeeded",
  "failed",
  "expired",
] as const;

const RestoreSnapshotSchema = z.object({
  clients: z
    .array(
      z.object({
        clientId: z.string().trim().min(1).max(64),
        displayName: z.string().trim().min(1).max(100),
        role: z.enum(["consumer", "provider", "both"]),
        tier: z.enum(["free", "paid"]),
      }),
    )
    .max(50)
    .optional(),
  permissions: z
    .array(
      z.object({
        shimName: z.string().trim().min(1).max(80),
        accessClass: z.enum(["open", "protected", "disabled"]),
        minRole: z.enum(VALID_ROLES),
        paidMinRole: z.enum(VALID_ROLES),
        allowAnonymous: z.boolean(),
      }),
    )
    .max(50)
    .optional(),
  shims: z
    .array(
      z.object({
        shimVersionId: z.string().trim().min(1).max(128),
        shimName: z.string().trim().min(1).max(80),
        version: z.string().trim().min(1).max(32),
        status: z.enum(["published", "unpublished", "revoked"]),
        runtime: z.enum(["amplify_js", "aws_bridge", "client_shim"]),
        description: z.string().max(500).optional(),
        sourceCode: z.string().max(100_000).optional(),
      }),
    )
    .max(50)
    .optional(),
  runs: z
    .array(
      z.object({
        jobId: z.string().trim().min(1).max(128),
        shimVersionId: z.string().trim().min(1).max(128),
        taskName: z.string().trim().min(1).max(80),
        clientId: z.string().trim().min(1).max(64),
        targetClientId: z.string().trim().max(64).optional(),
        state: z.enum(VALID_JOB_STATES),
        summary: z.string().max(1000).optional(),
      }),
    )
    .max(50)
    .optional(),
});

export type RestoreSnapshotInput = z.infer<typeof RestoreSnapshotSchema>;

export async function restoreFromFirestoreSnapshotAction(
  input: unknown,
): Promise<ActionResult> {
  return authorizeAction("Could not restore workspace from Cloud Firestore.", async () => {
    if (!isUsingAiStudioStore()) {
      return {
        ok: false,
        message: "Cloud Firestore restore is only used in AI Studio mode without Postgres.",
      };
    }

    const parsed = RestoreSnapshotSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: "Invalid Cloud Firestore workspace snapshot format.",
      };
    }

    const restored = restoreFirestoreSnapshotToAiStudioStore(parsed.data);
    invalidatePermissionsCache("default");
    revalidatePath("/");

    const total = restored.clients + restored.permissions + restored.shims + restored.runs;
    return {
      ok: true,
      message:
        total > 0
          ? `Restored ${restored.shims} shims, ${restored.permissions} permissions, ${restored.clients} chats, and ${restored.runs} runs from Cloud Firestore.`
          : "No saved workspace changes found in Cloud Firestore yet.",
    };
  });
}
