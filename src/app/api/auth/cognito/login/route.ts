// app/api/auth/cognito/login/route.ts
// Starts the Amazon Cognito Hosted UI OAuth 2.1 + PKCE (S256) flow for Studio
// operator sign-in. Reuses the existing /api/mcp/oauth/cognito/callback URL.
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { isAiStudioMode } from "@/core/app-config";
import { createLogger, extractRequestLogContext } from "@/core/logger";
import { getPublicOrigin } from "@/mcp/auth";
import { buildCognitoAuthorizeUrl } from "@/aws/cognito";
import {
  OPERATOR_OIDC_NONCE_COOKIE,
  createOperatorCognitoStateToken,
  isOperatorCognitoAuthConfigured,
} from "@/core/operator-auth";

export const dynamic = "force-dynamic";

function sanitizeReturnTo(raw: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/";
  }
  return trimmed;
}

export async function GET(request: Request) {
  const log = createLogger("auth.cognito", extractRequestLogContext(request));
  const origin = getPublicOrigin(request);
  const fallbackBase = origin || new URL(request.url).origin;

  if (!isOperatorCognitoAuthConfigured()) {
    log.warn("auth.cognito.login_redirect_failed", { reason: "not_configured" });
    return NextResponse.redirect(`${fallbackBase}/?auth_error=cognito_not_configured`, 302);
  }

  const url = new URL(request.url);
  const returnTo = sanitizeReturnTo(url.searchParams.get("next"));
  const cogRedirectUri = `${fallbackBase}/api/mcp/oauth/cognito/callback`;
  const cogCodeVerifier = crypto.randomBytes(32).toString("base64url");
  const cogCodeChallenge = crypto
    .createHash("sha256")
    .update(cogCodeVerifier, "utf-8")
    .digest("base64url");
  const nonce = crypto.randomBytes(24).toString("base64url");
  const nonceHash = crypto.createHash("sha256").update(nonce, "utf-8").digest("base64url");

  const state = createOperatorCognitoStateToken({
    cog_redirect_uri: cogRedirectUri,
    cog_code_verifier: cogCodeVerifier,
    nonce_hash: nonceHash,
    return_to: returnTo,
  });
  const authorizeUrl = state
    ? buildCognitoAuthorizeUrl({
        redirectUri: cogRedirectUri,
        state,
        codeChallenge: cogCodeChallenge,
        scope: "openid email profile",
      })
    : null;

  if (!authorizeUrl) {
    return NextResponse.redirect(`${fallbackBase}/?auth_error=cognito_not_configured`, 302);
  }

  const response = NextResponse.redirect(authorizeUrl, 302);
  log.info("auth.cognito.login_redirect", { return_to: returnTo });
  response.headers.set("Cache-Control", "no-store");
  const aiStudio = isAiStudioMode();
  response.cookies.set(OPERATOR_OIDC_NONCE_COOKIE, nonce, {
    httpOnly: true,
    sameSite: "lax",
    secure: aiStudio || process.env.NODE_ENV === "production",
    path: "/api/mcp/oauth/cognito/callback",
    maxAge: 600,
  });
  return response;
}
