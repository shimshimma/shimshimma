import { NextResponse, type NextRequest } from "next/server";
import { isAiStudioMode } from "@/core/app-config";

const AMPLIFY_CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join("; ");

const AISTUDIO_CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://apis.google.com https://www.gstatic.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.googleusercontent.com",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebaseapp.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
  "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com",
].join("; ");

function applySecurityHeaders(response: NextResponse, request: NextRequest): NextResponse {
  const pathname = request.nextUrl.pathname;
  const aiStudio = isAiStudioMode();
  response.headers.set(
    "Content-Security-Policy",
    aiStudio ? AISTUDIO_CSP_HEADER : AMPLIFY_CSP_HEADER,
  );
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (request.nextUrl.protocol === "https:" || forwardedProto === "https") {
    response.headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  }
  if (!aiStudio) {
    response.headers.set("X-Frame-Options", "SAMEORIGIN");
  }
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

export function middleware(request: NextRequest) {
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
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: #eceff3; color: #0f172a; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    main { max-width: 460px; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 12px; padding: 32px; text-align: center; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06); }
    h1 { margin: 0 0 10px; font-size: 24px; font-weight: 600; color: #0f172a; }
    p { margin: 0; color: #334155; line-height: 1.55; }
  </style>
</head>
<body>
  <main>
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
      pathname === "/api/mcp" ||
      pathname.startsWith("/api/mcp/oauth/") ||
      pathname.startsWith("/.well-known/oauth-") ||
      pathname.startsWith("/_next/") ||
      pathname.startsWith("/vendor/") ||
      pathname === "/favicon.ico";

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
