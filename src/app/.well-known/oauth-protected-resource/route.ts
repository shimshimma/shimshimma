// app/.well-known/oauth-protected-resource/route.ts
// RFC 9728 OAuth Protected Resource Metadata for Claude Custom Connectors.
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
      resource: `${origin}/api/mcp`,
      resource_name: "Shim Shimma",
      resource_documentation: "https://shimshimma.github.io/",
      authorization_servers: [origin],
      scopes_supported: oauthSettings.scopes_supported,
      bearer_methods_supported: ["header"],
    },
    { headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
  );
}
