// app/mcp/oauth/register/route.ts
// RFC 7591 stateless Dynamic Client Registration endpoint for MCP OAuth 2.1.
import { NextResponse } from "next/server";
import { createLogger, extractRequestLogContext } from "@/core/logger";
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
const REGISTER_MAX_PER_IP = 60;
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
  const startedAt = Date.now();
  const log = createLogger("oauth.dcr", extractRequestLogContext(request));
  if (!isMcpOAuthEnabled()) {
    log.warn("oauth.dcr.rejected", { reason: "oauth_disabled", status: 404 });
    return NextResponse.json(
      {
        error: "oauth_disabled",
        error_description: "MCP OAuth is disabled via MCP_OAUTH_ENABLED=false.",
      },
      { status: 404, headers: CORS_HEADERS },
    );
  }
  if (!isMcpOAuthConfigured()) {
    log.warn("oauth.dcr.rejected", { reason: "not_configured", status: 503 });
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
    log.warn("oauth.dcr.rejected", {
      reason: "rate_limited",
      status: 429,
      retry_after_sec: rate.retryAfterSec,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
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
    log.warn("oauth.dcr.rejected", {
      reason: "invalid_json",
      status: 400,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(
      { error: "invalid_client_metadata", error_description: "Invalid JSON body." },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const redirectUris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    log.warn("oauth.dcr.rejected", {
      reason: "too_many_redirect_uris",
      status: 400,
      redirect_uri_count: redirectUris.length,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(
      {
        error: "invalid_client_metadata",
        error_description: `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed.`,
      },
      { status: 400, headers: CORS_HEADERS },
    );
  }
  const clientName = typeof body.client_name === "string" ? body.client_name : undefined;
  const alias = typeof body.alias === "string" ? body.alias : undefined;
  const tokenEndpointAuthMethod =
    typeof body.token_endpoint_auth_method === "string"
      ? body.token_endpoint_auth_method
      : undefined;

  const { oauthSettings } = await loadPermissionsSnapshot("default");
  const reg = registerDynamicClient({
    clientName,
    alias,
    redirectUris,
    allowedRedirectOrigins: oauthSettings.allowed_redirect_origins,
    tokenEndpointAuthMethod,
  });
  if (!reg.ok) {
    log.warn("oauth.dcr.rejected", {
      reason: "invalid_redirect_uri",
      redirect_uri_count: redirectUris.length,
      client_name: clientName,
      error: reg.error,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(
      { error: "invalid_redirect_uri", error_description: reg.error },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  // Persist in Postgres so operators can cap max_role or disable clients from Settings.
  await recordOAuthClientRegistration({
    clientId: reg.clientId,
    clientName: reg.clientName,
    alias: reg.alias,
    redirectUris: reg.redirectUris,
  }).catch(() => {});

  log.info("oauth.dcr.registered", {
    client_id: reg.clientId,
    client_name: reg.clientName,
    alias: reg.alias,
    redirect_uri_count: reg.redirectUris.length,
    auth_method: reg.tokenEndpointAuthMethod,
    duration_ms: Math.max(0, Date.now() - startedAt),
  });

  return NextResponse.json(
    {
      client_id: reg.clientId,
      ...(reg.clientSecret
        ? {
            client_secret: reg.clientSecret,
            client_secret_expires_at: reg.clientSecretExpiresAt ?? 0,
          }
        : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: reg.clientName,
      alias: reg.alias,
      redirect_uris: reg.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: reg.tokenEndpointAuthMethod,
      scope: oauthSettings.scopes_supported.join(" "),
    },
    { status: 201, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
  );
}
