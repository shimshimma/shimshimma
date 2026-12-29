import { assertOperatorAuthorized } from "@/core/operator-auth";
import type { ShimDeployStage } from "@/runtime/lifecycle";
import type { ShimReadinessReport } from "@/runtime/readiness";

export interface ActionResult {
  ok: boolean;
  message: string;
  missingSecrets?: string[];
  setupCommands?: string[];
  readiness?: ShimReadinessReport | null;
  deployStages?: ShimDeployStage[];
}

export async function authorizeAction<T extends { ok: boolean; message?: string }>(
  fallbackMessage: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    await assertOperatorAuthorized();
    return await fn();
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : fallbackMessage,
    } as T;
  }
}
