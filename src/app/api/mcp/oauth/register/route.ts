// app/api/mcp/oauth/register/route.ts
// RFC 7591 stateless Dynamic Client Registration endpoint for MCP OAuth 2.1.
import { NextResponse } from "next/server";
import { isMcpOAuthConfigured, isMcpOAuthEnabled, registerDynamicClient } from "@/mcp/auth";
import {
  loadPermissionsSnapshot,
  recordOAuthClientRegistration,
} from "@/mcp/permissions-store";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const REGISTER_WINDOW_MS = 15 * 60 * 1000;
const REGISTER_MAX_PER_IP = 20;
const REGISTER_MAX_KEYS = 2_000;
const MAX_REDIRECT_URIS = 10;

const g = globalThis as typeof globalThis & {
  __shimshimmaRegisterRate?: Map<string, { count: number; resetAtMs: number }>;
};

function checkRegisterRateLimit(
  request: Request,
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  if (!g.__shimshimmaRegisterRate) {
    g.__shimshimmaRegisterRate = new Map();
  }
  const map = g.__shimshimmaRegisterRate;
  const now = Date.now();
  if (map.size >= REGISTER_MAX_KEYS) {
    for (const [k, v] of map.entries()) {
      if (v.resetAtMs <= now) map.delete(k);
    }
    while (map.size >= REGISTER_MAX_KEYS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown";
  const entry = map.get(ip);
  if (!entry || entry.resetAtMs <= now) {
    map.set(ip, { count: 1, resetAtMs: now + REGISTER_WINDOW_MS });
    return { allowed: true };
  }
  if (entry.count >= REGISTER_MAX_PER_IP) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAtMs - now) / 1000)),
    };
  }
  entry.count += 1;
  return { allowed: true };
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  if (!isMcpOAuthEnabled()) {
    return NextResponse.json(
      {
        error: "oauth_disabled",
        error_description: "MCP OAuth is disabled via MCP_OAUTH_ENABLED=false.",
      },
      { status: 404, headers: CORS_HEADERS },
    );
  }
  if (!isMcpOAuthConfigured()) {
    return NextResponse.json(
      {
        error: "server_error",
        error_description: "MCP OAuth is disabled until MCP_OAUTH_SECRET is configured.",
      },
      { status: 503, headers: CORS_HEADERS },
    );
  }

  const rate = checkRegisterRateLimit(request);
  if (!rate.allowed) {
    return NextResponse.json(
      {
        error: "rate_limited",
        error_description: "Too many client registrations. Please try again later.",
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

  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected JSON object");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: "invalid_client_metadata", error_description: "Invalid JSON body." },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const redirectUris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    return NextResponse.json(
      {
        error: "invalid_client_metadata",
        error_description: `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed.`,
      },
      { status: 400, headers: CORS_HEADERS },
    );
  }
  const clientName = typeof body.client_name === "string" ? body.client_name : undefined;

  const { oauthSettings } = await loadPermissionsSnapshot("default");
  const reg = registerDynamicClient({
    clientName,
    redirectUris,
    allowedRedirectOrigins: oauthSettings.allowed_redirect_origins,
  });
  if (!reg.ok) {
    return NextResponse.json(
      { error: "invalid_redirect_uri", error_description: reg.error },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  // Persist in Postgres so operators can cap max_role or disable clients from Settings.
  await recordOAuthClientRegistration({
    clientId: reg.clientId,
    clientName: reg.clientName,
    redirectUris: reg.redirectUris,
  }).catch(() => {});

  return NextResponse.json(
    {
      client_id: reg.clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: reg.clientName,
      redirect_uris: reg.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: oauthSettings.scopes_supported.join(" "),
    },
    { status: 201, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
  );
}
