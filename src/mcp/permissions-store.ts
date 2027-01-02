// lib/mcp/permissions-store.ts
// Server-only Postgres store for database-level shim access and OAuth/Cognito
// permissions (`shim_permissions`, `oauth_principals`, `oauth_clients`).
// Cached for 5 seconds per tenant so MCP requests stay fast while UI edits apply nearly immediately.
import { ulid } from "ulid";
import { isLocalMode } from "@/core/app-config";
import { logWarn } from "@/core/logger";
import { pool } from "@/aws/db";
import { INITIAL_CONNECTION_ORIGINS, normalizeShimSlug } from "@/core/ui-labels";
import type {
  McpRole,
  OAuthClientRule,
  OAuthPrincipalMatchType,
  OAuthPrincipalRule,
  OAuthSettingsRule,
  ShimAccessClass,
  ShimPermissionRule,
} from "@/mcp/policy";

export interface PermissionsSnapshot {
  shimPermissions: ShimPermissionRule[];
  oauthPrincipals: OAuthPrincipalRule[];
  oauthClients: OAuthClientRule[];
  oauthSettings: OAuthSettingsRule;
}

const FALLBACK_OAUTH_SETTINGS: OAuthSettingsRule = {
  allowed_redirect_origins: [...INITIAL_CONNECTION_ORIGINS],
  scopes_supported: ["mcp:tools"],
  access_token_ttl_sec: 86_400,
  refresh_token_ttl_sec: 2_592_000,
};

interface CacheEntry {
  snapshot: PermissionsSnapshot;
  fetchedAtMs: number;
}

const CACHE_TTL_MS = 25_000;
const g = globalThis as typeof globalThis & {
  __shimshimmaPermissionsCache?: Map<string, CacheEntry>;
};

function getCache(): Map<string, CacheEntry> {
  if (!g.__shimshimmaPermissionsCache) {
    g.__shimshimmaPermissionsCache = new Map<string, CacheEntry>();
  }
  return g.__shimshimmaPermissionsCache;
}

export function invalidatePermissionsCache(tenantId?: string): void {
  const cache = getCache();
  if (tenantId) cache.delete(tenantId);
  else cache.clear();
}

export function resetPermissionsCacheForTests(): void {
  getCache().clear();
}

export function getCachedScopesSupported(tenantId = "default"): string[] {
  const scopes = getCache().get(tenantId)?.snapshot.oauthSettings.scopes_supported;
  return scopes && scopes.length > 0 ? scopes : ["mcp:tools"];
}

function asStringArray(raw: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(raw)) return fallback;
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export async function loadPermissionsSnapshot(
  tenantId = "default",
  opts?: { bypassCache?: boolean },
): Promise<PermissionsSnapshot> {
  const cache = getCache();
  const cached = cache.get(tenantId);
  if (!opts?.bypassCache && cached && Date.now() - cached.fetchedAtMs < CACHE_TTL_MS) {
    return cached.snapshot;
  }

  let shimPermissions: ShimPermissionRule[] = [];
  let oauthPrincipals: OAuthPrincipalRule[] = [];
  let oauthClients: OAuthClientRule[] = [];
  let oauthSettings: OAuthSettingsRule = FALLBACK_OAUTH_SETTINGS;

  const runQueries = () =>
    Promise.all([
      pool.query<{
        shim_name: string;
        access_class: ShimAccessClass;
        min_role: McpRole;
        required_scopes: string[] | null;
        notes: string | null;
        updated_by: string;
        updated_at: string | Date;
      }>(
        `SELECT shim_name, access_class, min_role, required_scopes, notes, updated_by, updated_at
         FROM public.shim_permissions
         WHERE tenant_id = $1
         ORDER BY shim_name ASC`,
        [tenantId],
      ),
      pool.query<{
        principal_id: string;
        match_type: OAuthPrincipalMatchType;
        match_value: string;
        role: McpRole;
        can_upload: boolean;
        can_delegate: boolean;
        allowed_shims: string[] | null;
        denied_shims: string[] | null;
        allowed_scopes: string[] | null;
        enabled: boolean;
        notes: string | null;
        updated_by: string;
        updated_at: string | Date;
      }>(
        `SELECT principal_id, match_type, match_value, role, can_upload, can_delegate,
                allowed_shims, denied_shims, allowed_scopes, enabled, notes, updated_by, updated_at
         FROM public.oauth_principals
         WHERE tenant_id = $1 AND match_type <> 'anonymous'
         ORDER BY
           CASE match_type WHEN 'sub' THEN 1 WHEN 'email' THEN 2 WHEN 'group' THEN 3 ELSE 4 END,
           match_value ASC`,
        [tenantId],
      ),
      pool.query<{
        client_id: string;
        client_name: string;
        alias: string | null;
        redirect_uris: string[] | null;
        allowed_scopes: string[] | null;
        max_role: McpRole;
        enabled: boolean;
        notes: string | null;
        created_at: string | Date;
        updated_at: string | Date;
      }>(
        `SELECT client_id, client_name, alias, redirect_uris, allowed_scopes, max_role, enabled, notes, created_at, updated_at
         FROM public.oauth_clients
         WHERE tenant_id = $1
         ORDER BY updated_at DESC`,
        [tenantId],
      ),
      pool.query<{
        allowed_redirect_origins: string[] | null;
        scopes_supported: string[] | null;
        access_token_ttl_sec: number;
        refresh_token_ttl_sec: number;
        updated_by: string;
        updated_at: string | Date;
      }>(
        `SELECT allowed_redirect_origins, scopes_supported,
                access_token_ttl_sec, refresh_token_ttl_sec, updated_by, updated_at
         FROM public.oauth_settings
         WHERE tenant_id = $1
         LIMIT 1`,
        [tenantId],
      ),
    ]);

  try {
    let queryResults;
    try {
      queryResults = await runQueries();
    } catch (firstErr) {
      if (!isLocalMode() && process.env.NODE_ENV !== "test") {
        await new Promise((resolve) => setTimeout(resolve, 150));
        queryResults = await runQueries();
      } else {
        throw firstErr;
      }
    }
    const [spRes, opRes, ocRes, osRes] = queryResults;

    shimPermissions = spRes.rows.map((r) => ({
      shim_name: normalizeShimSlug(r.shim_name),
      access_class: r.access_class,
      min_role: r.min_role,
      required_scopes: asStringArray(r.required_scopes, ["mcp:tools"]),
      notes: r.notes,
      updated_by: r.updated_by,
      updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : undefined,
    }));

    oauthPrincipals = opRes.rows.map((r) => ({
      principal_id: r.principal_id,
      match_type: r.match_type,
      match_value: r.match_value,
      role: r.role,
      can_upload: Boolean(r.can_upload),
      can_delegate: Boolean(r.can_delegate),
      allowed_shims: asStringArray(r.allowed_shims),
      denied_shims: asStringArray(r.denied_shims),
      allowed_scopes: asStringArray(r.allowed_scopes, ["mcp:tools"]),
      enabled: Boolean(r.enabled),
      notes: r.notes,
      updated_by: r.updated_by,
      updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : undefined,
    }));

    oauthClients = ocRes.rows.map((r) => ({
      client_id: r.client_id,
      client_name: r.client_name,
      alias: r.alias ?? null,
      redirect_uris: asStringArray(r.redirect_uris),
      allowed_scopes: asStringArray(r.allowed_scopes, ["mcp:tools"]),
      max_role: r.max_role,
      enabled: Boolean(r.enabled),
      notes: r.notes,
      created_at: r.created_at ? new Date(r.created_at).toISOString() : undefined,
      updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : undefined,
    }));

    const sRow = osRes.rows[0];
    if (sRow) {
      oauthSettings = {
        allowed_redirect_origins: asStringArray(sRow.allowed_redirect_origins),
        scopes_supported: asStringArray(sRow.scopes_supported, ["mcp:tools"]),
        access_token_ttl_sec: Number(sRow.access_token_ttl_sec) || 86_400,
        refresh_token_ttl_sec: Number(sRow.refresh_token_ttl_sec) || 2_592_000,
        updated_by: sRow.updated_by,
        updated_at: sRow.updated_at ? new Date(sRow.updated_at).toISOString() : undefined,
      };
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (cached) {
      logWarn("permissions.snapshot.stale_fallback", {
        component: "permissions",
        tenant_id: tenantId,
        error: errMsg,
      });
      return cached.snapshot;
    }
    logWarn("permissions.snapshot.db_fallback", {
      component: "permissions",
      tenant_id: tenantId,
      error: errMsg,
    });
    // Graceful fallback if DB is temporarily unreachable or test mocks omit permission tables
    return {
      shimPermissions: [],
      oauthPrincipals: [],
      oauthClients: [],
      oauthSettings: FALLBACK_OAUTH_SETTINGS,
    };
  }

  const snapshot: PermissionsSnapshot = {
    shimPermissions,
    oauthPrincipals,
    oauthClients,
    oauthSettings,
  };
  cache.set(tenantId, { snapshot, fetchedAtMs: Date.now() });
  return snapshot;
}

export async function getOAuthClientRule(
  tenantId: string,
  clientId: string,
): Promise<OAuthClientRule | null> {
  if (!clientId) return null;
  const snapshot = await loadPermissionsSnapshot(tenantId);
  return snapshot.oauthClients.find((c) => c.client_id === clientId) ?? null;
}

export async function upsertShimPermission(args: {
  tenantId?: string;
  shimName: string;
  accessClass: ShimAccessClass;
  minRole: McpRole;
  requiredScopes?: string[];
  notes?: string | null;
  updatedBy?: string;
}): Promise<ShimPermissionRule> {
  const tenantId = args.tenantId ?? "default";
  const shimName = normalizeShimSlug(args.shimName);
  const allowAnonymous = false;
  const scopes =
    args.requiredScopes?.map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
  const requiredScopes = scopes.length > 0 ? scopes : ["mcp:tools"];

  await pool.query(
    `INSERT INTO public.shim_permissions
       (tenant_id, shim_name, access_class, min_role, allow_anonymous, required_scopes, notes, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, now())
     ON CONFLICT (tenant_id, shim_name) DO UPDATE SET
       access_class = EXCLUDED.access_class,
       min_role = EXCLUDED.min_role,
       allow_anonymous = EXCLUDED.allow_anonymous,
       required_scopes = EXCLUDED.required_scopes,
       notes = EXCLUDED.notes,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [
      tenantId,
      shimName,
      args.accessClass,
      args.minRole,
      allowAnonymous,
      requiredScopes,
      args.notes ?? null,
      args.updatedBy ?? "operator",
    ],
  );
  invalidatePermissionsCache(tenantId);
  return {
    shim_name: shimName,
    access_class: args.accessClass,
    min_role: args.minRole,
    required_scopes: requiredScopes,
    notes: args.notes ?? null,
    updated_by: args.updatedBy ?? "operator",
    updated_at: new Date().toISOString(),
  };
}

export async function upsertOAuthPrincipal(args: {
  tenantId?: string;
  principalId?: string;
  matchType: OAuthPrincipalMatchType;
  matchValue: string;
  role: McpRole;
  canUpload: boolean;
  canDelegate: boolean;
  allowedShims?: string[];
  deniedShims?: string[];
  allowedScopes?: string[];
  enabled?: boolean;
  notes?: string | null;
  updatedBy?: string;
}): Promise<OAuthPrincipalRule> {
  const tenantId = args.tenantId ?? "default";
  const principalId = args.principalId?.trim() || `prin_${ulid()}`;
  const matchValue =
    args.matchType === "default"
      ? "*"
      : args.matchValue.trim().toLowerCase();
  const allowedShims = (args.allowedShims ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const deniedShims = (args.deniedShims ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const scopes = (args.allowedScopes ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const allowedScopes = scopes.length > 0 ? scopes : ["mcp:tools"];
  const enabled = args.enabled ?? true;

  const { rows } = await pool.query<{ principal_id: string }>(
    `INSERT INTO public.oauth_principals
       (principal_id, tenant_id, match_type, match_value, role, can_upload, can_delegate,
        allowed_shims, denied_shims, allowed_scopes, enabled, notes, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::text[], $10::text[], $11, $12, $13, now())
     ON CONFLICT (tenant_id, match_type, match_value) DO UPDATE SET
       role = EXCLUDED.role,
       can_upload = EXCLUDED.can_upload,
       can_delegate = EXCLUDED.can_delegate,
       allowed_shims = EXCLUDED.allowed_shims,
       denied_shims = EXCLUDED.denied_shims,
       allowed_scopes = EXCLUDED.allowed_scopes,
       enabled = EXCLUDED.enabled,
       notes = EXCLUDED.notes,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING principal_id`,
    [
      principalId,
      tenantId,
      args.matchType,
      matchValue,
      args.role,
      args.canUpload,
      args.canDelegate,
      allowedShims,
      deniedShims,
      allowedScopes,
      enabled,
      args.notes ?? null,
      args.updatedBy ?? "operator",
    ],
  );
  invalidatePermissionsCache(tenantId);
  return {
    principal_id: rows[0]?.principal_id ?? principalId,
    match_type: args.matchType,
    match_value: matchValue,
    role: args.role,
    can_upload: args.canUpload,
    can_delegate: args.canDelegate,
    allowed_shims: allowedShims,
    denied_shims: deniedShims,
    allowed_scopes: allowedScopes,
    enabled,
    notes: args.notes ?? null,
    updated_by: args.updatedBy ?? "operator",
    updated_at: new Date().toISOString(),
  };
}

export async function deleteOAuthPrincipal(
  tenantId: string,
  principalId: string,
): Promise<void> {
  await pool.query(
    `DELETE FROM public.oauth_principals WHERE tenant_id = $1 AND principal_id = $2`,
    [tenantId, principalId],
  );
  invalidatePermissionsCache(tenantId);
}

export async function recordOAuthClientRegistration(args: {
  tenantId?: string;
  clientId: string;
  clientName: string;
  alias?: string | null;
  redirectUris: string[];
}): Promise<void> {
  const tenantId = args.tenantId ?? "default";
  await pool.query(
    `INSERT INTO public.oauth_clients
       (client_id, tenant_id, client_name, alias, redirect_uris, allowed_scopes, max_role, enabled, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5::text[], ARRAY['mcp:tools'], 'admin', TRUE, now(), now())
     ON CONFLICT (client_id) DO UPDATE SET
       client_name = EXCLUDED.client_name,
       alias = COALESCE(EXCLUDED.alias, public.oauth_clients.alias),
       redirect_uris = EXCLUDED.redirect_uris,
       updated_at = now()`,
    [args.clientId, tenantId, args.clientName, args.alias ?? null, args.redirectUris],
  );
  invalidatePermissionsCache(tenantId);
}

export async function updateOAuthClientPolicy(args: {
  tenantId?: string;
  clientId: string;
  enabled: boolean;
  maxRole: McpRole;
  allowedScopes?: string[];
  notes?: string | null;
}): Promise<void> {
  const tenantId = args.tenantId ?? "default";
  const scopes = (args.allowedScopes ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const allowedScopes = scopes.length > 0 ? scopes : ["mcp:tools"];

  await pool.query(
    `UPDATE public.oauth_clients
     SET enabled = $3,
         max_role = $4,
         allowed_scopes = $5::text[],
         notes = $6,
         updated_at = now()
     WHERE tenant_id = $1 AND client_id = $2`,
    [
      tenantId,
      args.clientId,
      args.enabled,
      args.maxRole,
      allowedScopes,
      args.notes ?? null,
    ],
  );
  invalidatePermissionsCache(tenantId);
}

export async function deleteOAuthClient(
  tenantId: string,
  clientId: string,
): Promise<void> {
  await pool.query(
    `DELETE FROM public.oauth_clients WHERE tenant_id = $1 AND client_id = $2`,
    [tenantId, clientId],
  );
  invalidatePermissionsCache(tenantId);
}

export async function upsertOAuthSettings(args: {
  tenantId?: string;
  allowedRedirectOrigins: string[];
  scopesSupported: string[];
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  updatedBy?: string;
}): Promise<OAuthSettingsRule> {
  const tenantId = args.tenantId ?? "default";
  const allowedRedirectOrigins = Array.from(
    new Set(
      args.allowedRedirectOrigins
        .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
        .filter(Boolean),
    ),
  );
  const scopesRaw = Array.from(
    new Set(args.scopesSupported.map((s) => s.trim().toLowerCase()).filter(Boolean)),
  );
  const scopesSupported = scopesRaw.length > 0 ? scopesRaw : ["mcp:tools"];
  const accessTokenTtlSec = Math.min(Math.max(Math.round(args.accessTokenTtlSec || 86_400), 300), 604_800);
  const refreshTokenTtlSec = Math.min(Math.max(Math.round(args.refreshTokenTtlSec || 2_592_000), 3_600), 7_776_000);

  await pool.query(
    `INSERT INTO public.oauth_settings
       (tenant_id, allowed_redirect_origins, scopes_supported,
        access_token_ttl_sec, refresh_token_ttl_sec, updated_by, updated_at)
     VALUES ($1, $2::text[], $3::text[], $4, $5, $6, now())
     ON CONFLICT (tenant_id) DO UPDATE SET
       allowed_redirect_origins = EXCLUDED.allowed_redirect_origins,
       scopes_supported = EXCLUDED.scopes_supported,
       access_token_ttl_sec = EXCLUDED.access_token_ttl_sec,
       refresh_token_ttl_sec = EXCLUDED.refresh_token_ttl_sec,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [
      tenantId,
      allowedRedirectOrigins,
      scopesSupported,
      accessTokenTtlSec,
      refreshTokenTtlSec,
      args.updatedBy ?? "operator",
    ],
  );
  invalidatePermissionsCache(tenantId);
  return {
    allowed_redirect_origins: allowedRedirectOrigins,
    scopes_supported: scopesSupported,
    access_token_ttl_sec: accessTokenTtlSec,
    refresh_token_ttl_sec: refreshTokenTtlSec,
    updated_by: args.updatedBy ?? "operator",
    updated_at: new Date().toISOString(),
  };
}
