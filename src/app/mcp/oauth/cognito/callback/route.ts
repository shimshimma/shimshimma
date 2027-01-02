// app/mcp/oauth/cognito/callback/route.ts
// Amazon Cognito Hosted UI OAuth callback for both:
//   1. Studio operator sign-in (state prefix `cs_opst_`) — requires Postgres `admin` role
//   2. ShimShimma MCP OAuth 2.1 (state prefix `cs_cst_`) — maps cognito:groups -> MCP roles
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { createLogger, extractRequestLogContext } from "@/core/logger";
import {
  MCP_COGNITO_STATE_COOKIE,
  createAuthorizationCode,
  getCognitoStateCookieName,
  getPublicOrigin,
  isMcpOAuthConfigured,
  isMcpOAuthEnabled,
  verifyCognitoStateCookieBundle,
} from "@/mcp/auth";
import {
  exchangeCognitoAuthorizationCode,
  isCognitoOAuthConfigured,
  verifyCognitoJwt,
} from "@/aws/cognito";
import { loadPermissionsSnapshot } from "@/mcp/permissions-store";
import {
  resolveMcpRolesFromCognitoGroups,
  resolvePrincipalFromDbRules,
} from "@/mcp/policy";
import {
  OPERATOR_OIDC_NONCE_COOKIE,
  SESSION_COOKIE_NAME,
  createOperatorSessionToken,
  extractCookieValue,
  isOperatorCognitoAuthConfigured,
  verifyOperatorCognitoStateToken,
} from "@/core/operator-auth";

export const dynamic = "force-dynamic";

const OPERATOR_SESSION_TTL_SEC = 60 * 60 * 24 * 7;

function constantTimeEqualsUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function clearMcpStateCookie(res: NextResponse, rawState?: string | null): NextResponse {
  res.headers.set("Cache-Control", "no-store");
  const cookieOpts = {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/mcp/oauth/cognito/callback",
    maxAge: 0,
  };
  res.cookies.set(MCP_COGNITO_STATE_COOKIE, "", cookieOpts);
  const perStateCookieName = getCognitoStateCookieName(rawState);
  if (perStateCookieName !== MCP_COGNITO_STATE_COOKIE) {
    res.cookies.set(perStateCookieName, "", cookieOpts);
  }
  return res;
}

function redirectClearingNonce(url: string): NextResponse {
  const res = NextResponse.redirect(url, 302);
  res.headers.set("Cache-Control", "no-store");
  res.cookies.set(OPERATOR_OIDC_NONCE_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/mcp/oauth/cognito/callback",
    maxAge: 0,
  });
  return res;
}

async function handleOperatorCognitoCallback(
  request: Request,
  rawState: string,
  cogCode: string | null,
  cogError: string | null,
): Promise<NextResponse> {
  const log = createLogger("auth.cognito", extractRequestLogContext(request));
  const origin = getPublicOrigin(request) || new URL(request.url).origin;
  const fail = (code: string) => {
    log.warn("auth.cognito.callback_denied", { reason: code });
    return redirectClearingNonce(`${origin}/?auth_error=${encodeURIComponent(code)}`);
  };

  if (!isOperatorCognitoAuthConfigured()) {
    return fail("cognito_not_configured");
  }
  const state = verifyOperatorCognitoStateToken(rawState);
  if (!state) {
    return fail("invalid_state");
  }

  const nonceCookie = extractCookieValue(request.headers.get("cookie"), OPERATOR_OIDC_NONCE_COOKIE);
  if (!nonceCookie) {
    return fail("invalid_state");
  }
  const nonceHash = crypto.createHash("sha256").update(nonceCookie, "utf-8").digest("base64url");
  if (!constantTimeEqualsUtf8(nonceHash, state.nonce_hash)) {
    return fail("invalid_state");
  }

  if (cogError || !cogCode) {
    return fail("cognito_cancelled");
  }

  const exchanged = await exchangeCognitoAuthorizationCode({
    code: cogCode,
    redirectUri: state.cog_redirect_uri,
    codeVerifier: state.cog_code_verifier,
  });
  if (!exchanged.ok) {
    return fail("cognito_failed");
  }

  const tokenToVerify = exchanged.idToken ?? exchanged.accessToken;
  const verified = await verifyCognitoJwt(tokenToVerify);
  if (!verified.ok) {
    return fail("cognito_failed");
  }

  const snapshot = await loadPermissionsSnapshot("default");
  const roles = resolveMcpRolesFromCognitoGroups(
    verified.claims.groups,
    snapshot.oauthPrincipals,
  );
  const resolved = resolvePrincipalFromDbRules({
    principal: {
      provider: "cognito",
      roles,
      groups: verified.claims.groups,
      subject: verified.claims.sub,
      email: verified.claims.email,
    },
    rules: snapshot.oauthPrincipals,
  });
  if (resolved.role !== "admin") {
    return fail("not_admin");
  }

  const displayIdentity =
    verified.claims.email || verified.claims.username || verified.claims.sub;
  const sessionToken = createOperatorSessionToken(displayIdentity, OPERATOR_SESSION_TTL_SEC, {
    provider: "cognito",
  });
  if (!sessionToken) {
    return fail("cognito_failed");
  }

  const safeReturnTo =
    state.return_to.startsWith("/") && !state.return_to.startsWith("//") ? state.return_to : "/";
  const res = redirectClearingNonce(`${origin}${safeReturnTo}`);
  log.info("auth.cognito.callback_ok", {
    groups: verified.claims.groups,
    role: resolved.role,
    return_to: safeReturnTo,
  });
  res.cookies.set(SESSION_COOKIE_NAME, sessionToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: OPERATOR_SESSION_TTL_SEC,
  });
  return res;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const rawState = url.searchParams.get("state");
  const cogCode = url.searchParams.get("code");
  const cogError = url.searchParams.get("error");

  // Handle Studio operator Cognito sign-in before MCP OAuth checks so it works even if MCP OAuth is off.
  if (rawState?.startsWith("cs_opst_")) {
    return handleOperatorCognitoCallback(request, rawState, cogCode, cogError);
  }

  const log = createLogger("oauth.cognito", extractRequestLogContext(request));

  if (!isMcpOAuthEnabled()) {
    log.warn("oauth.cognito.callback_rejected", { reason: "oauth_disabled" });
    return NextResponse.json(
      { error: "oauth_disabled", error_description: "MCP OAuth is disabled via MCP_OAUTH_ENABLED=false." },
      { status: 404 },
    );
  }
  if (!isMcpOAuthConfigured() || !isCognitoOAuthConfigured()) {
    log.warn("oauth.cognito.callback_rejected", { reason: "not_configured" });
    return NextResponse.json(
      { error: "server_error", error_description: "Cognito OAuth is not configured." },
      { status: 503 },
    );
  }

  const cookieHeader = request.headers.get("cookie");
  const perStateCookieName = getCognitoStateCookieName(rawState);
  const perStateCookie =
    perStateCookieName !== MCP_COGNITO_STATE_COOKIE
      ? extractCookieValue(cookieHeader, perStateCookieName)
      : null;
  const legacyStateCookie = extractCookieValue(cookieHeader, MCP_COGNITO_STATE_COOKIE);
  const mcpStateCookie = perStateCookie ?? legacyStateCookie;
  const state = verifyCognitoStateCookieBundle(rawState, mcpStateCookie);

  if (!state) {
    log.warn("oauth.cognito.callback_rejected", {
      reason: "invalid_state",
      has_state_param: Boolean(rawState),
      state_prefix: rawState ? rawState.slice(0, 6) : null,
      has_per_state_cookie: Boolean(perStateCookie),
      has_legacy_cookie: Boolean(legacyStateCookie),
    });
    return clearMcpStateCookie(
      NextResponse.json(
        { error: "invalid_request", error_description: "Invalid or expired Cognito state." },
        { status: 400 },
      ),
      rawState,
    );
  }

  const redirectWithError = (error: string, desc: string) => {
    const target = new URL(state.mcp_redirect_uri);
    target.searchParams.set("error", error);
    target.searchParams.set("error_description", desc.slice(0, 200));
    if (state.mcp_state) target.searchParams.set("state", state.mcp_state);
    return clearMcpStateCookie(NextResponse.redirect(target, 302), rawState);
  };

  if (cogError) {
    log.warn("oauth.cognito.callback_rejected", {
      reason: "cognito_error",
      cog_error: cogError,
    });
    return redirectWithError("access_denied", url.searchParams.get("error_description") ?? cogError);
  }
  if (!cogCode) {
    log.warn("oauth.cognito.callback_rejected", { reason: "missing_code" });
    return redirectWithError("invalid_request", "Missing Cognito authorization code.");
  }

  const exchanged = await exchangeCognitoAuthorizationCode({
    code: cogCode,
    redirectUri: state.cog_redirect_uri,
    codeVerifier: state.cog_code_verifier,
  });
  if (!exchanged.ok) {
    log.warn("oauth.cognito.callback_rejected", {
      reason: "cognito_token_exchange_failed",
      client_id: state.mcp_client_id,
    });
    return redirectWithError("server_error", exchanged.error);
  }

  // Prefer ID token (includes email + cognito:groups); fall back to access token
  const tokenToVerify = exchanged.idToken ?? exchanged.accessToken;
  const verified = await verifyCognitoJwt(tokenToVerify);
  if (!verified.ok) {
    log.warn("oauth.cognito.callback_rejected", {
      reason: "cognito_jwt_verify_failed",
      client_id: state.mcp_client_id,
      detail: verified.reason,
    });
    return redirectWithError("access_denied", verified.reason);
  }

  const snapshot = await loadPermissionsSnapshot("default");
  const roles = resolveMcpRolesFromCognitoGroups(
    verified.claims.groups,
    snapshot.oauthPrincipals,
  );

  const mcpCode = createAuthorizationCode({
    clientId: state.mcp_client_id,
    redirectUri: state.mcp_redirect_uri,
    codeChallenge: state.mcp_code_challenge,
    codeChallengeMethod: state.mcp_code_challenge_method,
    chatClientId: state.chat_client_id,
    scope: state.mcp_scope,
    principal: {
      provider: "cognito",
      roles,
      groups: verified.claims.groups,
      subject: verified.claims.sub,
      email: verified.claims.email,
    },
  });
  if (!mcpCode) {
    log.warn("oauth.cognito.callback_rejected", {
      reason: "code_mint_failed",
      client_id: state.mcp_client_id,
    });
    return redirectWithError("server_error", "Failed to issue MCP authorization code.");
  }

  const target = new URL(state.mcp_redirect_uri);
  target.searchParams.set("code", mcpCode);
  if (state.mcp_state) target.searchParams.set("state", state.mcp_state);
  log.info("oauth.authorize.issued", {
    provider: "cognito",
    client_id: state.mcp_client_id,
    roles,
    groups: verified.claims.groups,
  });
  return clearMcpStateCookie(NextResponse.redirect(target, 302), rawState);
}
