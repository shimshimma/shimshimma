// lib/mcp/policy.ts
// Client-safe RBAC & Protected / Tiered shim authorization policy for ShimShimma MCP.
// Supports both Amazon Cognito group mapping and database-level overrides
// (`shim_permissions`, `oauth_principals`, `oauth_clients`).
// Zero Node/DB imports so WorkshopPanel and SettingsDrawer can import safely.
import { normalizeShimSlug, resolveShimTaskTier } from "@/runtime/tiers";
import type { ShimTier } from "@/runtime/types";

export type McpRole = "anonymous" | "viewer" | "free" | "paid" | "protected" | "admin";
export type ShimAccessClass = "open" | "protected" | "disabled";
export type OAuthPrincipalMatchType = "email" | "sub" | "group" | "default" | "anonymous";

export interface McpPrincipalAuth {
  roles: McpRole[];
  groups: string[];
  subject?: string | null;
  email?: string | null;
  provider: "anonymous" | "cognito" | "builtin" | "bearer";
}

export interface ShimPermissionRule {
  shim_name: string;
  access_class: ShimAccessClass;
  min_role: McpRole;
  paid_min_role: McpRole;
  allow_anonymous: boolean;
  required_scopes: string[];
  notes?: string | null;
  updated_by?: string;
  updated_at?: string;
}

export interface OAuthPrincipalRule {
  principal_id: string;
  match_type: OAuthPrincipalMatchType;
  match_value: string;
  role: McpRole;
  can_upload: boolean;
  can_delegate: boolean;
  allowed_shims: string[];
  denied_shims: string[];
  allowed_scopes: string[];
  enabled: boolean;
  notes?: string | null;
  updated_by?: string;
  updated_at?: string;
}

export interface OAuthClientRule {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  allowed_scopes: string[];
  max_role: McpRole;
  enabled: boolean;
  notes?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface OAuthSettingsRule {
  allowed_redirect_origins: string[];
  scopes_supported: string[];
  default_client_id: string;
  access_token_ttl_sec: number;
  refresh_token_ttl_sec: number;
  updated_by?: string;
  updated_at?: string;
}

export interface ResolvedPrincipalPolicy {
  enabled: boolean;
  disabledReason?: string;
  role: McpRole;
  roles: McpRole[];
  canUpload: boolean;
  canDelegate: boolean;
  allowedShims: string[];
  deniedShims: string[];
  allowedScopes: string[];
  matchedRuleIds: string[];
  source: "db" | "cognito" | "builtin" | "bearer";
}

export const MCP_ROLES: readonly McpRole[] = [
  "viewer",
  "free",
  "paid",
  "protected",
  "admin",
];

const ROLE_RANK: Record<McpRole, number> = {
  anonymous: -1,
  viewer: 0,
  free: 1,
  paid: 2,
  protected: 3,
  admin: 4,
};

const CANONICAL_ROLE_SET = new Set<string>(MCP_ROLES);

function normalizeToken(raw: string): string {
  return raw.trim().toLowerCase();
}

function highestRole(roles: readonly McpRole[], fallback: McpRole = "viewer"): McpRole {
  let best = fallback;
  let bestRank = ROLE_RANK[fallback];
  for (const r of roles) {
    if (ROLE_RANK[r] > bestRank) {
      best = r;
      bestRank = ROLE_RANK[r];
    }
  }
  return best;
}

function capRole(role: McpRole, maxRole: McpRole): McpRole {
  return ROLE_RANK[role] > ROLE_RANK[maxRole] ? maxRole : role;
}

function expandRolesUpTo(role: McpRole): McpRole[] {
  const rank = ROLE_RANK[role];
  return MCP_ROLES.filter((r) => ROLE_RANK[r] <= rank);
}

function matchesShimPattern(list: readonly string[], shimBase: string, tier?: ShimTier): boolean {
  const exactBase = shimBase.toLowerCase();
  const exactTier = tier ? `${exactBase}:${tier}` : null;
  for (const raw of list) {
    const entry = normalizeToken(raw);
    if (!entry) continue;
    if (entry === "*" || entry === exactBase) return true;
    if (exactTier && entry === exactTier) return true;
  }
  return false;
}

export function isProtectedShim(
  shimNameOrId: string,
  opts?: { dbRule?: ShimPermissionRule | null },
): boolean {
  return resolveEffectiveShimPermission(shimNameOrId, opts).access_class === "protected";
}

export function getShimAccessClass(
  shimNameOrId: string,
  opts?: { dbRule?: ShimPermissionRule | null },
): ShimAccessClass {
  return resolveEffectiveShimPermission(shimNameOrId, opts).access_class;
}

export function resolveEffectiveShimPermission(
  shimNameOrId: string,
  opts?: { dbRule?: ShimPermissionRule | null },
): ShimPermissionRule {
  const base = normalizeShimSlug(shimNameOrId);
  if (opts?.dbRule) {
    return {
      ...opts.dbRule,
      shim_name: normalizeShimSlug(opts.dbRule.shim_name) || base,
      allow_anonymous: Boolean(opts.dbRule.allow_anonymous),
      required_scopes: Array.isArray(opts.dbRule.required_scopes)
        ? opts.dbRule.required_scopes
        : ["mcp:tools"],
    };
  }
  // Fail closed when a shim has no database permission row yet.
  return {
    shim_name: base,
    access_class: "protected",
    min_role: "protected",
    paid_min_role: "protected",
    allow_anonymous: false,
    required_scopes: ["mcp:tools"],
  };
}

export function isAnonymousMcpEnabled(rules: readonly OAuthPrincipalRule[]): boolean {
  const anonRule = rules.find((r) => r.match_type === "anonymous");
  return Boolean(anonRule && anonRule.enabled);
}

export function resolveMcpRolesFromCognitoGroups(
  groups: readonly string[],
  rules: readonly OAuthPrincipalRule[] = [],
  defaultRole?: McpRole,
): McpRole[] {
  const matched = new Set<McpRole>();
  for (const raw of groups) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    const dbRule = rules.find(
      (r) => r.enabled && r.match_type === "group" && normalizeToken(r.match_value) === key,
    );
    if (dbRule) {
      matched.add(dbRule.role);
    } else if (CANONICAL_ROLE_SET.has(key)) {
      matched.add(key as McpRole);
    }
  }
  if (matched.size > 0) {
    return Array.from(matched).sort((a, b) => ROLE_RANK[a] - ROLE_RANK[b]);
  }
  const dbDefault = rules.find((r) => r.enabled && r.match_type === "default");
  return [dbDefault?.role ?? defaultRole ?? "viewer"];
}

export function hasMinimumRole(roles: readonly McpRole[], required: McpRole): boolean {
  const targetRank = ROLE_RANK[required];
  return roles.some((r) => ROLE_RANK[r] >= targetRank);
}

export function hasExplicitShimGroup(
  groups: readonly string[],
  shimNameOrId: string,
  tier?: ShimTier,
): boolean {
  const base = normalizeShimSlug(shimNameOrId);
  if (!base) return false;
  const exactAll = `shim:${base}`;
  const exactTier = tier ? `shim:${base}:${tier}` : null;
  for (const raw of groups) {
    const key = raw.trim().toLowerCase();
    if (key === exactAll) return true;
    if (exactTier && key === exactTier) return true;
  }
  return false;
}

export function resolvePrincipalFromDbRules(args: {
  principal: McpPrincipalAuth;
  rules: readonly OAuthPrincipalRule[];
  clientRule?: OAuthClientRule | null;
  fallbackDefaultRole?: McpRole;
}): ResolvedPrincipalPolicy {
  const { principal, rules, clientRule } = args;

  // OAuth client kill-switch always wins
  if (clientRule && !clientRule.enabled) {
    return {
      enabled: false,
      disabledReason: `OAuth client '${clientRule.client_name || clientRule.client_id}' is disabled.`,
      role: "viewer",
      roles: ["viewer"],
      canUpload: false,
      canDelegate: false,
      allowedShims: [],
      deniedShims: ["*"],
      allowedScopes: [],
      matchedRuleIds: [],
      source: "db",
    };
  }

  // Anonymous unauthenticated callers are strictly opt-in via the DB 'anonymous' rule.
  if (principal.provider === "anonymous") {
    const anonRule = rules.find((r) => r.match_type === "anonymous");
    if (!anonRule || !anonRule.enabled) {
      return {
        enabled: false,
        disabledReason: "Anonymous MCP access is disabled. Sign in via OAuth to continue.",
        role: "anonymous",
        roles: ["anonymous"],
        canUpload: false,
        canDelegate: false,
        allowedShims: [],
        deniedShims: ["*"],
        allowedScopes: [],
        matchedRuleIds: anonRule ? [anonRule.principal_id] : [],
        source: "db",
      };
    }
    return {
      enabled: true,
      role: "anonymous",
      roles: ["anonymous"],
      canUpload: false,
      canDelegate: false,
      allowedShims: anonRule.allowed_shims.map(normalizeToken).filter(Boolean),
      deniedShims: anonRule.denied_shims.map(normalizeToken).filter(Boolean),
      allowedScopes: anonRule.allowed_scopes?.length
        ? anonRule.allowed_scopes.map(normalizeToken).filter(Boolean)
        : ["mcp:tools"],
      matchedRuleIds: [anonRule.principal_id],
      source: "db",
    };
  }

  // Built-in / static bearer admin principals bypass user-level principal matching
  // (still subject to OAuth client caps when clientRule is present).
  if (principal.provider !== "cognito") {
    const baseRole = highestRole(principal.roles, "viewer");
    const role = clientRule ? capRole(baseRole, clientRule.max_role) : baseRole;
    const clientScopes = clientRule?.allowed_scopes?.length
      ? clientRule.allowed_scopes.map(normalizeToken).filter(Boolean)
      : ["mcp:tools"];
    return {
      enabled: true,
      role,
      roles: expandRolesUpTo(role),
      canUpload: ROLE_RANK[role] >= ROLE_RANK.free,
      canDelegate: ROLE_RANK[role] >= ROLE_RANK.protected,
      allowedShims: [],
      deniedShims: [],
      allowedScopes: clientScopes,
      matchedRuleIds: [],
      source: principal.provider,
    };
  }

  const subNorm = principal.subject ? normalizeToken(principal.subject) : "";
  const emailNorm = principal.email ? normalizeToken(principal.email) : "";
  const groupsNorm = new Set(principal.groups.map(normalizeToken).filter(Boolean));

  const subMatches = subNorm
    ? rules.filter((r) => r.match_type === "sub" && normalizeToken(r.match_value) === subNorm)
    : [];
  const emailMatches = emailNorm
    ? rules.filter((r) => r.match_type === "email" && normalizeToken(r.match_value) === emailNorm)
    : [];
  const groupMatches =
    groupsNorm.size > 0
      ? rules.filter((r) => r.match_type === "group" && groupsNorm.has(normalizeToken(r.match_value)))
      : [];
  const defaultMatches = rules.filter((r) => r.match_type === "default");

  // Explicit user-level disable (sub or email) immediately blocks access
  const disabledUserRule = [...subMatches, ...emailMatches].find((r) => !r.enabled);
  if (disabledUserRule) {
    return {
      enabled: false,
      disabledReason: `Access for '${disabledUserRule.match_value}' is disabled in database permissions.`,
      role: "viewer",
      roles: ["viewer"],
      canUpload: false,
      canDelegate: false,
      allowedShims: [],
      deniedShims: ["*"],
      allowedScopes: [],
      matchedRuleIds: [disabledUserRule.principal_id],
      source: "db",
    };
  }

  const activeUserMatches = [...subMatches, ...emailMatches].filter((r) => r.enabled);
  const activeGroupMatches = groupMatches.filter((r) => r.enabled);
  const activeDefaultMatches = defaultMatches.filter((r) => r.enabled);

  // If no DB rules matched at all, fall back cleanly to Cognito group mapping
  const effectiveMatches =
    activeUserMatches.length > 0 || activeGroupMatches.length > 0
      ? [...activeUserMatches, ...activeGroupMatches]
      : activeDefaultMatches;

  if (effectiveMatches.length === 0) {
    const baseRole = highestRole(principal.roles, args.fallbackDefaultRole ?? "viewer");
    const role = clientRule ? capRole(baseRole, clientRule.max_role) : baseRole;
    const allowedScopes = clientRule?.allowed_scopes?.length
      ? clientRule.allowed_scopes.map(normalizeToken).filter(Boolean)
      : ["mcp:tools"];
    return {
      enabled: true,
      role,
      roles: expandRolesUpTo(role),
      canUpload: ROLE_RANK[role] >= ROLE_RANK.free,
      canDelegate:
        ROLE_RANK[role] >= ROLE_RANK.protected ||
        hasExplicitShimGroup(principal.groups, "delegate"),
      allowedShims: [],
      deniedShims: [],
      allowedScopes,
      matchedRuleIds: [],
      source: "cognito",
    };
  }

  const allowedShims = Array.from(
    new Set(effectiveMatches.flatMap((r) => r.allowed_shims.map(normalizeToken).filter(Boolean))),
  );
  const deniedShims = Array.from(
    new Set(effectiveMatches.flatMap((r) => r.denied_shims.map(normalizeToken).filter(Boolean))),
  );

  // Union scopes from matched DB rules, then intersect with OAuth client cap when present
  const ruleScopes = new Set(
    effectiveMatches.flatMap((r) =>
      (r.allowed_scopes?.length ? r.allowed_scopes : ["mcp:tools"])
        .map(normalizeToken)
        .filter(Boolean),
    ),
  );
  if (ruleScopes.size === 0) ruleScopes.add("mcp:tools");
  const allowedScopes = clientRule?.allowed_scopes?.length
    ? Array.from(ruleScopes).filter((s) =>
        clientRule.allowed_scopes.map(normalizeToken).includes(s) ||
        clientRule.allowed_scopes.includes("*"),
      )
    : Array.from(ruleScopes);

  const rawRole = highestRole(
    effectiveMatches.map((r) => r.role),
    args.fallbackDefaultRole ?? "viewer",
  );
  const role = clientRule ? capRole(rawRole, clientRule.max_role) : rawRole;
  const canUpload =
    effectiveMatches.some((r) => r.can_upload) || ROLE_RANK[role] >= ROLE_RANK.free;
  const canDelegate =
    !matchesShimPattern(deniedShims, "delegate") &&
    (effectiveMatches.some((r) => r.can_delegate) ||
      ROLE_RANK[role] >= ROLE_RANK.protected ||
      matchesShimPattern(allowedShims, "delegate") ||
      hasExplicitShimGroup(principal.groups, "delegate"));

  return {
    enabled: true,
    role,
    roles: expandRolesUpTo(role),
    canUpload,
    canDelegate,
    allowedShims,
    deniedShims,
    allowedScopes,
    matchedRuleIds: effectiveMatches.map((r) => r.principal_id),
    source: "db",
  };
}

function hasRequiredScopes(
  requiredScopes: readonly string[],
  availableScopes?: readonly string[],
): boolean {
  if (!requiredScopes.length) return true;
  if (!availableScopes) return true;
  const avail = new Set(availableScopes.map(normalizeToken).filter(Boolean));
  if (avail.has("*")) return true;
  return requiredScopes.every((s) => avail.has(normalizeToken(s)));
}

function effectiveRoles(
  principal: McpPrincipalAuth,
  resolvedPolicy?: ResolvedPrincipalPolicy | null,
): McpRole[] {
  return resolvedPolicy ? resolvedPolicy.roles : principal.roles;
}

export function canAccessUpload(
  principal: McpPrincipalAuth,
  opts?: {
    resolvedPolicy?: ResolvedPrincipalPolicy | null;
    grantedScopes?: readonly string[];
  },
):
  | { allowed: true }
  | {
      allowed: false;
      code: "MCP_FORBIDDEN" | "MCP_AUTH_REQUIRED";
      requiresAuth?: boolean;
      message: string;
      hint: string;
    } {
  if (principal.provider === "anonymous") {
    return {
      allowed: false,
      code: "MCP_AUTH_REQUIRED",
      requiresAuth: true,
      message: "Sign in via OAuth to upload files to S3.",
      hint: "Anonymous access is limited to public no-consequence shims.",
    };
  }
  const policy = opts?.resolvedPolicy;
  if (policy && !policy.enabled) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: policy.disabledReason ?? "Your access has been disabled by an administrator.",
      hint: "Contact your workspace admin to re-enable access in Settings → Access & OAuth permissions.",
    };
  }
  if (policy && !hasRequiredScopes(["mcp:tools"], policy.allowedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: "Your OAuth permission rule is missing required scope: mcp:tools.",
      hint: "Ask your workspace admin to grant 'mcp:tools' in Settings → Access & OAuth permissions.",
    };
  }
  if (opts?.grantedScopes && !hasRequiredScopes(["mcp:tools"], opts.grantedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: "Your OAuth token is missing required scope: mcp:tools.",
      hint: "Reconnect your MCP client via OAuth to request 'mcp:tools'.",
    };
  }
  if (policy ? policy.canUpload : hasMinimumRole(principal.roles, "free")) {
    return { allowed: true };
  }
  return {
    allowed: false,
    code: "MCP_FORBIDDEN",
    message: "Your current permission level is read-only and cannot upload files.",
    hint: "Ask your workspace admin to grant upload access (or role 'free'+) in Settings → Access & OAuth permissions.",
  };
}

export function canAccessDelegationTools(
  principal: McpPrincipalAuth,
  opts?: {
    resolvedPolicy?: ResolvedPrincipalPolicy | null;
    shimPermission?: ShimPermissionRule | null;
    grantedScopes?: readonly string[];
  },
):
  | { allowed: true }
  | {
      allowed: false;
      code: "MCP_FORBIDDEN" | "MCP_AUTH_REQUIRED";
      requiresAuth?: boolean;
      message: string;
      hint: string;
    } {
  if (principal.provider === "anonymous") {
    return {
      allowed: false,
      code: "MCP_AUTH_REQUIRED",
      requiresAuth: true,
      message: "Sign in via OAuth to use cross-chat delegation tools.",
      hint: "Anonymous access is limited to public no-consequence shims.",
    };
  }
  const policy = opts?.resolvedPolicy;
  if (policy && !policy.enabled) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: policy.disabledReason ?? "Your access has been disabled by an administrator.",
      hint: "Contact your workspace admin to re-enable access in Settings → Access & OAuth permissions.",
    };
  }
  if (opts?.shimPermission?.access_class === "disabled") {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: "Cross-chat delegation ('delegate') is currently disabled for MCP.",
      hint: "An operator can re-enable it in Shims → Delegate → Access & Health.",
    };
  }
  if (policy && matchesShimPattern(policy.deniedShims, "delegate")) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: "Cross-chat delegation ('delegate') is denied by your permission rule.",
      hint: "Contact your workspace admin to update denied shims in Settings → Access & OAuth permissions.",
    };
  }
  const requiredScopes = Array.from(
    new Set(
      [
        "mcp:tools",
        ...(Array.isArray(opts?.shimPermission?.required_scopes)
          ? opts.shimPermission.required_scopes
          : []),
      ]
        .map(normalizeToken)
        .filter(Boolean),
    ),
  );
  if (policy && !hasRequiredScopes(requiredScopes, policy.allowedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: `Cross-chat delegation requires OAuth scope(s): ${requiredScopes.join(", ")}.`,
      hint: "Ask your workspace admin to allow the required scope(s) in Settings → Access & OAuth permissions.",
    };
  }
  if (opts?.grantedScopes && !hasRequiredScopes(requiredScopes, opts.grantedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      message: `Your OAuth token is missing required scope(s): ${requiredScopes.join(", ")}.`,
      hint: "Reconnect your MCP client via OAuth to request the required scope(s).",
    };
  }
  if (
    policy
      ? policy.canDelegate
      : hasMinimumRole(principal.roles, "protected") ||
        hasExplicitShimGroup(principal.groups, "delegate")
  ) {
    return { allowed: true };
  }
  return {
    allowed: false,
    code: "MCP_FORBIDDEN",
    message: "Cross-chat delegation tools are protected and require the 'protected' role (or explicit 'delegate' permission).",
    hint: "Ask your workspace admin to grant delegation access in Settings → Access & OAuth permissions.",
  };
}

export function authorizeMcpShimCall(args: {
  principal: McpPrincipalAuth;
  shimName: string;
  taskName: string;
  inputs: Record<string, unknown>;
  costClass?: string | null;
  defaultOpenRouterModel?: string;
  shimPermission?: ShimPermissionRule | null;
  resolvedPolicy?: ResolvedPrincipalPolicy | null;
  grantedScopes?: readonly string[];
}):
  | { allowed: true; accessClass: ShimAccessClass; tier: ShimTier }
  | {
      allowed: false;
      code: "MCP_FORBIDDEN" | "MCP_AUTH_REQUIRED";
      requiresAuth?: boolean;
      requiredRole: McpRole;
      accessClass: ShimAccessClass;
      tier: ShimTier;
      message: string;
      hint: string;
    } {
  const base = normalizeShimSlug(args.shimName);
  const effectivePerm = resolveEffectiveShimPermission(base, {
    dbRule: args.shimPermission,
  });
  const accessClass = effectivePerm.access_class;
  const tier = resolveShimTaskTier({
    shimName: base,
    taskName: args.taskName,
    inputs: args.inputs,
    costClass: args.costClass,
    defaultOpenRouterModel: args.defaultOpenRouterModel,
  });
  const requiredRole = tier === "paid" ? effectivePerm.paid_min_role : effectivePerm.min_role;
  const policy = args.resolvedPolicy;

  // 1. Disabled user, disabled OAuth client, or disabled anonymous access
  if (policy && !policy.enabled) {
    if (args.principal.provider === "anonymous") {
      return {
        allowed: false,
        code: "MCP_AUTH_REQUIRED",
        requiresAuth: true,
        requiredRole: "free",
        accessClass,
        tier,
        message: policy.disabledReason ?? "Anonymous MCP access is disabled. Sign in via OAuth.",
        hint: "Connect with OAuth to access ShimShimma shims.",
      };
    }
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole,
      accessClass,
      tier,
      message: policy.disabledReason ?? "Your access has been disabled by an administrator.",
      hint: "Contact your workspace admin to re-enable access in Settings → Access & OAuth permissions.",
    };
  }

  // 2. Shim globally disabled for MCP at DB level
  if (accessClass === "disabled") {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole,
      accessClass,
      tier,
      message: `Shim '${base}' is currently disabled for MCP calls.`,
      hint: `An operator can re-enable '${base}' in Workshop → Details → MCP access & roles.`,
    };
  }

  // 3. Explicit deny wins over everything (including admin)
  if (policy && matchesShimPattern(policy.deniedShims, base, tier)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole,
      accessClass,
      tier,
      message: `Shim '${base}' is explicitly denied by your database permission rule.`,
      hint: "Ask your workspace admin to remove it from denied_shims in Settings → Access & OAuth permissions.",
    };
  }

  // 3b. Anonymous step-up policy: free tier only, DB allow_anonymous=true (or explicit allowedShims)
  if (args.principal.provider === "anonymous") {
    if (tier === "paid") {
      return {
        allowed: false,
        code: "MCP_AUTH_REQUIRED",
        requiresAuth: true,
        requiredRole: effectivePerm.paid_min_role,
        accessClass,
        tier,
        message: `Sign in via OAuth to run '${base}:${args.taskName}' on the paid tier.`,
        hint: "Anonymous access is limited to free, no-consequence shims.",
      };
    }
    const explicitlyAllowedAnon =
      effectivePerm.allow_anonymous ||
      Boolean(policy && matchesShimPattern(policy.allowedShims, base, "free"));
    if (!explicitlyAllowedAnon) {
      return {
        allowed: false,
        code: "MCP_AUTH_REQUIRED",
        requiresAuth: true,
        requiredRole,
        accessClass,
        tier,
        message: `Sign in via OAuth to run '${base}:${args.taskName}'. Anonymous access is limited to public no-consequence shims.`,
        hint: "Connect with OAuth to unlock protected and paid shims.",
      };
    }
    if (policy && !hasRequiredScopes(effectivePerm.required_scopes, policy.allowedScopes)) {
      return {
        allowed: false,
        code: "MCP_AUTH_REQUIRED",
        requiresAuth: true,
        requiredRole,
        accessClass,
        tier,
        message: `Sign in via OAuth with scope(s): ${effectivePerm.required_scopes.join(", ")}.`,
        hint: "Connect with OAuth to access this shim.",
      };
    }
    return { allowed: true, accessClass, tier };
  }

  // 4. Required OAuth scopes check (against DB policy scopes and token granted scopes)
  if (policy && !hasRequiredScopes(effectivePerm.required_scopes, policy.allowedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole,
      accessClass,
      tier,
      message: `Shim '${base}' requires OAuth scope(s): ${effectivePerm.required_scopes.join(", ")}.`,
      hint: "Ask your workspace admin to add the required scope(s) in Settings → Access & OAuth permissions.",
    };
  }
  if (args.grantedScopes && !hasRequiredScopes(effectivePerm.required_scopes, args.grantedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole,
      accessClass,
      tier,
      message: `Your OAuth token is missing required scope(s): ${effectivePerm.required_scopes.join(", ")}.`,
      hint: "Reconnect your MCP client to request the required scope(s).",
    };
  }

  const roles = effectiveRoles(args.principal, policy);

  // 5. Admin bypasses role-rank checks (unless disabled/denied/missing scope above)
  if (hasMinimumRole(roles, "admin")) {
    return { allowed: true, accessClass, tier };
  }

  // 6. Explicit per-shim allowlist override (DB allowed_shims or Cognito shim:<name> group)
  if (
    (policy && matchesShimPattern(policy.allowedShims, base, tier)) ||
    hasExplicitShimGroup(args.principal.groups, base, tier)
  ) {
    return { allowed: true, accessClass, tier };
  }

  // 7. Role-rank check driven by DB shim_permissions (or built-in defaults)
  if (hasMinimumRole(roles, requiredRole)) {
    return { allowed: true, accessClass, tier };
  }

  const openRouterHint =
    base === "openrouter" && tier === "paid"
      ? " You can also switch to a ':free' model (tier: 'free') with your current role."
      : "";

  if (accessClass === "protected") {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole,
      accessClass,
      tier,
      message: `Shim '${base}' is protected and requires the '${requiredRole}' role (or explicit permission for '${base}').`,
      hint: `Ask your workspace admin to grant '${requiredRole}' or allow '${base}' in Settings → Access & OAuth permissions (or Cognito).`,
    };
  }

  if (tier === "paid") {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole,
      accessClass,
      tier,
      message: `Running '${base}:${args.taskName}' on the paid tier requires the '${requiredRole}' role (or explicit permission for '${base}:paid').`,
      hint: `Ask your workspace admin to grant '${requiredRole}' or allow '${base}:paid' in Settings → Access & OAuth permissions.${openRouterHint}`,
    };
  }

  return {
    allowed: false,
    code: "MCP_FORBIDDEN",
    requiredRole,
    accessClass,
    tier,
    message: `Your current role cannot execute '${base}:${args.taskName}' (requires '${requiredRole}').`,
    hint: `Ask your workspace admin to grant '${requiredRole}' (or allow '${base}') in Settings → Access & OAuth permissions.`,
  };
}

export type McpShimAuthoringAction =
  | "inspect"
  | "try_draft"
  | "publish"
  | "clone"
  | "history"
  | "rollback";

function authoringActionLabel(action: McpShimAuthoringAction): string {
  switch (action) {
    case "inspect":
      return "inspect shim source bundles";
    case "try_draft":
      return "test draft shims in the sandbox";
    case "publish":
      return "create or edit shims";
    case "clone":
      return "clone shims";
    case "history":
      return "inspect shim revision history";
    case "rollback":
      return "restore, pause, or resume shims";
  }
}

export function authorizeMcpShimAuthoring(args: {
  principal: McpPrincipalAuth;
  action: McpShimAuthoringAction;
  targetShim?: string | null;
  shimPermission?: ShimPermissionRule | null;
  resolvedPolicy?: ResolvedPrincipalPolicy | null;
  grantedScopes?: readonly string[];
}):
  | { allowed: true; requiredScopes: string[] }
  | {
      allowed: false;
      code: "MCP_FORBIDDEN" | "MCP_AUTH_REQUIRED";
      requiresAuth?: boolean;
      requiredRole: McpRole;
      requiredScopes: string[];
      message: string;
      hint: string;
    } {
  const requiredScopes = Array.from(
    new Set(
      [
        "mcp:tools",
        ...(Array.isArray(args.shimPermission?.required_scopes)
          ? args.shimPermission.required_scopes
          : []),
      ]
        .map(normalizeToken)
        .filter(Boolean),
    ),
  );

  // 1. Anonymous / unauthenticated callers must step up via OAuth (HTTP 401 + WWW-Authenticate)
  if (args.principal.provider === "anonymous") {
    return {
      allowed: false,
      code: "MCP_AUTH_REQUIRED",
      requiresAuth: true,
      requiredRole: "admin",
      requiredScopes,
      message: `Sign in via OAuth with admin permissions to ${authoringActionLabel(args.action)}.`,
      hint: "Complete OAuth sign-in with an admin account to author or edit shims over MCP.",
    };
  }

  const policy = args.resolvedPolicy;

  // 2. Disabled OAuth principal or disabled OAuth client kill-switch
  if (policy && !policy.enabled) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole: "admin",
      requiredScopes,
      message: policy.disabledReason ?? "Your OAuth access has been disabled by an administrator.",
      hint: "Ask your workspace admin to re-enable your principal or OAuth client in Settings → Access & OAuth.",
    };
  }

  // 3. OAuth scopes check against DB policy (principal ∩ client) and token granted scopes
  if (policy && !hasRequiredScopes(requiredScopes, policy.allowedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole: "admin",
      requiredScopes,
      message: `Your OAuth permission rule is missing required scope(s): ${requiredScopes.join(", ")}.`,
      hint: "Ask your workspace admin to grant the required OAuth scope(s) in Settings → Access & OAuth.",
    };
  }
  if (args.grantedScopes && !hasRequiredScopes(requiredScopes, args.grantedScopes)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole: "admin",
      requiredScopes,
      message: `Your OAuth token is missing required scope(s): ${requiredScopes.join(", ")}.`,
      hint: "Reconnect your MCP client via OAuth to request the required scope(s).",
    };
  }

  // 4. Explicit per-shim deny list wins over everything (including admin)
  const baseShim = args.targetShim ? normalizeShimSlug(args.targetShim) : "";
  if (baseShim && policy && matchesShimPattern(policy.deniedShims, baseShim)) {
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole: "admin",
      requiredScopes,
      message: `Shim '${baseShim}' is explicitly denied by your OAuth permission rule.`,
      hint: `Ask your workspace admin to remove '${baseShim}' from denied_shims in Settings → Access & OAuth.`,
    };
  }

  // 5. Effective OAuth role (already capped by OAuth client max_role) must include admin
  const roles = effectiveRoles(args.principal, policy);
  if (!hasMinimumRole(roles, "admin")) {
    const currentRole = policy?.role ?? highestRole(roles, "viewer");
    return {
      allowed: false,
      code: "MCP_FORBIDDEN",
      requiredRole: "admin",
      requiredScopes,
      message: `OAuth admin role is required to ${authoringActionLabel(args.action)} (effective role: '${currentRole}').`,
      hint: "Grant the 'admin' role to your OAuth principal and ensure the OAuth client max_role allows 'admin' in Settings → Access & OAuth.",
    };
  }

  return { allowed: true, requiredScopes };
}

export function getToolAuthorizationSummary(args: {
  principal: McpPrincipalAuth;
  shimName: string;
  taskName: string;
  costClass?: string | null;
  hasDualTiers?: boolean;
  shimPermission?: ShimPermissionRule | null;
  resolvedPolicy?: ResolvedPrincipalPolicy | null;
  grantedScopes?: readonly string[];
}): {
  access: ShimAccessClass;
  authorized: boolean;
  anonymous_allowed: boolean;
  requires_auth?: boolean;
  required_role: McpRole;
  authorized_tiers?: { free: boolean; paid: boolean };
} {
  const effectivePerm = resolveEffectiveShimPermission(args.shimName, {
    dbRule: args.shimPermission,
  });
  const access = effectivePerm.access_class;
  const anonymousAllowed = effectivePerm.allow_anonymous && access !== "disabled";

  if (args.hasDualTiers) {
    const freeAuth = authorizeMcpShimCall({
      principal: args.principal,
      shimName: args.shimName,
      taskName: args.taskName,
      inputs: { tier: "free" },
      costClass: args.costClass,
      shimPermission: args.shimPermission,
      resolvedPolicy: args.resolvedPolicy,
      grantedScopes: args.grantedScopes,
    });
    const paidAuth = authorizeMcpShimCall({
      principal: args.principal,
      shimName: args.shimName,
      taskName: args.taskName,
      inputs: { tier: "paid" },
      costClass: args.costClass,
      shimPermission: args.shimPermission,
      resolvedPolicy: args.resolvedPolicy,
      grantedScopes: args.grantedScopes,
    });
    const anyAllowed = freeAuth.allowed || paidAuth.allowed;
    const requiresAuth =
      !anyAllowed &&
      ((!freeAuth.allowed && Boolean(freeAuth.requiresAuth)) ||
        (!paidAuth.allowed && Boolean(paidAuth.requiresAuth)));
    return {
      access,
      authorized: anyAllowed,
      anonymous_allowed: anonymousAllowed,
      ...(requiresAuth ? { requires_auth: true } : {}),
      required_role: freeAuth.allowed ? effectivePerm.min_role : effectivePerm.paid_min_role,
      authorized_tiers: {
        free: freeAuth.allowed,
        paid: paidAuth.allowed,
      },
    };
  }

  const check = authorizeMcpShimCall({
    principal: args.principal,
    shimName: args.shimName,
    taskName: args.taskName,
    inputs: {},
    costClass: args.costClass,
    shimPermission: args.shimPermission,
    resolvedPolicy: args.resolvedPolicy,
    grantedScopes: args.grantedScopes,
  });

  return {
    access,
    authorized: check.allowed,
    anonymous_allowed: anonymousAllowed,
    ...(!check.allowed && check.requiresAuth ? { requires_auth: true } : {}),
    required_role: check.allowed
      ? check.tier === "paid"
        ? effectivePerm.paid_min_role
        : effectivePerm.min_role
      : check.requiredRole,
  };
}
