// app/mcp/oauth/token/route.ts
// OAuth 2.1 token endpoint supporting authorization_code (PKCE S256) and refresh_token.
import { NextResponse } from "next/server";
import { createLogger, extractRequestLogContext } from "@/core/logger";
import {
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  isMcpOAuthConfigured,
  isMcpOAuthEnabled,
  verifyDynamicClientSecret,
  verifyRefreshTokenClientId,
} from "@/mcp/auth";
import {
  getOAuthClientRule,
  loadPermissionsSnapshot,
} from "@/mcp/permissions-store";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function parseTokenParams(request: Request): Promise<Record<string, string>> {
  const ct = request.headers.get("content-type")?.toLowerCase() ?? "";
  const out: Record<string, string> = {};
  if (ct.includes("application/json")) {
    const obj = (await request.json()) as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string") out[k] = v;
    }
  } else {
    const text = await request.text();
    const params = new URLSearchParams(text);
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const basicMatch = authHeader.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (basicMatch?.[1]) {
    const decoded = Buffer.from(basicMatch[1], "base64").toString("utf-8");
    const sep = decoded.indexOf(":");
    if (sep >= 0) {
      const basicId = safeDecodeURIComponent(decoded.slice(0, sep));
      const basicSecret = safeDecodeURIComponent(decoded.slice(sep + 1));
      if (!out.client_id && basicId) {
        out.client_id = basicId;
      }
      if (!out.client_secret && basicSecret) {
        out.client_secret = basicSecret;
      }
    }
  }
  return out;
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  const log = createLogger("oauth.token", extractRequestLogContext(request));
  if (!isMcpOAuthEnabled()) {
    log.warn("oauth.token.rejected", { reason: "oauth_disabled", status: 404 });
    return NextResponse.json(
      { error: "oauth_disabled", error_description: "MCP OAuth is disabled via MCP_OAUTH_ENABLED=false." },
      { status: 404, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
    );
  }
  if (!isMcpOAuthConfigured()) {
    log.warn("oauth.token.rejected", { reason: "not_configured", status: 503 });
    return NextResponse.json(
      { error: "server_error", error_description: "MCP OAuth is disabled." },
      { status: 503, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
    );
  }

  const hasBasicAuth = Boolean(request.headers.get("authorization"));
  let params: Record<string, string>;
  try {
    params = await parseTokenParams(request);
  } catch {
    log.warn("oauth.token.rejected", {
      reason: "invalid_request",
      has_basic_auth: hasBasicAuth,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(
      { error: "invalid_request", error_description: "Invalid token request body." },
      { status: 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
    );
  }

  const grantType = params.grant_type ?? "";
  if (params.client_id) {
    const dbClientRule = await getOAuthClientRule("default", params.client_id);
    if (dbClientRule && !dbClientRule.enabled) {
      log.warn("oauth.token.rejected", {
        grant_type: grantType,
        reason: "client_disabled",
        has_client_id: true,
        has_client_secret: Boolean(params.client_secret),
        has_basic_auth: hasBasicAuth,
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
      return NextResponse.json(
        {
          error: "access_denied",
          error_description: "OAuth client has been disabled by an operator.",
        },
        { status: 403, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
      );
    }
  }
  const { oauthSettings } = await loadPermissionsSnapshot("default");
  if (grantType === "authorization_code") {
    if (params.client_id) {
      const secretCheck = verifyDynamicClientSecret(params.client_id, params.client_secret);
      if (!secretCheck.ok) {
        log.warn("oauth.token.rejected", {
          grant_type: grantType,
          reason: secretCheck.error,
          has_client_id: true,
          has_client_secret: Boolean(params.client_secret),
          has_basic_auth: hasBasicAuth,
          duration_ms: Math.max(0, Date.now() - startedAt),
        });
        return NextResponse.json(
          { error: secretCheck.error, error_description: secretCheck.description },
          { status: 401, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
        );
      }
    }
    const res = exchangeAuthorizationCode({
      code: params.code ?? "",
      clientId: params.client_id ?? "",
      clientSecret: params.client_secret,
      redirectUri: params.redirect_uri ?? "",
      codeVerifier: params.code_verifier ?? "",
      accessTokenTtlSec: oauthSettings.access_token_ttl_sec,
      refreshTokenTtlSec: oauthSettings.refresh_token_ttl_sec,
    });
    if (!res.ok) {
      log.warn("oauth.token.rejected", {
        grant_type: grantType,
        client_id: params.client_id || undefined,
        reason: res.error,
        has_client_id: Boolean(params.client_id),
        has_client_secret: Boolean(params.client_secret),
        has_basic_auth: hasBasicAuth,
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
      return NextResponse.json(
        { error: res.error, error_description: res.description },
        { status: res.error === "invalid_client" ? 401 : 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    log.info("oauth.token.issued", {
      grant_type: grantType,
      client_id: params.client_id || undefined,
      scope: res.tokens.scope,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(res.tokens, {
      status: 200,
      headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
    });
  }

  if (grantType === "refresh_token") {
    const effectiveClientId =
      params.client_id || verifyRefreshTokenClientId(params.refresh_token ?? "") || "";
    if (effectiveClientId) {
      const dbClientRule = await getOAuthClientRule("default", effectiveClientId);
      if (dbClientRule && !dbClientRule.enabled) {
        log.warn("oauth.token.rejected", {
          grant_type: grantType,
          reason: "client_disabled",
          has_client_id: Boolean(params.client_id),
          has_client_secret: Boolean(params.client_secret),
          has_basic_auth: hasBasicAuth,
          duration_ms: Math.max(0, Date.now() - startedAt),
        });
        return NextResponse.json(
          {
            error: "access_denied",
            error_description: "OAuth client has been disabled by an operator.",
          },
          { status: 403, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
        );
      }
      const secretCheck = verifyDynamicClientSecret(effectiveClientId, params.client_secret);
      if (!secretCheck.ok) {
        log.warn("oauth.token.rejected", {
          grant_type: grantType,
          reason: secretCheck.error,
          has_client_id: Boolean(params.client_id),
          has_client_secret: Boolean(params.client_secret),
          has_basic_auth: hasBasicAuth,
          duration_ms: Math.max(0, Date.now() - startedAt),
        });
        return NextResponse.json(
          { error: secretCheck.error, error_description: secretCheck.description },
          { status: 401, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
        );
      }
    }
    const res = exchangeRefreshToken({
      refreshToken: params.refresh_token ?? "",
      clientId: params.client_id || undefined,
      clientSecret: params.client_secret,
      accessTokenTtlSec: oauthSettings.access_token_ttl_sec,
      refreshTokenTtlSec: oauthSettings.refresh_token_ttl_sec,
    });
    if (!res.ok) {
      log.warn("oauth.token.rejected", {
        grant_type: grantType,
        client_id: effectiveClientId || undefined,
        reason: res.error,
        has_client_id: Boolean(params.client_id),
        has_client_secret: Boolean(params.client_secret),
        has_basic_auth: hasBasicAuth,
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
      return NextResponse.json(
        { error: res.error, error_description: res.description },
        { status: res.error === "invalid_client" ? 401 : 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    log.info("oauth.token.issued", {
      grant_type: grantType,
      client_id: effectiveClientId || undefined,
      scope: res.tokens.scope,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(res.tokens, {
      status: 200,
      headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
    });
  }

  log.warn("oauth.token.rejected", {
    grant_type: grantType || undefined,
    reason: "unsupported_grant_type",
    has_client_id: Boolean(params.client_id),
    has_client_secret: Boolean(params.client_secret),
    has_basic_auth: hasBasicAuth,
    duration_ms: Math.max(0, Date.now() - startedAt),
  });
  return NextResponse.json(
    {
      error: "unsupported_grant_type",
      error_description: "Only authorization_code and refresh_token are supported.",
    },
    { status: 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
  );
}
