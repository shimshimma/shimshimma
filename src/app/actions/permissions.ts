"use server";

import { revalidatePath } from "next/cache";
import {
  deleteOAuthClient,
  deleteOAuthPrincipal,
  updateOAuthClientPolicy,
  upsertOAuthPrincipal,
  upsertOAuthSettings,
  upsertShimPermission,
} from "@/mcp/permissions-store";
import {
  serializeOAuthRedirectOriginEntries,
  type McpRole,
  type OAuthPrincipalMatchType,
  type OAuthRedirectOriginEntry,
  type ShimAccessClass,
} from "@/mcp/policy";
import { authorizeAction, type ActionResult } from "./shared";
import { logInfo } from "@/core/logger";

const VALID_ROLES = new Set<McpRole>(["anonymous", "viewer", "member", "protected", "admin"]);
const VALID_ACCESS = new Set<ShimAccessClass>(["open", "protected", "disabled"]);
const VALID_MATCH_TYPES = new Set<OAuthPrincipalMatchType>(["email", "sub", "group", "default", "anonymous"]);

function parseList(raw: string | string[] | undefined): string[] {
  if (Array.isArray(raw)) return raw.map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export async function updateShimPermissionAction(input: {
  shimName: string;
  accessClass: ShimAccessClass;
  minRole: McpRole;
  allowAnonymous?: boolean;
  requiredScopes?: string | string[];
  notes?: string | null;
}): Promise<ActionResult> {
  return authorizeAction("Failed to update shim permissions.", async () => {
    const shimName = input.shimName.trim();
    if (!shimName) return { ok: false, message: "Shim name is required." };
    if (!VALID_ACCESS.has(input.accessClass)) {
      return { ok: false, message: "Invalid access class." };
    }
    if (!VALID_ROLES.has(input.minRole)) {
      return { ok: false, message: "Invalid role." };
    }
    const saved = await upsertShimPermission({
      tenantId: "default",
      shimName,
      accessClass: input.accessClass,
      minRole: input.minRole,
      allowAnonymous: Boolean(input.allowAnonymous),
      requiredScopes: parseList(input.requiredScopes),
      notes: input.notes?.trim() || null,
      updatedBy: "operator",
    });
    revalidatePath("/");
    logInfo("admin.permissions.updated", {
      component: "admin.permissions",
      target: "shim_permission",
      shim: saved.shim_name,
      access_class: saved.access_class,
      min_role: saved.min_role,
      allow_anonymous: saved.allow_anonymous,
    });
    return {
      ok: true,
      message: `Saved MCP access for ${saved.shim_name}: ${saved.access_class}${saved.allow_anonymous ? " (no-auth allowed)" : ""} (min role: ${saved.min_role}).`,
    };
  });
}

export async function upsertOAuthPrincipalAction(input: {
  principalId?: string;
  matchType: OAuthPrincipalMatchType;
  matchValue: string;
  role: McpRole;
  canUpload: boolean;
  canDelegate: boolean;
  allowedShims?: string | string[];
  deniedShims?: string | string[];
  allowedScopes?: string | string[];
  enabled?: boolean;
  notes?: string | null;
}): Promise<ActionResult> {
  return authorizeAction("Failed to save permission rule.", async () => {
    if (!VALID_MATCH_TYPES.has(input.matchType)) {
      return { ok: false, message: "Invalid match type." };
    }
    if (!VALID_ROLES.has(input.role)) {
      return { ok: false, message: "Invalid role." };
    }
    const matchValue =
      input.matchType === "default" || input.matchType === "anonymous"
        ? "*"
        : input.matchValue.trim();
    if (!matchValue) {
      return { ok: false, message: "Match value is required (email, group name, or sub)." };
    }
    const saved = await upsertOAuthPrincipal({
      tenantId: "default",
      principalId: input.principalId,
      matchType: input.matchType,
      matchValue,
      role: input.role,
      canUpload: Boolean(input.canUpload),
      canDelegate: Boolean(input.canDelegate),
      allowedShims: parseList(input.allowedShims),
      deniedShims: parseList(input.deniedShims),
      allowedScopes: parseList(input.allowedScopes),
      enabled: input.enabled ?? true,
      notes: input.notes?.trim() || null,
      updatedBy: "operator",
    });
    revalidatePath("/");
    logInfo("admin.permissions.updated", {
      component: "admin.permissions",
      target: "oauth_principal",
      match_type: saved.match_type,
      role: saved.role,
      enabled: saved.enabled,
    });
    return {
      ok: true,
      message: `Saved ${saved.match_type} rule for '${saved.match_value}' (${saved.role}).`,
    };
  });
}

export async function deleteOAuthPrincipalAction(input: {
  principalId: string;
}): Promise<ActionResult> {
  return authorizeAction("Failed to delete permission rule.", async () => {
    const id = input.principalId.trim();
    if (!id) return { ok: false, message: "Principal ID is required." };
    await deleteOAuthPrincipal("default", id);
    revalidatePath("/");
    logInfo("admin.permissions.updated", { component: "admin.permissions", target: "oauth_principal_deleted", principal_id: id });
    return { ok: true, message: "Removed permission rule." };
  });
}

export async function updateOAuthClientAction(input: {
  clientId: string;
  enabled: boolean;
  maxRole: McpRole;
  allowedScopes?: string | string[];
  notes?: string | null;
}): Promise<ActionResult> {
  return authorizeAction("Failed to update OAuth client.", async () => {
    const clientId = input.clientId.trim();
    if (!clientId) return { ok: false, message: "Client ID is required." };
    if (!VALID_ROLES.has(input.maxRole)) {
      return { ok: false, message: "Invalid max role." };
    }
    await updateOAuthClientPolicy({
      tenantId: "default",
      clientId,
      enabled: Boolean(input.enabled),
      maxRole: input.maxRole,
      allowedScopes: parseList(input.allowedScopes),
      notes: input.notes?.trim() || null,
    });
    revalidatePath("/");
    logInfo("admin.permissions.updated", {
      component: "admin.permissions",
      target: "oauth_client",
      client_id: clientId,
      enabled: Boolean(input.enabled),
      max_role: input.maxRole,
    });
    return {
      ok: true,
      message: `Updated OAuth client (${input.enabled ? "enabled" : "disabled"}, max role: ${input.maxRole}).`,
    };
  });
}

export async function deleteOAuthClientAction(input: {
  clientId: string;
}): Promise<ActionResult> {
  return authorizeAction("Failed to remove OAuth client.", async () => {
    const clientId = input.clientId.trim();
    if (!clientId) return { ok: false, message: "Client ID is required." };
    await deleteOAuthClient("default", clientId);
    revalidatePath("/");
    logInfo("admin.permissions.updated", { component: "admin.permissions", target: "oauth_client_deleted", client_id: clientId });
    return { ok: true, message: "Removed OAuth client record." };
  });
}

export async function updateOAuthSettingsAction(input: {
  allowedRedirectOrigins?: string | string[];
  allowedRedirectOriginEntries?: OAuthRedirectOriginEntry[];
  scopesSupported: string | string[];
  accessTokenTtlSec: number;
  refreshTokenTtlSec?: number;
}): Promise<ActionResult> {
  return authorizeAction("Failed to update OAuth settings.", async () => {
    let origins: string[];
    if (input.allowedRedirectOriginEntries !== undefined) {
      const serialized = serializeOAuthRedirectOriginEntries(input.allowedRedirectOriginEntries);
      if (!serialized.ok) {
        return { ok: false, message: `Invalid redirect origin: ${serialized.invalid}` };
      }
      origins = serialized.origins;
    } else if (Array.isArray(input.allowedRedirectOrigins)) {
      origins = input.allowedRedirectOrigins;
    } else if (typeof input.allowedRedirectOrigins === "string") {
      origins = input.allowedRedirectOrigins.split(/[\n,]+/);
    } else {
      origins = [];
    }
    const scopes = parseList(input.scopesSupported);
    const saved = await upsertOAuthSettings({
      tenantId: "default",
      allowedRedirectOrigins: origins,
      scopesSupported: scopes,
      accessTokenTtlSec: Number(input.accessTokenTtlSec) || 86_400,
      refreshTokenTtlSec: Number(input.refreshTokenTtlSec) || 2_592_000,
      updatedBy: "operator",
    });
    revalidatePath("/");
    return {
      ok: true,
      message: `Saved OAuth settings (${saved.allowed_redirect_origins.length} origin(s), scopes: ${saved.scopes_supported.join(", ")}).`,
    };
  });
}
