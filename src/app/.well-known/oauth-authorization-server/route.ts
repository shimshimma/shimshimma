// app/.well-known/oauth-authorization-server/route.ts
// RFC 8414 OAuth 2.1 Authorization Server Metadata for ShimShimma MCP.
import { NextResponse } from "next/server";
import { getPublicOrigin, isMcpOAuthEnabled } from "@/mcp/auth";
import { loadPermissionsSnapshot } from "@/mcp/permissions-store";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request: Request) {
  if (!isMcpOAuthEnabled()) {
    return NextResponse.json(
      {
        error: "oauth_disabled",
        error_description: "MCP OAuth is disabled via MCP_OAUTH_ENABLED=false.",
      },
      { status: 404, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
    );
  }
  const origin = getPublicOrigin(request);
  const { oauthSettings } = await loadPermissionsSnapshot("default");
  return NextResponse.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/api/mcp/oauth/authorize`,
      token_endpoint: `${origin}/api/mcp/oauth/token`,
      registration_endpoint: `${origin}/api/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: oauthSettings.scopes_supported,
      service_documentation: "https://shimshimma.github.io/",
    },
    { headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
  );
}
