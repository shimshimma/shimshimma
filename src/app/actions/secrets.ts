"use server";

import { revalidatePath } from "next/cache";
import {
  deleteAppSecret,
  listAppSecretStatuses,
  setAppSecret,
  type AppSecretStatus,
} from "@/core/secrets-store";
import { invalidateYouTubeTokenCache } from "@/runtime/engines/youtube";
import { authorizeAction, type ActionResult } from "./shared";

export interface SecretsActionResult extends ActionResult {
  statuses?: AppSecretStatus[];
}

export async function listAppSecretsAction(extraNames?: string[]): Promise<SecretsActionResult> {
  return authorizeAction("Failed to load secret statuses.", async () => {
    const statuses = await listAppSecretStatuses({ extraNames });
    return {
      ok: true,
      message: `Loaded ${statuses.length} key status(es).`,
      statuses,
    };
  });
}

export async function setAppSecretAction(input: {
  name: string;
  value: string;
}): Promise<SecretsActionResult> {
  return authorizeAction("Failed to save secret.", async () => {
    const name = String(input.name ?? "").trim().toUpperCase();
    const value = String(input.value ?? "").trim();
    if (!name) return { ok: false, message: "Secret name is required." };
    if (!value) return { ok: false, message: "Secret value is required." };

    await setAppSecret({ name, value, updatedBy: "operator" });
    if (name.startsWith("YOUTUBE_")) {
      invalidateYouTubeTokenCache();
    }
    revalidatePath("/");
    const statuses = await listAppSecretStatuses({ extraNames: [name] });
    return {
      ok: true,
      message: `Saved '${name}' securely (write-only). Value cannot be viewed again, only replaced or cleared.`,
      statuses,
    };
  });
}

export async function deleteAppSecretAction(input: {
  name: string;
}): Promise<SecretsActionResult> {
  return authorizeAction("Failed to clear secret.", async () => {
    const name = String(input.name ?? "").trim().toUpperCase();
    if (!name) return { ok: false, message: "Secret name is required." };

    const status = await deleteAppSecret({ name, updatedBy: "operator" });
    if (name.startsWith("YOUTUBE_")) {
      invalidateYouTubeTokenCache();
    }
    revalidatePath("/");
    const statuses = await listAppSecretStatuses();
    return {
      ok: true,
      message:
        status.source === "env"
          ? `Cleared database override for '${name}'. Server environment variable is still active.`
          : `Cleared '${name}' from encrypted database storage.`,
      statuses,
    };
  });
}
