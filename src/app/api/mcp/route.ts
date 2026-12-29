// app/api/mcp/route.ts
// Single-URL Remote MCP Streamable HTTP endpoint:
//   - Authenticated callers (OAuth 2.1, Cognito JWT, or static Bearer): full DB-controlled RBAC.
//   - Unauthenticated callers (no Authorization header): allowed on DB-approved
//     public no-consequence shims (`allow_anonymous = TRUE`, free tier only, IP rate-limited).
//   - Attempting any protected/paid shim, upload, or delegation without auth triggers
//     HTTP 401 + WWW-Authenticate for OAuth step-up.
//   - Invalid/expired Authorization headers ALWAYS return 401 (never downgrade to anonymous).
import { NextResponse } from "next/server";
import { normalizeClientIdAlias } from "@/core/envelope-normalizer";
import {
  buildWwwAuthenticateHeader,
  getDefaultMcpClientId,
  getPublicOrigin,
  getUnauthenticatedMcpRole,
  isMcpEnabled,
  isMcpOAuthEnabled,
  isMcpOpenAccessEnabled,
  verifyMcpBearerRequest,
} from "@/mcp/auth";
import { loadPermissionsSnapshot } from "@/mcp/permissions-store";
import { isAnonymousMcpEnabled, type McpPrincipalAuth } from "@/mcp/policy";
import { handleMcpJsonRpcMessage, type McpRequestContext } from "@/mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, X-ShimShimma-Client-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

const ANON_WINDOW_MS = 15 * 60 * 1000;
const ANON_MAX_REQUESTS = 60;
const MAX_ANON_RATE_KEYS = 5_000;
const MAX_BATCH_SIZE = 20;
const g = globalThis as typeof globalThis & {
  __shimshimmaAnonMcpRate?: Map<string, { count: number; resetAtMs: number }>;
};

function getAnonRateMap(): Map<string, { count: number; resetAtMs: number }> {
  if (!g.__shimshimmaAnonMcpRate) {
    g.__shimshimmaAnonMcpRate = new Map();
  }
  return g.__shimshimmaAnonMcpRate;
}

function getClientIp(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]?.trim() || "unknown";
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

function checkAnonRateLimit(
  ip: string,
  cost = 1,
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const map = getAnonRateMap();
  const now = Date.now();
  if (map.size >= MAX_ANON_RATE_KEYS) {
    for (const [k, v] of map.entries()) {
      if (v.resetAtMs <= now) map.delete(k);
    }
    while (map.size >= MAX_ANON_RATE_KEYS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  const weight = Math.max(1, Math.min(Math.round(cost), MAX_BATCH_SIZE));
  const entry = map.get(ip);
  if (!entry || entry.resetAtMs <= now) {
    if (weight > ANON_MAX_REQUESTS) {
      return { allowed: false, retryAfterSec: Math.ceil(ANON_WINDOW_MS / 1000) };
    }
    map.set(ip, { count: weight, resetAtMs: now + ANON_WINDOW_MS });
    return { allowed: true };
  }
  if (entry.count + weight > ANON_MAX_REQUESTS) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAtMs - now) / 1000)),
    };
  }
  entry.count += weight;
  return { allowed: true };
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
  if (!isMcpEnabled()) {
    return NextResponse.json(
      {
        error:
          "MCP endpoint is disabled until MCP_OAUTH_SECRET, MCP_BEARER_TOKEN, or MCP_REQUIRE_AUTH=false is configured.",
      },
      { status: 503, headers: CORS_HEADERS },
    );
  }
  if (!isMcpOpenAccessEnabled() || Boolean(request.headers.get("authorization")?.trim())) {
    const auth = await verifyMcpBearerRequest(request);
    if (!auth.ok) {
      return unauthorizedResponse(getPublicOrigin(request), auth.reason);
    }
  }
  return new NextResponse(null, {
    status: 405,
    headers: { ...CORS_HEADERS, Allow: "POST, OPTIONS" },
  });
}

export async function DELETE() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  const origin = getPublicOrigin(request);
  const snapshot = await loadPermissionsSnapshot("default");
  const scopes = snapshot.oauthSettings.scopes_supported;
  const hasAuthHeader = Boolean(request.headers.get("authorization")?.trim());
  const mcpEnabled = isMcpEnabled();
  const openAccess = isMcpOpenAccessEnabled();
  const anonEnabled = isAnonymousMcpEnabled(snapshot.oauthPrincipals);

  if (hasAuthHeader && !mcpEnabled) {
    return NextResponse.json(
      { error: "MCP authentication is disabled until MCP_OAUTH_SECRET or MCP_BEARER_TOKEN is configured." },
      { status: 503, headers: CORS_HEADERS },
    );
  }
  if (!hasAuthHeader && !mcpEnabled && !anonEnabled) {
    return NextResponse.json(
      {
        error:
          "MCP endpoint is disabled until MCP_OAUTH_SECRET, MCP_BEARER_TOKEN, or MCP_REQUIRE_AUTH=false is configured.",
      },
      { status: 503, headers: CORS_HEADERS },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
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

  let ctx: McpRequestContext;

  if (hasAuthHeader) {
    // Explicit Authorization header must be valid — never fall back to anonymous or open access.
    const auth = await verifyMcpBearerRequest(request);
    if (!auth.ok) {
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
    // Optional OAuth mode (MCP_REQUIRE_AUTH=false or AI Studio mode without OAuth secrets).
    const headerCid = request.headers.get("x-shimshimma-client-id")?.trim();
    const clientId = headerCid
      ? normalizeClientIdAlias(headerCid).toLowerCase()
      : getDefaultMcpClientId(snapshot.oauthSettings.default_client_id);
    const openRole = getUnauthenticatedMcpRole();
    const openPrincipal: McpPrincipalAuth = {
      provider: openRole === "anonymous" ? "anonymous" : "builtin",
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
    if (!anonEnabled) {
      return unauthorizedResponse(origin, "Authentication required. Sign in via OAuth.", undefined, scopes);
    }
    const batchCost = Array.isArray(body) ? Math.max(1, body.length) : 1;
    const rate = checkAnonRateLimit(getClientIp(request), batchCost);
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: "rate_limited",
          error_description: "Too many unauthenticated requests. Sign in via OAuth or try again later.",
        },
        {
          status: 429,
          headers: {
            ...CORS_HEADERS,
            "Retry-After": String(rate.retryAfterSec),
            "Cache-Control": "no-store",
          },
        },
      );
    }
    const anonPrincipal: McpPrincipalAuth = {
      provider: "anonymous",
      roles: ["anonymous"],
      groups: [],
      subject: null,
      email: null,
    };
    ctx = {
      tenantId: "default",
      clientId: "anonymous",
      origin,
      principal: anonPrincipal,
    };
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
      return new NextResponse(null, { status: 202, headers: CORS_HEADERS });
    }
    return NextResponse.json(responses, {
      status: requiresStepUp ? 401 : 200,
      headers: {
        ...CORS_HEADERS,
        ...(requiresStepUp && isMcpOAuthEnabled()
          ? { "WWW-Authenticate": buildWwwAuthenticateHeader(origin, scopes) }
          : {}),
        "Cache-Control": "no-store",
      },
    });
  }

  const result = await handleMcpJsonRpcMessage(body, ctx);
  if (!result.body) {
    return new NextResponse(null, { status: result.status, headers: CORS_HEADERS });
  }
  if (result.status === 401) {
    const desc = !isMcpOAuthEnabled()
      ? "Authentication required for this shim. OAuth is disabled via MCP_OAUTH_ENABLED=false."
      : mcpEnabled
        ? "Authentication required for this shim."
        : "This shim requires sign-in. Set MCP_OAUTH_SECRET on the server to enable OAuth.";
    return unauthorizedResponse(origin, desc, result.body, scopes);
  }
  return NextResponse.json(result.body, {
    status: result.status,
    headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
  });
}
