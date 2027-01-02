// app/mcp/oauth/authorize/route.ts
// Authorization, sign-in, forced password change, and consent page for ShimShimma Connector.
// Uses Amazon Cognito Hosted UI when COGNITO_* env vars are configured, or
// falls back to OPERATOR_AUTH_PASSWORD / shimshimma_session (including forced password updates).
// Pure inline-styled warm ShimShimma HTML with zero client scripts (strict CSP-safe).
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { pool } from "@/aws/db";
import { buildAliasedClientId } from "@/core/client-alias";
import { createLogger, extractRequestLogContext } from "@/core/logger";
import { friendlyClientName } from "@/core/ui-labels";
import {
  checkLoginRateLimit,
  clearLoginFailures,
  recordLoginFailure,
} from "@/core/login-rate-limit";
import {
  MCP_COGNITO_STATE_COOKIE,
  createAuthorizationCode,
  createCognitoStateCookieBundle,
  createConsentCsrfToken,
  getCognitoStateCookieName,
  getPublicOrigin,
  inferMcpChatClientId,
  isMcpOAuthConfigured,
  isMcpOAuthEnabled,
  isRedirectUriAllowedForClient,
  verifyConsentCsrfToken,
  verifyDynamicClientId,
} from "@/mcp/auth";
import {
  buildCognitoAuthorizeUrl,
  getCognitoConfig,
  isCognitoOAuthConfigured,
} from "@/aws/cognito";
import {
  getOAuthClientRule,
  loadPermissionsSnapshot,
} from "@/mcp/permissions-store";
import {
  completeOperatorPasswordChange,
  completeOperatorPasswordChangeFromChallenge,
  createPasswordChangeChallengeToken,
  isHeaderStoreOperatorAuthorized,
  isOperatorPasswordAuthEnabled,
  isOperatorPasswordChangeRequired,
  verifyOperatorCredentials,
  verifyPasswordChangeChallengeToken,
} from "@/core/operator-auth";

export const dynamic = "force-dynamic";

function safeOriginOf(uri: string): string | undefined {
  if (!uri) return undefined;
  try {
    return new URL(uri).origin;
  } catch {
    return undefined;
  }
}

function buildConsentHtmlHeaders(useCognito: boolean): Record<string, string> {
  let formAction = "'self'";
  if (useCognito) {
    const cogDomain = getCognitoConfig()?.domain;
    const cogOrigin = cogDomain ? safeOriginOf(cogDomain) : undefined;
    if (cogOrigin) {
      formAction = `'self' ${cogOrigin}`;
    }
  }
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action ${formAction}`,
  };
}

async function loadRegisteredClientIds(): Promise<string[]> {
  try {
    const res = await pool.query<{ client_id: string }>(
      `SELECT client_id FROM public.client_profiles WHERE tenant_id = 'default' ORDER BY client_id ASC LIMIT 100`,
    );
    return res.rows.map((r) => r.client_id).filter(Boolean);
  } catch {
    return [];
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const WEDGE_MARK_SVG = `<svg viewBox="0 0 36 28" width="26" height="20" fill="none" aria-hidden="true"><path d="M2 24L32 5L34 24H2Z" fill="#e65c24" stroke="#191614" stroke-width="2.5" stroke-linejoin="round"/><path d="M10 19H31M16 14.5H31.5M22 10H32" stroke="#191614" stroke-width="1.8" stroke-linecap="round"/></svg>`;

const SHARED_AUTH_STYLES = `
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; background-color: #f6eedb; background-image: radial-gradient(rgba(25, 22, 20, 0.05) 1px, transparent 1px); background-size: 16px 16px; color: #191614; display: grid; place-items: center; min-height: 100vh; padding: 24px; box-sizing: border-box; }
  main { width: 100%; max-width: 440px; background: #fffdf7; border: 1px solid #ddd0b6; border-radius: 12px; padding: 28px; box-shadow: 0 1px 2px rgba(25, 22, 20, 0.07); }
  .brand { display: flex; align-items: center; gap: 9px; margin-bottom: 10px; }
  .eyebrow { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: #6b5f52; }
  h1 { margin: 0 0 8px; font-weight: 600; font-size: 24px; letter-spacing: -0.02em; color: #191614; }
  p { margin: 0 0 16px; color: #473f36; font-size: 14px; line-height: 1.5; }
  .hint { background: #ece0c4; border: 1px solid #ddd0b6; border-radius: 7px; padding: 10px 12px; color: #191614; font-size: 13px; }
  .warn { background: #fef4d3; border: 1px solid #f3c94c; border-radius: 7px; padding: 10px 12px; color: #9a5b08; font-size: 13px; margin-bottom: 14px; }
  .err { background: #fde8e6; border: 1px solid #f2b8b5; color: #b42318; border-radius: 7px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; }
  .rules { margin: 0 0 14px; padding: 10px 12px 10px 26px; background: #fbf5e6; border: 1px solid #ddd0b6; border-radius: 7px; color: #473f36; font-size: 12.5px; line-height: 1.6; }
  form { display: grid; gap: 12px; }
  label { display: grid; gap: 5px; font-size: 13px; font-weight: 500; color: #191614; }
  input, select { width: 100%; box-sizing: border-box; padding: 9px 11px; border: 1px solid #bfae8e; border-radius: 7px; background: #fffdf7; font-size: 14px; color: #191614; }
  input:focus { outline: 2px solid #c94a17; outline-offset: 1px; border-color: #c94a17; }
  .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
  button { padding: 9px 16px; border-radius: 7px; font-size: 13.5px; font-weight: 600; cursor: pointer; border: 1px solid #bfae8e; background: #fffdf7; color: #191614; min-height: 40px; }
  button.primary { background: #c94a17; border-color: #c94a17; color: #fffdf7; }
  button.primary:hover { background: #a93c11; border-color: #a93c11; }
  .meta { margin-top: 14px; font-size: 12px; color: #6b5f52; word-break: break-all; }
`;

function renderConsentPage(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  csrf: string;
  useCognito: boolean;
  alreadySignedIn: boolean;
  defaultChatClientId: string;
  registeredClientIds: string[];
  forcePasswordChange?: boolean;
  error?: string;
}): string {
  const errBlock = params.error
    ? `<div class="err" role="alert">${escapeHtml(params.error)}</div>`
    : "";
  const forceHint = params.forcePasswordChange
    ? `<div class="warn" role="status">A temporary password is active. Sign in below to set your permanent password and finish connecting.</div>`
    : "";
  const detectedLabel = friendlyClientName(params.defaultChatClientId);
  const authBlock = params.useCognito
    ? `<p class="hint">Assistant: <strong>${escapeHtml(detectedLabel)}</strong>. Sign in with <strong>Amazon Cognito</strong> to apply your workspace permissions. If you have a temporary password, Cognito will prompt you to set a new password during sign-in.</p>`
    : params.alreadySignedIn && !params.forcePasswordChange
      ? `<p class="hint">Signed in as workspace admin. Click Authorize to link this connector.</p>`
      : `<label>Username<input name="username" autocomplete="username" placeholder="Admin username" required /></label>
         <label>${params.forcePasswordChange ? "Temporary password" : "Password"}<input name="password" type="password" autocomplete="current-password" placeholder="${params.forcePasswordChange ? "Temporary password" : "Password"}" required /></label>`;

  const datalistHtml = params.registeredClientIds
    .map((id) => `<option value="${escapeHtml(id)}"></option>`)
    .join("");
  const clientField = params.useCognito
    ? `<input type="hidden" name="chat_client_id" value="${escapeHtml(params.defaultChatClientId)}" />`
    : `<label>Assistant profile
        <input name="chat_client_id" list="client-choices" value="${escapeHtml(params.defaultChatClientId)}" maxlength="64" required />
        <datalist id="client-choices">${datalistHtml}</datalist>
      </label>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Sign in — Shim Shimma</title>
  <style>${SHARED_AUTH_STYLES}</style>
</head>
<body>
  <main>
    <div class="brand">${WEDGE_MARK_SVG}<div class="eyebrow">Shim Shimma</div></div>
    <h1>Connect ${escapeHtml(params.clientName)}</h1>
    <p>Sign in to grant access to your Shim Shimma tools according to your workspace permissions.</p>
    ${forceHint}
    ${errBlock}
    <form method="POST" action="/mcp/oauth/authorize">
      <input type="hidden" name="step" value="authorize" />
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="csrf" value="${escapeHtml(params.csrf)}" />
      <input type="hidden" name="force_password_change" value="${params.forcePasswordChange ? "1" : ""}" />
      ${clientField}
      ${authBlock}
      <div class="actions">
        <button type="submit" name="decision" value="deny">Cancel</button>
        <button type="submit" name="decision" value="allow" class="primary">${params.useCognito ? "Continue to sign in" : params.forcePasswordChange ? "Continue to password update" : "Sign in & connect"}</button>
      </div>
    </form>
    <div class="meta">Return destination: ${escapeHtml(params.redirectUri)}</div>
  </main>
</body>
</html>`;
}

function renderPasswordChangePage(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  csrf: string;
  chatClientId: string;
  username: string;
  challengeToken?: string;
  requireCurrentPassword?: boolean;
  error?: string;
}): string {
  const errBlock = params.error
    ? `<div class="err" role="alert">${escapeHtml(params.error)}</div>`
    : "";
  const currentFields = params.requireCurrentPassword
    ? `<label>Username<input name="username" autocomplete="username" value="${escapeHtml(params.username)}" placeholder="Admin username" required /></label>
       <label>Current or temporary password<input name="current_password" type="password" autocomplete="current-password" required /></label>`
    : `<input type="hidden" name="username" value="${escapeHtml(params.username)}" />
       <input type="hidden" name="challenge_token" value="${escapeHtml(params.challengeToken ?? "")}" />`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Change Password — Shim Shimma</title>
  <style>${SHARED_AUTH_STYLES}</style>
</head>
<body>
  <main>
    <div class="brand">${WEDGE_MARK_SVG}<div class="eyebrow">Shim Shimma · Security Update</div></div>
    <h1>Set a new password</h1>
    <p>Update your temporary password before connecting <strong>${escapeHtml(params.clientName)}</strong>.</p>
    ${errBlock}
    <ul class="rules">
      <li>At least 12 characters long</li>
      <li>Include uppercase, lowercase, a number, and a symbol</li>
      <li>Must be different from your temporary password</li>
    </ul>
    <form method="POST" action="/mcp/oauth/authorize">
      <input type="hidden" name="step" value="change_password" />
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="csrf" value="${escapeHtml(params.csrf)}" />
      <input type="hidden" name="chat_client_id" value="${escapeHtml(params.chatClientId)}" />
      ${currentFields}
      <label>New password
        <input name="new_password" type="password" autocomplete="new-password" minlength="12" required />
      </label>
      <label>Confirm new password
        <input name="confirm_password" type="password" autocomplete="new-password" minlength="12" required />
      </label>
      <div class="actions">
        <button type="submit" name="decision" value="deny">Cancel</button>
        <button type="submit" name="decision" value="allow" class="primary">Update password &amp; connect</button>
      </div>
    </form>
    <div class="meta">Account: ${escapeHtml(params.username || "Admin")} · Destination: ${escapeHtml(params.redirectUri)}</div>
  </main>
</body>
</html>`;
}

export async function GET(request: Request) {
  const log = createLogger("oauth.authorize", extractRequestLogContext(request));
  if (!isMcpOAuthEnabled()) {
    log.warn("oauth.authorize.rejected", { method: "GET", reason: "oauth_disabled" });
    return NextResponse.json(
      { error: "oauth_disabled", error_description: "Connector sign-in is currently disabled." },
      { status: 404 },
    );
  }
  const useCognito = isCognitoOAuthConfigured();
  if (!isMcpOAuthConfigured() || (!useCognito && !isOperatorPasswordAuthEnabled())) {
    log.warn("oauth.authorize.rejected", { method: "GET", reason: "not_configured" });
    return NextResponse.json(
      {
        error: "server_error",
        error_description:
          "Connector sign-in requires a signing secret plus either Amazon Cognito or opt-in password auth (OPERATOR_PASSWORD_AUTH_ENABLED=true).",
      },
      { status: 503 },
    );
  }

  const url = new URL(request.url);
  const responseType = url.searchParams.get("response_type") ?? "";
  const clientId = url.searchParams.get("client_id") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const codeChallenge = url.searchParams.get("code_challenge") ?? "";
  const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
  const forcePasswordChangeParam =
    url.searchParams.get("force_password_change") === "1" ||
    url.searchParams.get("challenge") === "NEW_PASSWORD_REQUIRED";
  const { oauthSettings } = await loadPermissionsSnapshot("default");
  const scope = url.searchParams.get("scope") ?? oauthSettings.scopes_supported.join(" ");

  if (responseType !== "code") {
    log.warn("oauth.authorize.rejected", {
      method: "GET",
      reason: "unsupported_response_type",
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json({ error: "unsupported_response_type" }, { status: 400 });
  }
  const client = verifyDynamicClientId(clientId);
  if (!client) {
    log.warn("oauth.authorize.rejected", {
      method: "GET",
      reason: "invalid_client",
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json({ error: "invalid_client" }, { status: 400 });
  }
  const dbClientRule = await getOAuthClientRule("default", clientId);
  if (dbClientRule && !dbClientRule.enabled) {
    log.warn("oauth.authorize.rejected", {
      method: "GET",
      reason: "client_disabled",
      client_name: client.name,
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json(
      { error: "access_denied", error_description: "Connected app has been disabled by an admin." },
      { status: 403 },
    );
  }
  if (!isRedirectUriAllowedForClient(client, redirectUri, oauthSettings.allowed_redirect_origins)) {
    log.warn("oauth.authorize.rejected", {
      method: "GET",
      reason: "invalid_redirect_uri",
      client_name: client.name,
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json({ error: "invalid_redirect_uri" }, { status: 400 });
  }
  if (!codeChallenge || codeChallengeMethod !== "S256") {
    log.warn("oauth.authorize.rejected", {
      method: "GET",
      reason: "missing_pkce",
      client_name: client.name,
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json(
      { error: "invalid_request", error_description: "S256 code_challenge is required." },
      { status: 400 },
    );
  }

  const csrf = createConsentCsrfToken() ?? "";
  const baseFamily = inferMcpChatClientId({
    redirectUri,
    clientName: client.name,
  });
  const defaultChatClientId = buildAliasedClientId(baseFamily, dbClientRule?.alias || client.alias);
  const displayClientName = friendlyClientName(defaultChatClientId);
  const forcePasswordChange = !useCognito && (forcePasswordChangeParam || isOperatorPasswordChangeRequired());

  if (!useCognito && forcePasswordChangeParam) {
    const html = renderPasswordChangePage({
      clientName: displayClientName,
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      scope,
      csrf,
      chatClientId: defaultChatClientId,
      username: "",
      requireCurrentPassword: true,
    });
    return new NextResponse(html, { status: 200, headers: buildConsentHtmlHeaders(false) });
  }

  const registeredClientIds = useCognito ? [] : await loadRegisteredClientIds();
  const html = renderConsentPage({
    clientName: displayClientName,
    clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    scope,
    csrf,
    useCognito,
    alreadySignedIn: !useCognito && isHeaderStoreOperatorAuthorized(request.headers),
    defaultChatClientId,
    registeredClientIds,
    forcePasswordChange,
  });

  return new NextResponse(html, {
    status: 200,
    headers: buildConsentHtmlHeaders(useCognito),
  });
}

export async function POST(request: Request) {
  const log = createLogger("oauth.authorize", extractRequestLogContext(request));
  if (!isMcpOAuthEnabled()) {
    log.warn("oauth.authorize.rejected", { method: "POST", reason: "oauth_disabled" });
    return NextResponse.json(
      { error: "oauth_disabled", error_description: "Connector sign-in is currently disabled." },
      { status: 404 },
    );
  }
  const useCognito = isCognitoOAuthConfigured();
  if (!isMcpOAuthConfigured() || (!useCognito && !isOperatorPasswordAuthEnabled())) {
    log.warn("oauth.authorize.rejected", { method: "POST", reason: "not_configured" });
    return NextResponse.json({ error: "server_error" }, { status: 503 });
  }

  const form = await request.formData();
  const str = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };

  const step = str("step") || "authorize";
  const clientId = str("client_id");
  const redirectUri = str("redirect_uri");
  const state = str("state");
  const codeChallenge = str("code_challenge");
  const codeChallengeMethod = str("code_challenge_method");
  const { oauthSettings } = await loadPermissionsSnapshot("default");
  const scope = str("scope") || oauthSettings.scopes_supported.join(" ");
  const csrf = str("csrf");
  const decision = str("decision");
  const forcePasswordChangeFlag = str("force_password_change") === "1";
  const client = verifyDynamicClientId(clientId);
  if (!client || !isRedirectUriAllowedForClient(client, redirectUri, oauthSettings.allowed_redirect_origins)) {
    log.warn("oauth.authorize.rejected", {
      method: "POST",
      reason: client ? "invalid_redirect_uri" : "invalid_client",
      client_name: client?.name,
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json({ error: "invalid_client" }, { status: 400 });
  }
  const baseFamily = inferMcpChatClientId({
    redirectUri,
    clientName: client.name,
  });
  const dbClientRule = await getOAuthClientRule("default", clientId);
  const chatClientId =
    str("chat_client_id").trim() ||
    buildAliasedClientId(baseFamily, dbClientRule?.alias || client.alias);
  const displayClientName = friendlyClientName(chatClientId);
  if (dbClientRule && !dbClientRule.enabled) {
    log.warn("oauth.authorize.rejected", {
      method: "POST",
      reason: "client_disabled",
      client_name: displayClientName,
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json(
      { error: "access_denied", error_description: "Connected app has been disabled by an admin." },
      { status: 403 },
    );
  }
  if (!verifyConsentCsrfToken(csrf)) {
    log.warn("oauth.authorize.rejected", {
      method: "POST",
      reason: "expired_csrf",
      client_name: displayClientName,
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json(
      { error: "invalid_request", error_description: "Expired sign-in form. Please retry from your assistant." },
      { status: 400 },
    );
  }

  if (decision === "deny") {
    log.info("oauth.authorize.denied", { client_name: displayClientName });
    const target = new URL(redirectUri);
    target.searchParams.set("error", "access_denied");
    if (state) target.searchParams.set("state", state);
    return NextResponse.redirect(target, 302);
  }

  // Handle Step 2: Forced password change submission
  if (!useCognito && step === "change_password") {
    const challengeToken = str("challenge_token");
    const username = str("username").trim();
    const currentPassword = str("current_password");
    const newPassword = str("new_password");
    const confirmPassword = str("confirm_password");

    const rerenderError = (error: string, status = 400) => {
      const html = renderPasswordChangePage({
        clientName: displayClientName,
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        csrf: createConsentCsrfToken() ?? "",
        chatClientId,
        username,
        challengeToken: challengeToken || undefined,
        requireCurrentPassword: !challengeToken,
        error,
      });
      return new NextResponse(html, { status, headers: buildConsentHtmlHeaders(false) });
    };

    if (newPassword !== confirmPassword) {
      return rerenderError("New password and confirmation do not match.");
    }

    if (challengeToken) {
      const verified = verifyPasswordChangeChallengeToken(challengeToken);
      if (
        !verified ||
        verified.clientId !== clientId ||
        verified.redirectUri !== redirectUri
      ) {
        return rerenderError("Your password update session expired. Please restart sign-in.", 401);
      }
      const res = completeOperatorPasswordChangeFromChallenge(verified.username, newPassword);
      if (!res.ok) {
        return rerenderError(res.reason);
      }
    } else {
      const ip =
        request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        request.headers.get("x-real-ip")?.trim() ||
        "local";
      const rateKey = `mcp_oauth:${ip}:${username.toLowerCase()}`;
      const limit = checkLoginRateLimit(rateKey);
      if (!limit.allowed) {
        return rerenderError("Too many failed attempts. Please wait a few minutes and try again.", 429);
      }
      const res = completeOperatorPasswordChange(username, currentPassword, newPassword);
      if (!res.ok) {
        if (res.reason.includes("incorrect")) recordLoginFailure(rateKey);
        return rerenderError(res.reason, res.reason.includes("incorrect") ? 401 : 400);
      }
      clearLoginFailures(rateKey);
    }

    const code = createAuthorizationCode({
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      chatClientId,
      scope,
      principal: { provider: "builtin", roles: ["admin"], groups: [] },
    });
    if (!code) {
      log.warn("oauth.authorize.rejected", {
        method: "POST",
        reason: "code_mint_failed",
        client_name: displayClientName,
        redirect_origin: safeOriginOf(redirectUri),
      });
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);
    return NextResponse.redirect(target, 302);
  }

  // Amazon Cognito Hosted UI sign-in (Cognito natively handles NEW_PASSWORD_REQUIRED challenges)
  if (useCognito) {
    const origin = getPublicOrigin(request);
    const cogRedirectUri = `${origin}/mcp/oauth/cognito/callback`;
    const cogCodeVerifier = crypto.randomBytes(32).toString("base64url");
    const cogCodeChallenge = crypto
      .createHash("sha256")
      .update(cogCodeVerifier, "utf-8")
      .digest("base64url");

    const bundle = createCognitoStateCookieBundle({
      mcp_client_id: clientId,
      mcp_redirect_uri: redirectUri,
      mcp_state: state,
      mcp_code_challenge: codeChallenge,
      mcp_code_challenge_method: codeChallengeMethod,
      mcp_scope: scope,
      chat_client_id: chatClientId,
      cog_redirect_uri: cogRedirectUri,
      cog_code_verifier: cogCodeVerifier,
    });
    const authorizeUrl = bundle
      ? buildCognitoAuthorizeUrl({
          redirectUri: cogRedirectUri,
          state: bundle.stateNonce,
          codeChallenge: cogCodeChallenge,
          scope: "openid email profile",
        })
      : null;

    if (!bundle || !authorizeUrl) {
      log.warn("oauth.authorize.rejected", {
        method: "POST",
        reason: "missing_cognito_url",
        client_name: displayClientName,
        redirect_origin: safeOriginOf(redirectUri),
      });
      return NextResponse.json(
        { error: "server_error", error_description: "Unable to build sign-in URL." },
        { status: 503 },
      );
    }
    const res = NextResponse.redirect(authorizeUrl, 302);
    res.headers.set("Cache-Control", "no-store");
    const cookieOpts = {
      httpOnly: true,
      sameSite: "lax" as const,
      secure: process.env.NODE_ENV === "production",
      path: "/mcp/oauth/cognito/callback",
      maxAge: 900,
    };
    const perStateCookieName = getCognitoStateCookieName(bundle.stateNonce);
    if (perStateCookieName !== MCP_COGNITO_STATE_COOKIE) {
      res.cookies.set(perStateCookieName, bundle.cookieToken, cookieOpts);
    }
    res.cookies.set(MCP_COGNITO_STATE_COOKIE, bundle.cookieToken, cookieOpts);
    log.info("oauth.authorize.cognito_redirect", {
      client_name: displayClientName,
      chat_client_id: chatClientId,
    });
    return res;
  }

  // Built-in workspace password sign-in
  const mustChangePassword = forcePasswordChangeFlag || isOperatorPasswordChangeRequired();
  const alreadySignedIn = isHeaderStoreOperatorAuthorized(request.headers);
  if (!alreadySignedIn || mustChangePassword) {
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip")?.trim() ||
      "local";
    const username = str("username").trim();
    const password = str("password");
    const rateKey = `mcp_oauth:${ip}:${username.toLowerCase()}`;
    const limit = checkLoginRateLimit(rateKey);
    if (!limit.allowed) {
      log.warn("oauth.authorize.rejected", {
        method: "POST",
        reason: "rate_limited",
        client_name: displayClientName,
        redirect_origin: safeOriginOf(redirectUri),
      });
      const html = renderConsentPage({
        clientName: displayClientName,
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        csrf: createConsentCsrfToken() ?? "",
        useCognito: false,
        alreadySignedIn: false,
        defaultChatClientId: chatClientId,
        registeredClientIds: await loadRegisteredClientIds(),
        forcePasswordChange: mustChangePassword,
        error: "Too many failed attempts. Please wait a few minutes and try again.",
      });
      return new NextResponse(html, {
        status: 429,
        headers: buildConsentHtmlHeaders(false),
      });
    }

    if (!verifyOperatorCredentials(username, password)) {
      recordLoginFailure(rateKey);
      log.warn("oauth.authorize.rejected", {
        method: "POST",
        reason: "invalid_credentials",
        client_name: displayClientName,
        redirect_origin: safeOriginOf(redirectUri),
      });
      const html = renderConsentPage({
        clientName: displayClientName,
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        csrf: createConsentCsrfToken() ?? "",
        useCognito: false,
        alreadySignedIn: false,
        defaultChatClientId: chatClientId,
        registeredClientIds: await loadRegisteredClientIds(),
        forcePasswordChange: mustChangePassword,
        error: "Incorrect username or password.",
      });
      return new NextResponse(html, {
        status: 401,
        headers: buildConsentHtmlHeaders(false),
      });
    }
    clearLoginFailures(rateKey);

    if (mustChangePassword) {
      const challengeToken = createPasswordChangeChallengeToken({
        username,
        clientId,
        redirectUri,
      });
      const html = renderPasswordChangePage({
        clientName: displayClientName,
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        csrf: createConsentCsrfToken() ?? "",
        chatClientId,
        username,
        challengeToken: challengeToken ?? undefined,
        requireCurrentPassword: !challengeToken,
      });
      return new NextResponse(html, {
        status: 200,
        headers: buildConsentHtmlHeaders(false),
      });
    }
  }

  const code = createAuthorizationCode({
    clientId,
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    chatClientId,
    scope,
    principal: { provider: "builtin", roles: ["admin"], groups: [] },
  });
  if (!code) {
    log.warn("oauth.authorize.rejected", {
      method: "POST",
      reason: "code_mint_failed",
      client_name: displayClientName,
      redirect_origin: safeOriginOf(redirectUri),
    });
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);
  return NextResponse.redirect(target, 302);
}
