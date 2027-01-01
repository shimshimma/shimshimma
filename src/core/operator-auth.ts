// lib/operator-auth.ts
// Optional operator authentication for ShimShimma Studio UI, Server Actions,
// and artifact downloads. Supports:
//   1. Amazon Cognito Hosted UI OAuth 2.1 + PKCE (default when COGNITO_* is set; requires admin role in Postgres)
//   2. AWS Amplify Gen 3 employee-only OIDC headers (x-amzn-oidc-identity / data)
//   3. Opt-in username/password session cookie & HTTP Basic Auth (requires OPERATOR_PASSWORD_AUTH_ENABLED=true)
//   4. Short-lived HMAC-SHA256 signed query tokens for artifact downloads (?sig=&exp=)
//
// When Cognito, opt-in password auth, or REQUIRE_OPERATOR_AUTH=true is configured,
// unauthenticated visitors can still browse the control plane in read-only mode
// (unless LOCK_PUBLIC_READ=true is set to enforce a hard 401 wall in middleware).
// When none are configured, operator auth is disabled (zero-config local/dev ergonomics).
import crypto from "node:crypto";
import { isCognitoOAuthConfigured } from "@/aws/cognito";

export const SESSION_COOKIE_NAME = "shimshimma_session";
export const OPERATOR_OIDC_NONCE_COOKIE = "shimshimma_oidc_nonce";

export interface OperatorAuthStatus {
  configured: boolean;
  mode: "cognito" | "oidc" | "basic" | "disabled";
  require_auth: boolean;
  detail: string;
}

export interface OperatorSessionState {
  authConfigured: boolean;
  canEdit: boolean;
  canSignInWithCognito: boolean;
  canSignInWithPassword: boolean;
  authMethod: "open" | "oidc" | "cognito" | "session" | "basic" | "readonly";
  username: string | null;
}

export function isOperatorPasswordAuthEnabled(): boolean {
  const flag = process.env.OPERATOR_PASSWORD_AUTH_ENABLED?.trim().toLowerCase();
  if (flag !== "true") return false;
  return Boolean(getActiveOperatorPassword());
}

export function getCognitoSessionSigningSecret(): string | null {
  const op = process.env.OPERATOR_SESSION_SECRET?.trim();
  if (op) return op;
  const mcp = process.env.MCP_OAUTH_SECRET?.trim();
  if (mcp) return mcp;
  return getActiveOperatorPassword();
}

export function isOAuthDisabledByEnv(): boolean {
  const raw = process.env.MCP_OAUTH_ENABLED?.trim().toLowerCase();
  return raw === "false" || raw === "0" || raw === "no" || raw === "off";
}

export function isOperatorCognitoAuthConfigured(): boolean {
  if (isOAuthDisabledByEnv()) return false;
  return isCognitoOAuthConfigured() && Boolean(getCognitoSessionSigningSecret());
}

export function isOperatorAuthConfigured(): boolean {
  return Boolean(
    isOperatorCognitoAuthConfigured() ||
      isOperatorPasswordAuthEnabled() ||
      process.env.REQUIRE_OPERATOR_AUTH === "true",
  );
}

export function getOperatorAuthStatus(): OperatorAuthStatus {
  const requireAuth = process.env.REQUIRE_OPERATOR_AUTH === "true";
  if (isOperatorCognitoAuthConfigured()) {
    return {
      configured: true,
      mode: "cognito",
      require_auth: requireAuth,
      detail: "Read-only for guests; sign in with Amazon Cognito to edit",
    };
  }
  if (isOperatorPasswordAuthEnabled()) {
    return {
      configured: true,
      mode: "basic",
      require_auth: requireAuth,
      detail: "Read-only for guests; sign in with workspace password (or Amplify OIDC) to edit",
    };
  }
  if (requireAuth) {
    return {
      configured: true,
      mode: "oidc",
      require_auth: true,
      detail: "Read-only for guests; sign in with Amazon Cognito or Amplify OIDC to edit",
    };
  }
  return {
    configured: false,
    mode: "disabled",
    require_auth: false,
    detail: "Connect Amazon Cognito (or explicitly enable password sign-in) before sharing",
  };
}

let activePasswordOverride: string | null = null;
let passwordChangedByUser = false;

function getActiveOperatorPassword(): string | null {
  if (activePasswordOverride) return activePasswordOverride;
  const envPw = process.env.OPERATOR_AUTH_PASSWORD?.trim();
  return envPw || null;
}

export function isOperatorPasswordChangeRequired(): boolean {
  if (passwordChangedByUser) return false;
  if (!isOperatorPasswordAuthEnabled()) return false;
  return (
    process.env.OPERATOR_AUTH_FORCE_PASSWORD_CHANGE?.trim().toLowerCase() === "true" ||
    process.env.CONNECTOR_FORCE_PASSWORD_CHANGE?.trim().toLowerCase() === "true"
  );
}

export function resetOperatorPasswordOverrideForTests(): void {
  activePasswordOverride = null;
  passwordChangedByUser = false;
}

export function validateNewPassword(
  newPassword: string,
  currentPassword: string,
): { ok: true } | { ok: false; reason: string } {
  if (newPassword.length < 12) {
    return { ok: false, reason: "New password must be at least 12 characters long." };
  }
  if (newPassword.length > 256) {
    return { ok: false, reason: "New password must be 256 characters or fewer." };
  }
  if (!/[A-Z]/.test(newPassword)) {
    return { ok: false, reason: "Include at least one uppercase letter." };
  }
  if (!/[a-z]/.test(newPassword)) {
    return { ok: false, reason: "Include at least one lowercase letter." };
  }
  if (!/[0-9]/.test(newPassword)) {
    return { ok: false, reason: "Include at least one number." };
  }
  if (!/[^A-Za-z0-9]/.test(newPassword)) {
    return { ok: false, reason: "Include at least one symbol (such as !@#$%^&*)." };
  }
  if (currentPassword && timingSafeEqualUtf8(newPassword, currentPassword)) {
    return { ok: false, reason: "New password must be different from your temporary password." };
  }
  return { ok: true };
}

export function completeOperatorPasswordChange(
  username: string,
  currentPassword: string,
  newPassword: string,
): { ok: true } | { ok: false; reason: string } {
  if (!isOperatorPasswordAuthEnabled()) {
    return { ok: false, reason: "Password sign-in is disabled on this workspace." };
  }
  if (!verifyOperatorCredentials(username, currentPassword)) {
    return { ok: false, reason: "Current username or temporary password is incorrect." };
  }
  const policy = validateNewPassword(newPassword, currentPassword);
  if (!policy.ok) return policy;
  activePasswordOverride = newPassword;
  passwordChangedByUser = true;
  return { ok: true };
}

export function completeOperatorPasswordChangeFromChallenge(
  username: string,
  newPassword: string,
): { ok: true } | { ok: false; reason: string } {
  if (!isOperatorPasswordAuthEnabled()) {
    return { ok: false, reason: "Password sign-in is disabled on this workspace." };
  }
  const currentPassword = getActiveOperatorPassword();
  if (!currentPassword) {
    return { ok: false, reason: "Password sign-in is not configured on this workspace." };
  }
  if (!timingSafeEqualUtf8(username.trim(), getExpectedUsername())) {
    return { ok: false, reason: "Account mismatch for password update." };
  }
  const policy = validateNewPassword(newPassword, currentPassword);
  if (!policy.ok) return policy;
  activePasswordOverride = newPassword;
  passwordChangedByUser = true;
  return { ok: true };
}

function getSigningSecret(): string | null {
  const op = process.env.OPERATOR_SESSION_SECRET?.trim();
  if (op) return op;
  const mcp = process.env.MCP_OAUTH_SECRET?.trim();
  if (mcp) return mcp;
  return getActiveOperatorPassword();
}

function getExpectedUsername(): string {
  return process.env.OPERATOR_AUTH_USERNAME?.trim() || "admin";
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hasAmplifyOidcHeader(headerStore: { get(name: string): string | null }): boolean {
  if (process.env.TRUST_AMPLIFY_OIDC_HEADERS === "false") {
    return false;
  }
  const trustAllowed =
    process.env.TRUST_AMPLIFY_OIDC_HEADERS === "true" ||
    Boolean(process.env.AMPLIFY_ENVIRONMENT_NAME) ||
    process.env.NODE_ENV === "production";
  if (!trustAllowed) return false;
  return Boolean(
    headerStore.get("x-amzn-oidc-identity")?.trim() ||
      headerStore.get("x-amzn-oidc-data")?.trim(),
  );
}

export function verifyOperatorCredentials(username: string, password: string): boolean {
  if (!isOperatorPasswordAuthEnabled()) return false;
  const expectedPassword = getActiveOperatorPassword();
  if (!expectedPassword) return false;
  const expectedUser = getExpectedUsername();
  const userOk = timingSafeEqualUtf8(username.trim(), expectedUser);
  const passOk = timingSafeEqualUtf8(password, expectedPassword);
  return userOk && passOk;
}

export function verifyBasicAuthHeader(authHeader: string | null): boolean {
  if (!isOperatorPasswordAuthEnabled() || !authHeader) return false;
  const match = authHeader.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (!match?.[1]) return false;
  let decoded = "";
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf-8");
  } catch {
    return false;
  }
  const sep = decoded.indexOf(":");
  if (sep < 0) return false;
  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  return verifyOperatorCredentials(user, pass);
}

function signSessionPayload(
  exp: number,
  username: string,
  secret: string,
  provider: "password" | "cognito" = "password",
): string {
  const prefix = provider === "cognito" ? "session:cognito" : "session";
  return crypto
    .createHmac("sha256", secret)
    .update(`${prefix}:${exp}:${username}`)
    .digest("hex");
}

export function createOperatorSessionToken(
  username: string,
  ttlSec = 60 * 60 * 24 * 7,
  opts?: { provider?: "password" | "cognito" },
): string | null {
  const provider = opts?.provider ?? "password";
  if (provider === "cognito") {
    const secret = getCognitoSessionSigningSecret();
    if (!secret || !isOperatorCognitoAuthConfigured()) return null;
    const cleanUser = username.trim();
    if (!cleanUser) return null;
    const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSec));
    const encodedUser = Buffer.from(cleanUser, "utf-8").toString("base64url");
    const sig = signSessionPayload(exp, cleanUser, secret, "cognito");
    return `cog.${exp}.${encodedUser}.${sig}`;
  }

  if (!isOperatorPasswordAuthEnabled()) return null;
  const secret = getActiveOperatorPassword();
  if (!secret) return null;
  const cleanUser = username.trim() || getExpectedUsername();
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSec));
  const encodedUser = Buffer.from(cleanUser, "utf-8").toString("base64url");
  const sig = signSessionPayload(exp, cleanUser, secret, "password");
  return `${exp}.${encodedUser}.${sig}`;
}

export function verifyOperatorSessionToken(
  token: string | null | undefined,
): { valid: boolean; username?: string; provider?: "password" | "cognito" } {
  if (!token) return { valid: false };
  const parts = token.trim().split(".");

  if (parts.length === 4 && parts[0] === "cog") {
    if (!isOperatorCognitoAuthConfigured()) return { valid: false };
    const secret = getCognitoSessionSigningSecret();
    if (!secret) return { valid: false };
    const [, expRaw, encodedUser, sig] = parts;
    if (!expRaw || !encodedUser || !sig || !/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/i.test(sig)) {
      return { valid: false };
    }
    const exp = Number(expRaw);
    if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) {
      return { valid: false };
    }
    let username = "";
    try {
      username = Buffer.from(encodedUser, "base64url").toString("utf-8");
    } catch {
      return { valid: false };
    }
    if (!username) return { valid: false };
    const expectedSig = signSessionPayload(exp, username, secret, "cognito");
    if (!timingSafeEqualUtf8(sig.toLowerCase(), expectedSig)) {
      return { valid: false };
    }
    return { valid: true, username, provider: "cognito" };
  }

  if (parts.length !== 3) return { valid: false };
  if (!isOperatorPasswordAuthEnabled()) return { valid: false };
  const secret = getActiveOperatorPassword();
  if (!secret) return { valid: false };
  const [expRaw, encodedUser, sig] = parts;
  if (!expRaw || !encodedUser || !sig || !/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/i.test(sig)) {
    return { valid: false };
  }
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) {
    return { valid: false };
  }
  let username = "";
  try {
    username = Buffer.from(encodedUser, "base64url").toString("utf-8");
  } catch {
    return { valid: false };
  }
  if (!timingSafeEqualUtf8(username, getExpectedUsername())) {
    return { valid: false };
  }
  const expectedSig = signSessionPayload(exp, username, secret, "password");
  if (!timingSafeEqualUtf8(sig.toLowerCase(), expectedSig)) {
    return { valid: false };
  }
  return { valid: true, username, provider: "password" };
}

export interface OperatorCognitoStatePayload {
  cog_redirect_uri: string;
  cog_code_verifier: string;
  nonce_hash: string;
  return_to: string;
}

interface OperatorCognitoStateClaims extends OperatorCognitoStatePayload {
  typ: "operator_cog_state";
  exp: number;
}

export function createOperatorCognitoStateToken(
  payload: OperatorCognitoStatePayload,
  ttlSec = 600,
): string | null {
  const secret = getCognitoSessionSigningSecret();
  if (!secret) return null;
  const claims: OperatorCognitoStateClaims = {
    typ: "operator_cog_state",
    ...payload,
    exp: Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSec)),
  };
  const encoded = Buffer.from(JSON.stringify(claims), "utf-8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`cs_opst:${encoded}`)
    .digest("base64url");
  return `cs_opst_${encoded}.${sig}`;
}

export function verifyOperatorCognitoStateToken(
  token: string | null | undefined,
): OperatorCognitoStateClaims | null {
  const secret = getCognitoSessionSigningSecret();
  if (!secret || !token || !token.startsWith("cs_opst_")) return null;
  const rest = token.slice("cs_opst_".length);
  const dot = rest.lastIndexOf(".");
  if (dot <= 0) return null;
  const encoded = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  if (!encoded || !sig) return null;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`cs_opst:${encoded}`)
    .digest("base64url");
  if (!timingSafeEqualUtf8(sig, expected)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf-8"),
    ) as OperatorCognitoStateClaims;
    if (
      !parsed ||
      parsed.typ !== "operator_cog_state" ||
      typeof parsed.cog_redirect_uri !== "string" ||
      typeof parsed.cog_code_verifier !== "string" ||
      typeof parsed.nonce_hash !== "string" ||
      typeof parsed.return_to !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface PasswordChangeChallengePayload {
  username: string;
  clientId?: string;
  redirectUri?: string;
  exp: number;
}

export function createPasswordChangeChallengeToken(
  input: Omit<PasswordChangeChallengePayload, "exp">,
  ttlSec = 600,
): string | null {
  const secret = getSigningSecret();
  if (!secret) return null;
  const payload: PasswordChangeChallengePayload = {
    ...input,
    exp: Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSec)),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`pwchange:${encoded}`)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyPasswordChangeChallengeToken(
  token: string | null | undefined,
): PasswordChangeChallengePayload | null {
  const secret = getSigningSecret();
  if (!secret || !token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!encoded || !sig) return null;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`pwchange:${encoded}`)
    .digest("base64url");
  if (!timingSafeEqualUtf8(sig, expected)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf-8"),
    ) as PasswordChangeChallengePayload;
    if (!parsed || typeof parsed.username !== "string" || typeof parsed.exp !== "number") {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const target = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(target)) {
      try {
        return decodeURIComponent(trimmed.slice(target.length));
      } catch {
        return trimmed.slice(target.length);
      }
    }
  }
  return null;
}

export function signArtifactDownloadToken(
  artifactId: string,
  ttlSec = 3600,
): { exp: number; sig: string } | null {
  const secret = getSigningSecret();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSec));
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`artifact:${artifactId}:${exp}`)
    .digest("hex");
  return { exp, sig };
}

export function verifyArtifactDownloadToken(
  artifactId: string,
  sig: string | null,
  expRaw: string | null,
): boolean {
  const secret = getSigningSecret();
  if (!secret || !sig || !expRaw) return false;
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`artifact:${artifactId}:${exp}`)
    .digest("hex");
  return timingSafeEqualUtf8(sig.trim().toLowerCase(), expected);
}

export function isHeaderStoreOperatorAuthorized(headerStore: {
  get(name: string): string | null;
}): boolean {
  if (!isOperatorAuthConfigured()) return true;
  if (hasAmplifyOidcHeader(headerStore)) return true;
  if (verifyBasicAuthHeader(headerStore.get("authorization"))) return true;
  const sessionToken = extractCookieValue(headerStore.get("cookie"), SESSION_COOKIE_NAME);
  if (verifyOperatorSessionToken(sessionToken).valid) return true;
  return false;
}

export function isRequestOperatorAuthorized(request: Request, artifactId?: string): boolean {
  if (isOAuthDisabledByEnv()) {
    // In no-OAuth preview mode, allow artifact preview/downloads but block operator write endpoints
    return Boolean(artifactId);
  }
  if (!isOperatorAuthConfigured()) return true;
  if (isHeaderStoreOperatorAuthorized(request.headers)) return true;
  if (artifactId) {
    try {
      const url = new URL(request.url);
      if (
        verifyArtifactDownloadToken(
          artifactId,
          url.searchParams.get("sig"),
          url.searchParams.get("exp"),
        )
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export async function getOperatorSessionState(): Promise<OperatorSessionState> {
  if (isOAuthDisabledByEnv()) {
    return {
      authConfigured: false,
      canEdit: false,
      canSignInWithCognito: false,
      canSignInWithPassword: false,
      authMethod: "readonly",
      username: null,
    };
  }
  const authConfigured = isOperatorAuthConfigured();
  const canSignInWithCognito = isOperatorCognitoAuthConfigured();
  const canSignInWithPassword = isOperatorPasswordAuthEnabled();
  if (!authConfigured) {
    return {
      authConfigured: false,
      canEdit: true,
      canSignInWithCognito: false,
      canSignInWithPassword: false,
      authMethod: "open",
      username: null,
    };
  }

  const { headers } = await import("next/headers");
  const headerStore = await headers();

  if (hasAmplifyOidcHeader(headerStore)) {
    return {
      authConfigured: true,
      canEdit: true,
      canSignInWithCognito,
      canSignInWithPassword,
      authMethod: "oidc",
      username: headerStore.get("x-amzn-oidc-identity")?.trim() || null,
    };
  }

  if (verifyBasicAuthHeader(headerStore.get("authorization"))) {
    return {
      authConfigured: true,
      canEdit: true,
      canSignInWithCognito,
      canSignInWithPassword,
      authMethod: "basic",
      username: getExpectedUsername(),
    };
  }

  const sessionToken = extractCookieValue(headerStore.get("cookie"), SESSION_COOKIE_NAME);
  const verified = verifyOperatorSessionToken(sessionToken);
  if (verified.valid) {
    return {
      authConfigured: true,
      canEdit: true,
      canSignInWithCognito,
      canSignInWithPassword,
      authMethod: verified.provider === "cognito" ? "cognito" : "session",
      username: verified.username ?? getExpectedUsername(),
    };
  }

  return {
    authConfigured: true,
    canEdit: false,
    canSignInWithCognito,
    canSignInWithPassword,
    authMethod: "readonly",
    username: null,
  };
}

export async function assertOperatorAuthorized(): Promise<void> {
  if (isOAuthDisabledByEnv()) {
    throw new Error("READ_ONLY_MODE: Web UI is read-only when OAuth is off. Make changes via DB/S3 CLI (./setup.sh).");
  }
  if (!isOperatorAuthConfigured()) return;
  const { headers } = await import("next/headers");
  const headerStore = await headers();
  if (!isHeaderStoreOperatorAuthorized(headerStore)) {
    throw new Error("UNAUTHORIZED: Sign in required to make changes.");
  }
}
