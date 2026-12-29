// lib/client-roles.ts
// Zero-dependency helpers defining granular client participation roles:
//   - "consumer": can submit jobs & request work, does NOT accept delegations
//   - "provider": accepts & executes delegated work, does NOT submit new jobs
//   - "both":     can both request work and accept delegated work

export type ClientRole = "consumer" | "provider" | "both";
export type ClientTier = "free" | "paid";
export type ClientActionType = "prompt" | "skill" | "flow" | "tool";

export interface ClientRolePolicy {
  role: ClientRole;
  accepts_delegations: boolean;
  can_request: boolean;
  /** Empty array means all action types are accepted when accepts_delegations is true. */
  accepted_action_types: ClientActionType[];
}

const VALID_ROLES = new Set<ClientRole>(["consumer", "provider", "both"]);
const VALID_TIERS = new Set<ClientTier>(["free", "paid"]);
const VALID_ACTION_TYPES = new Set<ClientActionType>(["prompt", "skill", "flow", "tool"]);

export function normalizeClientTier(raw: unknown): ClientTier | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase() as ClientTier;
  return VALID_TIERS.has(key) ? key : null;
}

export function inferClientTierFromId(clientId: string): ClientTier {
  const clean = clientId.trim();
  if (!clean) return "free";
  if (/(?:^|[-_])paid$/i.test(clean) || /^paid[-_]/i.test(clean)) {
    return "paid";
  }
  return "free";
}

export function resolveClientTier(input: {
  tier?: unknown;
  clientId?: string;
}): ClientTier {
  const explicit = normalizeClientTier(input.tier);
  if (explicit) return explicit;
  return inferClientTierFromId(input.clientId ?? "");
}

export function getBaseClientId(clientId: string): string {
  const clean = clientId.trim();
  if (!clean) return "";
  const withoutSuffix = clean.replace(/[-_]paid$/i, "");
  if (withoutSuffix !== clean && withoutSuffix.length > 0) {
    return withoutSuffix;
  }
  const withoutPrefix = clean.replace(/^paid[-_]/i, "");
  if (withoutPrefix !== clean && withoutPrefix.length > 0) {
    return withoutPrefix;
  }
  return clean;
}

export function buildTieredClientId(clientId: string, tier: ClientTier): string {
  const base = getBaseClientId(clientId);
  if (!base) return "";
  return tier === "paid" ? `${base}-paid` : base;
}

export function friendlyClientTierLabel(tier: ClientTier): string {
  return tier === "paid" ? "Paid" : "Free";
}

export function canClientAccessShimTier(input: {
  clientId: string;
  clientTier: ClientTier;
  shimTier: "free" | "paid";
  enforcePaidClientGate: boolean;
}):
  | { ok: true }
  | {
      ok: false;
      code: "CLIENT_TIER_REQUIRED";
      reason: string;
      hint: string;
    } {
  if (!input.enforcePaidClientGate) return { ok: true };
  if (input.shimTier !== "paid") return { ok: true };
  if (input.clientId === "amplify_ui") return { ok: true };
  if (input.clientTier === "paid") return { ok: true };
  const paidId = buildTieredClientId(input.clientId, "paid") || `${input.clientId}-paid`;
  return {
    ok: false,
    code: "CLIENT_TIER_REQUIRED",
    reason: `Client '${input.clientId}' is on the Free tier, and paid shim tasks require a Paid-tier client.`,
    hint: `Use a Paid-tier client (such as '${paidId}'), switch this client's tier to Paid in Permissions, or run a Free-tier task.`,
  };
}

export function normalizeClientRole(raw: unknown): ClientRole | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase() as ClientRole;
  return VALID_ROLES.has(key) ? key : null;
}

export function normalizeAcceptedActionTypes(raw: unknown): ClientActionType[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<ClientActionType>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim().toLowerCase() as ClientActionType;
    if (VALID_ACTION_TYPES.has(key)) out.add(key);
  }
  return Array.from(out);
}

export function resolveClientRolePolicy(input: {
  role?: unknown;
  accepts_delegations?: unknown;
  can_request?: unknown;
  accepted_action_types?: unknown;
  capabilities?: string[];
}): ClientRolePolicy {
  const acceptedActionTypes = normalizeAcceptedActionTypes(input.accepted_action_types);
  const explicitRole = normalizeClientRole(input.role);

  if (explicitRole) {
    return {
      role: explicitRole,
      accepts_delegations: explicitRole !== "consumer",
      can_request: explicitRole !== "provider",
      accepted_action_types: explicitRole === "consumer" ? [] : acceptedActionTypes,
    };
  }

  if (typeof input.accepts_delegations === "boolean") {
    if (!input.accepts_delegations) {
      return {
        role: "consumer",
        accepts_delegations: false,
        can_request: true,
        accepted_action_types: [],
      };
    }
    const role: ClientRole = input.can_request === false ? "provider" : "both";
    return {
      role,
      accepts_delegations: true,
      can_request: role !== "provider",
      accepted_action_types: acceptedActionTypes,
    };
  }

  if (input.can_request === false) {
    return {
      role: "provider",
      accepts_delegations: true,
      can_request: false,
      accepted_action_types: acceptedActionTypes,
    };
  }

  // Backwards compatibility: legacy connectors that explicitly advertised capabilities
  // act as "both"; brand-new connectors with no role or capabilities default to "consumer".
  const hasCaps = Array.isArray(input.capabilities) && input.capabilities.length > 0;
  if (hasCaps) {
    return {
      role: "both",
      accepts_delegations: true,
      can_request: true,
      accepted_action_types: acceptedActionTypes,
    };
  }

  return {
    role: "consumer",
    accepts_delegations: false,
    can_request: true,
    accepted_action_types: [],
  };
}

export function canClientAcceptDelegation(
  policy: ClientRolePolicy,
  actionType: ClientActionType,
):
  | { ok: true }
  | {
      ok: false;
      code: "TARGET_NOT_PROVIDER" | "ACTION_TYPE_NOT_ACCEPTED";
      reason: string;
      hint: string;
    } {
  if (!policy.accepts_delegations) {
    return {
      ok: false,
      code: "TARGET_NOT_PROVIDER",
      reason: "This chat is registered as a consumer (request-only) and does not accept delegated tasks.",
      hint: "Switch this chat's role to 'provider' or 'both' in Permissions → Connected assistants & apps (or re-register with role: 'both').",
    };
  }
  if (
    policy.accepted_action_types.length > 0 &&
    !policy.accepted_action_types.includes(actionType)
  ) {
    return {
      ok: false,
      code: "ACTION_TYPE_NOT_ACCEPTED",
      reason: `This chat only accepts [${policy.accepted_action_types.join(", ")}] delegations, not '${actionType}'.`,
      hint: `Pick another provider that accepts '${actionType}' or update this client's accepted_action_types.`,
    };
  }
  return { ok: true };
}

export function canClientSubmitJobs(
  policy: ClientRolePolicy,
):
  | { ok: true }
  | {
      ok: false;
      code: "CLIENT_PROVIDER_ONLY";
      reason: string;
      hint: string;
    } {
  if (!policy.can_request) {
    return {
      ok: false,
      code: "CLIENT_PROVIDER_ONLY",
      reason: "This chat is registered as provider-only and cannot submit new jobs.",
      hint: "Switch this chat's role to 'both' or 'consumer' in Permissions → Connected assistants & apps (or re-register with role: 'both').",
    };
  }
  return { ok: true };
}

export function friendlyClientRoleLabel(role: ClientRole): string {
  switch (role) {
    case "provider":
      return "Provider";
    case "both":
      return "Consumer & Provider";
    default:
      return "Consumer";
  }
}
