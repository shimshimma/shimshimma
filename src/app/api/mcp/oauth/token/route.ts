// app/api/mcp/oauth/token/route.ts
// OAuth 2.1 token endpoint supporting authorization_code (PKCE S256) and refresh_token.
import { NextResponse } from "next/server";
import {
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  isMcpOAuthConfigured,
  isMcpOAuthEnabled,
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

async function parseTokenParams(request: Request): Promise<Record<string, string>> {
  const ct = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("application/json")) {
    const obj = (await request.json()) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  const text = await request.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export async function POST(request: Request) {
  if (!isMcpOAuthEnabled()) {
    return NextResponse.json(
      { error: "oauth_disabled", error_description: "MCP OAuth is disabled via MCP_OAUTH_ENABLED=false." },
      { status: 404, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
    );
  }
  if (!isMcpOAuthConfigured()) {
    return NextResponse.json(
      { error: "server_error", error_description: "MCP OAuth is disabled." },
      { status: 503, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
    );
  }

  let params: Record<string, string>;
  try {
    params = await parseTokenParams(request);
  } catch {
    return NextResponse.json(
      { error: "invalid_request", error_description: "Invalid token request body." },
      { status: 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
    );
  }

  const grantType = params.grant_type ?? "";
  if (params.client_id) {
    const dbClientRule = await getOAuthClientRule("default", params.client_id);
    if (dbClientRule && !dbClientRule.enabled) {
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
    const res = exchangeAuthorizationCode({
      code: params.code ?? "",
      clientId: params.client_id ?? "",
      redirectUri: params.redirect_uri ?? "",
      codeVerifier: params.code_verifier ?? "",
      accessTokenTtlSec: oauthSettings.access_token_ttl_sec,
      refreshTokenTtlSec: oauthSettings.refresh_token_ttl_sec,
    });
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, error_description: res.description },
        { status: 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
      );
    }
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
        return NextResponse.json(
          {
            error: "access_denied",
            error_description: "OAuth client has been disabled by an operator.",
          },
          { status: 403, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
        );
      }
    }
    const res = exchangeRefreshToken({
      refreshToken: params.refresh_token ?? "",
      clientId: params.client_id || undefined,
      accessTokenTtlSec: oauthSettings.access_token_ttl_sec,
      refreshTokenTtlSec: oauthSettings.refresh_token_ttl_sec,
    });
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, error_description: res.description },
        { status: 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(res.tokens, {
      status: 200,
      headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
    });
  }

  return NextResponse.json(
    {
      error: "unsupported_grant_type",
      error_description: "Only authorization_code and refresh_token are supported.",
    },
    { status: 400, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
  );
}
