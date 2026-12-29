"use server";

import {
  loadLabShimsFromDisk,
  runLabShimFromDisk,
  type LabRunResult,
  type LabShimEntry,
} from "@/aistudio/lab";
import { isShimLabMode } from "@/core/app-config";

export async function reloadLabShimsAction(): Promise<{
  ok: boolean;
  shims: LabShimEntry[];
  error?: string;
}> {
  if (!isShimLabMode()) {
    return { ok: false, shims: [], error: "Shim Lab mode is disabled." };
  }
  try {
    const shims = await loadLabShimsFromDisk();
    return { ok: true, shims };
  } catch (err) {
    return {
      ok: false,
      shims: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runLabShimAction(input: {
  slug: string;
  task: string;
  paramsJson: string;
}): Promise<{
  ok: boolean;
  result?: LabRunResult;
  shims?: LabShimEntry[];
  error?: string;
}> {
  if (!isShimLabMode()) {
    return { ok: false, error: "Shim Lab mode is disabled." };
  }

  let params: Record<string, unknown> = {};
  const trimmed = input.paramsJson.trim();
  if (trimmed) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        ok: false,
        error: `Invalid JSON params: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Params JSON must be an object (e.g. {\"text\": \"hello\"})." };
    }
    params = parsed as Record<string, unknown>;
  }

  try {
    const [result, shims] = await Promise.all([
      runLabShimFromDisk({
        slug: input.slug,
        task: input.task,
        params,
      }),
      loadLabShimsFromDisk(),
    ]);
    return { ok: result.ok, result, shims, ...(result.error ? { error: result.error } : {}) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
