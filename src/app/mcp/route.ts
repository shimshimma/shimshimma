// app/mcp/route.ts
// Single-URL Remote MCP Streamable HTTP endpoint:
//   - Authenticated callers (OAuth 2.1, Cognito JWT, or static Bearer): full DB-controlled RBAC.
//   - Unauthenticated callers ALWAYS receive HTTP 401 + WWW-Authenticate (unless explicit
//     local/open-access mode is enabled) so connectors like Gemini and Claude complete OAuth cleanly.
//   - Invalid/expired Authorization headers ALWAYS return 401.
import { NextResponse } from "next/server";
import { normalizeClientIdAlias } from "@/core/envelope-normalizer";
import { createLogger, extractRequestLogContext } from "@/core/logger";
import {
  buildWwwAuthenticateHeader,
  getPublicOrigin,
  getUnauthenticatedMcpRole,
  isMcpEnabled,
  isMcpOAuthEnabled,
  isMcpOpenAccessEnabled,
  verifyMcpBearerRequest,
} from "@/mcp/auth";
import { getCachedScopesSupported, loadPermissionsSnapshot } from "@/mcp/permissions-store";
import type { McpPrincipalAuth } from "@/mcp/policy";
import { handleMcpJsonRpcMessage, type McpRequestContext } from "@/mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, X-ShimShimma-Client-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

const MAX_BATCH_SIZE = 20;

function extractRpcLogMeta(
  reqBody: unknown,
  resBody: unknown,
): { rpc_methods: string[]; rpc_error_codes?: number[] } {
  const reqItems = Array.isArray(reqBody) ? reqBody : [reqBody];
  const rpc_methods: string[] = [];
  for (const item of reqItems) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const m = (item as { method?: unknown }).method;
      if (typeof m === "string" && m.trim()) {
        rpc_methods.push(m.trim());
      }
    }
  }
  const resItems = Array.isArray(resBody) ? resBody : resBody ? [resBody] : [];
  const rpc_error_codes: number[] = [];
  for (const item of resItems) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const err = (item as { error?: unknown }).error;
      if (err && typeof err === "object" && !Array.isArray(err)) {
        const code = (err as { code?: unknown }).code;
        if (typeof code === "number" && Number.isFinite(code)) {
          rpc_error_codes.push(code);
        }
      }
    }
  }
  return rpc_error_codes.length > 0 ? { rpc_methods, rpc_error_codes } : { rpc_methods };
}

function unauthorizedResponse(
  origin: string,
  description: string,
  body?: Record<string, unknown>,
  scopes?: readonly string[],
) {
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    "Cache-Control": "no-store",
  };
  if (isMcpOAuthEnabled()) {
    headers["WWW-Authenticate"] = buildWwwAuthenticateHeader(origin, scopes);
  }
  return NextResponse.json(
    body ?? { error: "unauthorized", error_description: description },
    {
      status: 401,
      headers,
    },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request: Request) {
  const log = createLogger("mcp.http", extractRequestLogContext(request));
  if (!isMcpEnabled()) {
    log.warn("mcp.http.disabled", { method: "GET", reason: "mcp_disabled" });
    return NextResponse.json(
      {
        error:
          "MCP endpoint is disabled until MCP_OAUTH_SECRET, MCP_BEARER_TOKEN, or MCP_REQUIRE_AUTH=false is configured.",
      },
      { status: 503, headers: CORS_HEADERS },
    );
  }
  let authClientId: string | undefined;
  if (!isMcpOpenAccessEnabled() || Boolean(request.headers.get("authorization")?.trim())) {
    const auth = await verifyMcpBearerRequest(request);
    if (!auth.ok) {
      return unauthorizedResponse(
        getPublicOrigin(request),
        auth.reason,
        undefined,
        getCachedScopesSupported("default"),
      );
    }
    authClientId = auth.clientId;
  }
  log.info("mcp.http.get_405", {
    client_id: authClientId,
    accept: request.headers.get("accept") || undefined,
  });
  return new NextResponse(null, {
    status: 405,
    headers: { ...CORS_HEADERS, Allow: "POST, OPTIONS", "Cache-Control": "no-store" },
  });
}

export async function DELETE() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  const log = createLogger("mcp.http", extractRequestLogContext(request));
  const origin = getPublicOrigin(request);
  const hasAuthHeader = Boolean(request.headers.get("authorization")?.trim());
  const mcpEnabled = isMcpEnabled();
  const openAccess = isMcpOpenAccessEnabled();

  log.debug("mcp.http.request", {
    has_auth_header: hasAuthHeader,
    mcp_enabled: mcpEnabled,
    open_access: openAccess,
  });

  if (!mcpEnabled) {
    log.warn("mcp.http.disabled", { reason: "mcp_disabled" });
    return NextResponse.json(
      {
        error:
          "MCP endpoint is disabled until MCP_OAUTH_SECRET, MCP_BEARER_TOKEN, or MCP_REQUIRE_AUTH=false is configured.",
      },
      { status: 503, headers: CORS_HEADERS },
    );
  }

  let ctx: McpRequestContext;
  let scopes = getCachedScopesSupported("default");

  if (hasAuthHeader) {
    // Explicit Authorization header must be valid — never fall back to open access.
    const auth = await verifyMcpBearerRequest(request);
    if (!auth.ok) {
      log.warn("mcp.http.unauthorized", {
        reason: auth.reason,
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
      return unauthorizedResponse(origin, auth.reason, undefined, scopes);
    }
    ctx = {
      tenantId: "default",
      clientId: auth.clientId,
      oauthClientId: auth.oauthClientId,
      grantedScopes: auth.scope.split(/\s+/).filter(Boolean),
      origin,
      principal: auth.principal,
    };
  } else if (openAccess) {
    // Explicit open-access mode (MCP_REQUIRE_AUTH=false or local dev mode without OAuth secrets).
    const snapshot = await loadPermissionsSnapshot("default");
    scopes = snapshot.oauthSettings.scopes_supported;
    const headerCid = request.headers.get("x-shimshimma-client-id")?.trim();
    const clientId = headerCid
      ? normalizeClientIdAlias(headerCid).toLowerCase()
      : "mcp";
    const openRole = getUnauthenticatedMcpRole();
    const openPrincipal: McpPrincipalAuth = {
      provider: "builtin",
      roles: [openRole],
      groups: [],
      subject: null,
      email: null,
    };
    ctx = {
      tenantId: "default",
      clientId: clientId || "mcp",
      grantedScopes: scopes,
      origin,
      principal: openPrincipal,
    };
  } else {
    log.warn("mcp.http.unauthorized", {
      reason: "auth_required",
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return unauthorizedResponse(origin, "Authentication required. Sign in via OAuth.", undefined, scopes);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    log.warn("mcp.http.parse_error", { duration_ms: Math.max(0, Date.now() - startedAt) });
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON body." },
      },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  if (Array.isArray(body) && body.length > MAX_BATCH_SIZE) {
    log.warn("mcp.http.batch_too_large", { batch_size: body.length });
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: `Invalid Request: batch size exceeds maximum of ${MAX_BATCH_SIZE}.`,
        },
      },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  if (Array.isArray(body)) {
    const responses: Array<Record<string, unknown>> = [];
    let requiresStepUp = false;
    for (const item of body) {
      const res = await handleMcpJsonRpcMessage(item, ctx);
      if (res.status === 401) requiresStepUp = true;
      if (res.body) responses.push(res.body);
    }
    if (responses.length === 0) {
      log.info("mcp.http.complete", {
        status: 202,
        batch_size: body.length,
        client_id: ctx.clientId,
        auth_provider: ctx.principal?.provider,
        roles: ctx.principal?.roles,
        ...extractRpcLogMeta(body, null),
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
      return new NextResponse(null, { status: 202, headers: CORS_HEADERS });
    }
    const status = requiresStepUp ? 401 : 200;
    const stepUpScopes = getCachedScopesSupported("default");
    log.info("mcp.http.complete", {
      status,
      batch_size: body.length,
      client_id: ctx.clientId,
      auth_provider: ctx.principal?.provider,
      roles: ctx.principal?.roles,
      ...extractRpcLogMeta(body, responses),
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(responses, {
      status,
      headers: {
        ...CORS_HEADERS,
        ...(requiresStepUp && isMcpOAuthEnabled()
          ? { "WWW-Authenticate": buildWwwAuthenticateHeader(origin, stepUpScopes) }
          : {}),
        "Cache-Control": "no-store",
      },
    });
  }

  const result = await handleMcpJsonRpcMessage(body, ctx);
  log.info("mcp.http.complete", {
    status: result.status,
    batch_size: 1,
    client_id: ctx.clientId,
    auth_provider: ctx.principal?.provider,
    roles: ctx.principal?.roles,
    ...extractRpcLogMeta(body, result.body),
    duration_ms: Math.max(0, Date.now() - startedAt),
  });
  if (!result.body) {
    return new NextResponse(null, { status: result.status, headers: CORS_HEADERS });
  }
  if (result.status === 401) {
    const desc = !isMcpOAuthEnabled()
      ? "Authentication required for this shim. OAuth is disabled via MCP_OAUTH_ENABLED=false."
      : "Authentication required for this shim.";
    return unauthorizedResponse(origin, desc, result.body, getCachedScopesSupported("default"));
  }
  return NextResponse.json(result.body, {
    status: result.status,
    headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
  });
}
