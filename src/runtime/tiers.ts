// lib/shim-tiers.ts
// Client-safe billing tier model separating Free and Paid enablement and
// independent 3-hour quota quarantine state for every ShimShimma tool.
// Zero Node/DB imports so Client Components (WorkshopPanel) can import directly.
import type { ShimQuarantineInfo, ShimTier, ShimTierState, ShimTiersMap } from "@/runtime/types";

export const OPENROUTER_FREE_MODEL_IDS = new Set([
  "deepseek/deepseek-chat-v3-0324:free",
  "google/gemma-3-27b-it:free",
  "meta-llama/llama-3.3-70b-instruct:free",
]);

const DUAL_TIER_SHIMS = new Set(["openrouter", "claymation", "bedrock"]);
const PAID_ONLY_SHIMS = new Set(["polly"]);
const FREE_ONLY_SHIMS = new Set([
  "amplify-knowledge-base",
  "delegate",
  "playwright",
  "youtube-upload",
]);

export function normalizeShimSlug(shimNameOrId: string): string {
  return shimNameOrId.split("@")[0]?.trim().toLowerCase() ?? "";
}

export function isOpenRouterFreeModelId(modelId: string): boolean {
  const clean = modelId.trim().toLowerCase();
  if (!clean) return false;
  if (clean.endsWith(":free")) return true;
  return OPENROUTER_FREE_MODEL_IDS.has(clean);
}

export function getSupportedTiersForShim(
  shimNameOrId: string,
  costClass?: string | null,
): { free: boolean; paid: boolean } {
  const base = normalizeShimSlug(shimNameOrId);
  if (DUAL_TIER_SHIMS.has(base)) return { free: true, paid: true };
  if (PAID_ONLY_SHIMS.has(base)) return { free: false, paid: true };
  if (FREE_ONLY_SHIMS.has(base)) return { free: true, paid: false };
  const cost = (costClass ?? "free").trim().toLowerCase();
  if (cost && cost !== "free") return { free: false, paid: true };
  return { free: true, paid: false };
}

export function resolveShimTaskTier(args: {
  shimName: string;
  taskName: string;
  inputs: Record<string, unknown>;
  costClass?: string | null;
  defaultOpenRouterModel?: string;
  paidEnabled?: boolean;
  paidQuarantined?: boolean;
}): ShimTier {
  const base = normalizeShimSlug(args.shimName);
  const task = args.taskName.trim().toLowerCase();
  const explicitTier =
    args.inputs.tier === "free" || args.inputs.tier === "paid" ? args.inputs.tier : null;

  if (base === "openrouter") {
    if (task === "list_models" || task === "key_status") return "free";
    if (explicitTier) return explicitTier;
    if (task === "ask_model") {
      const picked =
        (typeof args.inputs.model === "string" && args.inputs.model.trim()) ||
        (typeof args.inputs.model_id === "string" && args.inputs.model_id.trim()) ||
        args.defaultOpenRouterModel ||
        "openrouter/auto";
      return isOpenRouterFreeModelId(picked) ? "free" : "paid";
    }
    if (task === "compare_models") {
      const rawModels = Array.isArray(args.inputs.models)
        ? args.inputs.models
        : Array.isArray(args.inputs.model_ids)
          ? args.inputs.model_ids
          : [];
      const cleaned = rawModels
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim());
      if (cleaned.length > 0 && cleaned.every((m) => isOpenRouterFreeModelId(m))) {
        return "free";
      }
      return "paid";
    }
    return "paid";
  }

  if (base === "claymation") {
    if (task === "skill_guide" || task === "build_model") return "free";
    if (explicitTier) return explicitTier;
    const picked =
      typeof args.inputs.model === "string" && args.inputs.model.trim()
        ? args.inputs.model.trim()
        : "google/gemini-2.5-flash";
    return isOpenRouterFreeModelId(picked) ? "free" : "paid";
  }

  if (base === "bedrock") {
    return task === "list_models" ? "free" : "paid";
  }

  if (base === "polly") {
    return "paid";
  }

  const cost = (args.costClass ?? "free").trim().toLowerCase();
  return cost && cost !== "free" ? "paid" : "free";
}

function normalizeQuarantineInfo(
  raw: unknown,
  nowMs: number,
): { active: boolean; info: ShimQuarantineInfo | null } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { active: false, info: null };
  }
  const q = raw as Partial<ShimQuarantineInfo>;
  const untilRaw = typeof q.quarantine_until === "string" ? q.quarantine_until : "";
  const untilMs = Date.parse(untilRaw);
  if (!Number.isFinite(untilMs)) {
    return { active: false, info: null };
  }
  const remainingMs = untilMs - nowMs;
  const info: ShimQuarantineInfo = {
    quarantined_at:
      typeof q.quarantined_at === "string" ? q.quarantined_at : new Date(nowMs).toISOString(),
    quarantine_until: new Date(untilMs).toISOString(),
    reason: typeof q.reason === "string" ? q.reason : "Upstream quota or rate limit reached.",
    error_code: typeof q.error_code === "string" ? q.error_code : "QUOTA_EXCEEDED",
    trigger_task: typeof q.trigger_task === "string" ? q.trigger_task : "unknown",
    retry_after_sec: Math.max(0, Math.round(remainingMs / 1000)),
    strike_count:
      typeof q.strike_count === "number" && Number.isFinite(q.strike_count)
        ? Math.max(1, Math.floor(q.strike_count))
        : 1,
  };
  return { active: remainingMs > 0, info };
}

export function buildDefaultShimTiers(
  shimNameOrId: string,
  opts?: { costClass?: string | null; defaultPaidEnabled?: boolean },
): ShimTiersMap {
  const supported = getSupportedTiersForShim(shimNameOrId, opts?.costClass);
  const paidEnabled = opts?.defaultPaidEnabled ?? true;
  return {
    free: {
      supported: supported.free,
      enabled: supported.free,
      quarantined: false,
      quarantine: null,
    },
    paid: {
      supported: supported.paid,
      enabled: supported.paid ? paidEnabled : false,
      quarantined: false,
      quarantine: null,
    },
  };
}

function mergeStoredTier(
  base: ShimTierState,
  raw: unknown,
  nowMs: number,
): ShimTierState {
  if (!base.supported) {
    return { supported: false, enabled: false, quarantined: false, quarantine: null };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }
  const obj = raw as Partial<ShimTierState>;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : base.enabled;
  const parsedQ = obj.quarantined !== false ? normalizeQuarantineInfo(obj.quarantine, nowMs) : { active: false, info: null };
  return {
    supported: true,
    enabled,
    quarantined: parsedQ.active,
    quarantine: parsedQ.active ? parsedQ.info : null,
  };
}

export function parseShimTiers(
  shimNameOrId: string,
  readinessStatus: string | null | undefined,
  readinessReport: Record<string, unknown> | null | undefined,
  opts?: { costClass?: string | null; nowMs?: number; defaultPaidEnabled?: boolean },
): ShimTiersMap {
  const nowMs = opts?.nowMs ?? Date.now();
  const defaults = buildDefaultShimTiers(shimNameOrId, {
    costClass: opts?.costClass,
    defaultPaidEnabled: opts?.defaultPaidEnabled,
  });

  const rawTiers = readinessReport?.tiers;
  if (rawTiers && typeof rawTiers === "object" && !Array.isArray(rawTiers)) {
    const tObj = rawTiers as Record<string, unknown>;
    return {
      free: mergeStoredTier(defaults.free, tObj.free, nowMs),
      paid: mergeStoredTier(defaults.paid, tObj.paid, nowMs),
    };
  }

  // Legacy fallback: map top-level readiness_report_json.quarantine onto the
  // primary supported tier so existing quarantined rows migrate transparently.
  if (readinessStatus === "quarantined" && readinessReport?.quarantine) {
    const parsedQ = normalizeQuarantineInfo(readinessReport.quarantine, nowMs);
    if (parsedQ.active && parsedQ.info) {
      const targetTier: ShimTier =
        defaults.paid.supported && !defaults.free.supported ? "paid" : "free";
      return {
        ...defaults,
        [targetTier]: {
          ...defaults[targetTier],
          quarantined: true,
          quarantine: parsedQ.info,
        },
      };
    }
  }

  return defaults;
}

export function areAllEnabledTiersQuarantined(tiers: ShimTiersMap): boolean {
  const enabledList: ShimTierState[] = [];
  if (tiers.free.supported && tiers.free.enabled) enabledList.push(tiers.free);
  if (tiers.paid.supported && tiers.paid.enabled) enabledList.push(tiers.paid);
  return enabledList.length > 0 && enabledList.every((t) => t.quarantined);
}

export function summarizeTierLabel(tier: ShimTier): string {
  return tier === "paid" ? "Paid tier" : "Free tier";
}
