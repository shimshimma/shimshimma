import { NextResponse, type NextRequest } from "next/server";

const AMPLIFY_CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.s3.amazonaws.com https://*.s3.*.amazonaws.com",
  "media-src 'self' blob: https://*.s3.amazonaws.com https://*.s3.*.amazonaws.com",
  "font-src 'self' data:",
  "connect-src 'self' https://*.s3.amazonaws.com https://*.s3.*.amazonaws.com",
  "frame-src 'self'",
  "object-src 'self' blob: https://*.s3.amazonaws.com https://*.s3.*.amazonaws.com",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join("; ");

function applySecurityHeaders(response: NextResponse, request: NextRequest): NextResponse {
  const pathname = request.nextUrl.pathname;
  response.headers.set(
    "Content-Security-Policy",
    AMPLIFY_CSP_HEADER,
  );
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (request.nextUrl.protocol === "https:" || forwardedProto === "https") {
    response.headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  }
  response.headers.set("X-Frame-Options", "SAMEORIGIN");
  if (pathname.startsWith("/vendor/three/")) {
    response.headers.set("Access-Control-Allow-Origin", "*");
    response.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  }
  return response;
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isPasswordAuthEnabledEnv(): boolean {
  return (
    process.env.OPERATOR_PASSWORD_AUTH_ENABLED?.trim().toLowerCase() === "true" &&
    Boolean(process.env.OPERATOR_AUTH_PASSWORD?.trim())
  );
}

function isCognitoAuthConfiguredEnv(): boolean {
  const oauthFlag = process.env.MCP_OAUTH_ENABLED?.trim().toLowerCase();
  if (oauthFlag === "false" || oauthFlag === "0" || oauthFlag === "no" || oauthFlag === "off") {
    return false;
  }
  return Boolean(
    process.env.COGNITO_USER_POOL_ID?.trim() &&
      process.env.COGNITO_CLIENT_ID?.trim() &&
      process.env.COGNITO_DOMAIN?.trim(),
  );
}

function hasValidBasicAuth(authHeader: string | null): boolean {
  if (!isPasswordAuthEnabledEnv()) return false;
  const expectedPassword = process.env.OPERATOR_AUTH_PASSWORD?.trim();
  if (!expectedPassword || !authHeader) return false;
  const match = authHeader.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (!match?.[1]) return false;
  let decoded = "";
  try {
    decoded = atob(match[1]);
  } catch {
    return false;
  }
  const sep = decoded.indexOf(":");
  if (sep < 0) return false;
  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  const expectedUser = process.env.OPERATOR_AUTH_USERNAME?.trim() || "admin";
  const userOk = constantTimeEquals(user, expectedUser);
  const passOk = constantTimeEquals(pass, expectedPassword);
  return userOk && passOk;
}

function hasTrustedOidcHeader(request: NextRequest): boolean {
  if (process.env.TRUST_AMPLIFY_OIDC_HEADERS === "false") return false;
  const trustAllowed =
    process.env.TRUST_AMPLIFY_OIDC_HEADERS === "true" ||
    Boolean(process.env.AMPLIFY_ENVIRONMENT_NAME) ||
    process.env.NODE_ENV === "production";
  if (!trustAllowed) return false;
  return Boolean(
    request.headers.get("x-amzn-oidc-identity")?.trim() ||
      request.headers.get("x-amzn-oidc-data")?.trim(),
  );
}

export function shouldRewriteRootToMcp(
  method: string,
  pathname: string,
  headers: { get(name: string): string | null },
): boolean {
  if (pathname !== "/") return false;
  const upperMethod = method.toUpperCase();
  if (upperMethod === "POST") {
    const ct = (headers.get("content-type") ?? "").toLowerCase();
    const hasAuth = Boolean(headers.get("authorization")?.trim());
    const hasMcpSession = Boolean(headers.get("mcp-session-id")?.trim());
    const accept = (headers.get("accept") ?? "").toLowerCase();
    // Next.js Server Actions use the `Next-Action` header — never hijack those.
    if (headers.get("next-action")) return false;
    return ct.includes("application/json") || hasAuth || hasMcpSession || accept.includes("text/event-stream");
  }
  if (upperMethod === "DELETE") {
    return Boolean(headers.get("mcp-session-id")?.trim() || headers.get("authorization")?.trim());
  }
  return false;
}

export function middleware(request: NextRequest) {
  // Rewrite root-URL MCP JSON-RPC requests (e.g. POST /) internally to /mcp
  // so connectors that strip /mcp on reconnect never hit a 404 while GET / still renders Studio.
  if (shouldRewriteRootToMcp(request.method, request.nextUrl.pathname, request.headers)) {
    const mcpUrl = request.nextUrl.clone();
    mcpUrl.pathname = "/mcp";
    return NextResponse.rewrite(mcpUrl);
  }

  if (process.env.MAINTENANCE_MODE === "true") {
    const { pathname } = request.nextUrl;
    const headers = {
      "Cache-Control": "no-store",
      "Retry-After": "3600",
    };

    if (pathname.startsWith("/api/") || pathname === "/health") {
      return NextResponse.json(
        {
          status: "disabled",
          error: "ShimShimma production is currently disabled (MAINTENANCE_MODE=true).",
        },
        { status: 503, headers },
      );
    }

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>ShimShimma — Paused</title>
  <style>
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background-color: #f6eedb; background-image: radial-gradient(rgba(25, 22, 20, 0.05) 1px, transparent 1px); background-size: 16px 16px; color: #191614; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    main { max-width: 460px; background: #fffdf7; border: 1px solid #ddd0b6; border-radius: 12px; padding: 32px; text-align: center; box-shadow: 0 1px 2px rgba(25, 22, 20, 0.07); }
    .mark { margin: 0 auto 14px; display: block; }
    h1 { margin: 0 0 10px; font-size: 24px; font-weight: 600; color: #191614; }
    p { margin: 0; color: #473f36; line-height: 1.55; }
  </style>
</head>
<body>
  <main>
    <svg class="mark" viewBox="0 0 36 28" width="36" height="28" fill="none" aria-hidden="true">
      <path d="M2 24L32 5L34 24H2Z" fill="#e65c24" stroke="#191614" stroke-width="2.5" stroke-linejoin="round" />
      <path d="M10 19H31M16 14.5H31.5M22 10H32" stroke="#191614" stroke-width="1.8" stroke-linecap="round" />
    </svg>
    <h1>ShimShimma is paused</h1>
    <p>This workspace is temporarily paused. Your data and connected files remain intact.</p>
  </main>
</body>
</html>`;

    return new NextResponse(html, {
      status: 503,
      headers: {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
      },
    });
  }

  // By default, `/` renders in read-only guest mode when Cognito, opt-in password auth,
  // or REQUIRE_OPERATOR_AUTH=true is configured, unlocking full editing via the signed
  // HttpOnly session cookie (Cognito by default, or opt-in password / Basic Auth / Amplify OIDC).
  // Set LOCK_PUBLIC_READ=true to enforce a hard 401 wall on `/` instead.
  const authEnabled = Boolean(
    isCognitoAuthConfiguredEnv() ||
      isPasswordAuthEnabledEnv() ||
      process.env.REQUIRE_OPERATOR_AUTH === "true",
  );
  const hardWallEnabled = process.env.LOCK_PUBLIC_READ === "true";

  if (authEnabled && hardWallEnabled) {
    const { pathname, searchParams } = request.nextUrl;
    const isExempt =
      pathname === "/health" ||
      pathname === "/privacy" ||
      pathname === "/connector/login" ||
      pathname === "/api/auth/cognito/login" ||
      pathname === "/mcp" ||
      pathname.startsWith("/mcp/oauth/") ||
      pathname.startsWith("/.well-known/oauth-") ||
      pathname.startsWith("/_next/") ||
      pathname.startsWith("/vendor/") ||
      pathname === "/favicon.ico" ||
      pathname === "/favicon.svg";

    // Signed artifact URLs and session cookies are verified in the Node route handler
    const isSignedArtifactReq =
      pathname.startsWith("/api/artifacts/") &&
      searchParams.has("sig") &&
      searchParams.has("exp");
    const hasSessionCookie = Boolean(request.cookies.get("shimshimma_session")?.value);

    if (
      !isExempt &&
      !isSignedArtifactReq &&
      !hasSessionCookie &&
      !hasTrustedOidcHeader(request) &&
      !hasValidBasicAuth(request.headers.get("authorization"))
    ) {
      if (isPasswordAuthEnabledEnv()) {
        return new NextResponse("Authentication required", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Basic realm="ShimShimma", charset="UTF-8"',
            "Cache-Control": "no-store",
          },
        });
      }
      const accept = request.headers.get("accept") ?? "";
      if (isCognitoAuthConfiguredEnv() && accept.includes("text/html") && !pathname.startsWith("/api/")) {
        const loginUrl = new URL("/api/auth/cognito/login", request.url);
        return applySecurityHeaders(NextResponse.redirect(loginUrl, 302), request);
      }
      return applySecurityHeaders(
        new NextResponse("Authentication required", {
          status: 401,
          headers: { "Cache-Control": "no-store" },
        }),
        request,
      );
    }
  }

  return applySecurityHeaders(NextResponse.next(), request);
}

export const config = {
  matcher: ["/:path*"],
};
