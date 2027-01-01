// lib/mcp/auth.ts
// Stateless OAuth 2.1 + PKCE (S256) + Dynamic Client Registration (RFC 7591)
// with optional Amazon Cognito OAuth + RBAC ("OAuth via Cognito all the way through")
// and optional static Bearer authentication for /mcp.
import crypto from "node:crypto";
import zlib from "node:zlib";
import { isLocalMode, resolvePublicOrigin } from "@/core/app-config";
import {
  deriveDeterministicAlias,
  generateClientAlias,
  normalizeClientAlias,
} from "@/core/client-alias";
import { normalizeClientIdAlias } from "@/core/envelope-normalizer";
import { logDebug, logWarn } from "@/core/logger";
import {
  isCognitoJwtConfigured,
  verifyCognitoJwt,
} from "@/aws/cognito";
import { loadPermissionsSnapshot } from "@/mcp/permissions-store";
import {
  MCP_ROLES,
  resolveMcpRolesFromCognitoGroups,
  type McpPrincipalAuth,
  type McpRole,
} from "@/mcp/policy";

const DEFAULT_ACCESS_TOKEN_TTL_SEC = 60 * 60 * 24; // 24 hours
const DEFAULT_REFRESH_TOKEN_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const AUTH_CODE_TTL_SEC = 5 * 60; // 5 minutes
const COGNITO_STATE_TTL_SEC = 10 * 60; // 10 minutes
const USED_JTI_CACHE_MAX = 2_000;

export const MCP_COGNITO_STATE_COOKIE = "shimshimma_mcp_cog_state";

const usedAuthCodeJtis = new Set<string>();

function rememberUsedJti(jti: string): void {
  if (usedAuthCodeJtis.has(jti)) return;
  usedAuthCodeJtis.add(jti);
  if (usedAuthCodeJtis.size > USED_JTI_CACHE_MAX) {
    const oldest = usedAuthCodeJtis.values().next().value;
    if (oldest !== undefined) usedAuthCodeJtis.delete(oldest);
  }
}

export function resetMcpAuthCachesForTests(): void {
  usedAuthCodeJtis.clear();
}

function parseOptionalBoolEnv(raw: string | undefined): boolean | null {
  const clean = raw?.trim().toLowerCase();
  if (!clean) return null;
  if (clean === "true" || clean === "1" || clean === "yes" || clean === "on" || clean === "enabled") {
    return true;
  }
  if (clean === "false" || clean === "0" || clean === "no" || clean === "off" || clean === "disabled") {
    return false;
  }
  return null;
}

function getOAuthSecret(): string | null {
  const s = process.env.MCP_OAUTH_SECRET?.trim();
  return s || null;
}

function getStaticBearerToken(): string | null {
  const t = process.env.MCP_BEARER_TOKEN?.trim();
  return t || null;
}

export function isMcpOAuthEnabled(): boolean {
  const explicit = parseOptionalBoolEnv(process.env.MCP_OAUTH_ENABLED);
  if (explicit !== null) return explicit;
  return true;
}

export function isMcpOAuthConfigured(): boolean {
  if (!isMcpOAuthEnabled()) return false;
  return Boolean(getOAuthSecret());
}

export function isMcpAuthRequired(): boolean {
  const explicit = parseOptionalBoolEnv(process.env.MCP_REQUIRE_AUTH);
  if (explicit !== null) return explicit;
  // When OAuth is explicitly disabled (MCP_OAUTH_ENABLED=false), operate directly at the DB + S3 level
  // unless a static MCP_BEARER_TOKEN is explicitly configured.
  if (!isMcpOAuthEnabled()) {
    return Boolean(getStaticBearerToken());
  }
  // In local dev mode, OAuth/auth is optional unless credentials are explicitly configured
  if (isLocalMode()) {
    return Boolean(isMcpOAuthConfigured() || getStaticBearerToken() || isCognitoJwtConfigured());
  }
  // In Amplify mode (default), fail closed unless MCP_REQUIRE_AUTH=false is opted into
  return true;
}

export function isMcpOpenAccessEnabled(): boolean {
  return !isMcpAuthRequired();
}

export function getUnauthenticatedMcpRole(): McpRole {
  const raw = process.env.MCP_UNAUTHENTICATED_ROLE?.trim().toLowerCase();
  if (raw === "free" || raw === "paid") return "member";
  if (raw && (MCP_ROLES as readonly string[]).includes(raw)) {
    return raw as McpRole;
  }
  return isLocalMode() && isMcpOAuthEnabled() ? "admin" : "member";
}

export function isMcpEnabled(): boolean {
  return Boolean(
    isMcpOAuthConfigured() ||
      getStaticBearerToken() ||
      isCognitoJwtConfigured() ||
      isMcpOpenAccessEnabled(),
  );
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signHmac(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function signEnvelope<T extends Record<string, unknown>>(
  prefix: string,
  data: T,
  secret: string,
): string {
  const encoded = Buffer.from(JSON.stringify(data), "utf-8").toString("base64url");
  const sig = signHmac(`${prefix}:${encoded}`, secret);
  return `${prefix}_${encoded}.${sig}`;
}

function verifyEnvelope<T extends Record<string, unknown>>(
  prefix: string,
  token: string,
  secret: string,
): T | null {
  const expectedStart = `${prefix}_`;
  if (!token.startsWith(expectedStart)) return null;
  const rest = token.slice(expectedStart.length);
  const dotIdx = rest.lastIndexOf(".");
  if (dotIdx <= 0) return null;
  const encoded = rest.slice(0, dotIdx);
  const sig = rest.slice(dotIdx + 1);
  if (!encoded || !sig) return null;
  const expectedSig = signHmac(`${prefix}:${encoded}`, secret);
  if (!timingSafeEqualUtf8(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

export function getPublicOrigin(request: Request): string {
  return resolvePublicOrigin(request.headers, request.url);
}

export function buildWwwAuthenticateHeader(
  origin: string,
  scopes?: readonly string[],
): string {
  const scopeStr = scopes?.length ? scopes.join(" ") : "mcp:tools";
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${scopeStr}"`;
}

function getAllowedRedirectOrigins(dbOrigins?: readonly string[]): string[] {
  const fromDb = (dbOrigins ?? [])
    .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
  const extraRaw = process.env.MCP_ALLOWED_REDIRECT_ORIGINS?.trim() ?? "";
  const extra = extraRaw
    ? extraRaw
        .split(",")
        .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
        .filter(Boolean)
    : [];
  return Array.from(new Set([...fromDb, ...extra]));
}

export function isAllowedRedirectUri(
  uri: string,
  allowedOrigins?: readonly string[],
): boolean {
  if (!uri || uri.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) return false;

  const isLocalhost =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalhost)) {
    return false;
  }

  const originNoPort = `${parsed.protocol}//${parsed.hostname}`.toLowerCase();
  const originWithPort = parsed.origin.toLowerCase();
  const allowed = getAllowedRedirectOrigins(allowedOrigins);
  if (allowed.length === 0) return false;
  return allowed.some((entry) => {
    if (entry === originWithPort) return true;
    if (isLocalhost && entry === originNoPort) return true;
    return false;
  });
}

export type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface DynamicClientRecord {
  name: string;
  redirect_uris: string[];
  alias?: string;
  auth_method?: TokenEndpointAuthMethod;
  iat: number;
}

function normalizeTokenEndpointAuthMethod(raw?: string): TokenEndpointAuthMethod {
  const clean = raw?.trim().toLowerCase();
  if (clean === "client_secret_post") return "client_secret_post";
  if (clean === "client_secret_basic") return "client_secret_basic";
  return "none";
}

function deriveDynamicClientSecret(clientId: string, secret: string): string {
  return `cs_sec_${signHmac(`cs_secret:${clientId}`, secret)}`;
}

interface CompactDynamicClientRecord {
  n: string;
  u: string[];
  al?: string;
  a?: TokenEndpointAuthMethod;
  i: number;
}

function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function inferMcpChatClientId(input: {
  redirectUri?: string;
  clientName?: string;
}): string {
  if (input.redirectUri) {
    try {
      const host = new URL(input.redirectUri).hostname.toLowerCase();
      if (hostMatchesDomain(host, "googleusercontent.com") || hostMatchesDomain(host, "google.com")) {
        return "gemini";
      }
      if (
        hostMatchesDomain(host, "claude.ai") ||
        hostMatchesDomain(host, "claude.com") ||
        hostMatchesDomain(host, "anthropic.com")
      ) {
        return "claude";
      }
      if (
        hostMatchesDomain(host, "quick.aws.com") ||
        hostMatchesDomain(host, "quicksight.aws.amazon.com") ||
        hostMatchesDomain(host, "quick.aws.amazon.com")
      ) {
        return "quick";
      }
      if (hostMatchesDomain(host, "chatgpt.com") || hostMatchesDomain(host, "openai.com")) {
        return "chatgpt";
      }
      if (hostMatchesDomain(host, "meta.ai")) {
        return "meta";
      }
      if (hostMatchesDomain(host, "muse.amazon.com") || hostMatchesDomain(host, "muse.ai")) {
        return "muse";
      }
      if (hostMatchesDomain(host, "amazon.com")) {
        return "amazon";
      }
      if (hostMatchesDomain(host, "copilot.microsoft.com")) {
        return "copilot";
      }
    } catch {
      // Ignore malformed redirect URI and fall back to client name
    }
  }

  const rawName = (input.clientName ?? "").trim();
  const lowerName = rawName.toLowerCase();
  if (lowerName && lowerName !== "mcp client" && lowerName !== "configured mcp client") {
    if (lowerName.includes("gemini") || lowerName.includes("google")) return "gemini";
    if (lowerName.includes("claude") || lowerName.includes("anthropic")) return "claude";
    if (lowerName.includes("quick")) return "quick";
    if (lowerName.includes("chatgpt") || lowerName.includes("openai")) return "chatgpt";
    if (lowerName.includes("meta")) return "meta";
    if (lowerName.includes("muse")) return "muse";
    if (lowerName.includes("amazon")) return "amazon";
    if (lowerName.includes("copilot")) return "copilot";
    if (lowerName.includes("codex")) return "codex";
    if (lowerName.includes("antigravity")) return "antigravity";

    const normalized = normalizeClientIdAlias(rawName)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (normalized) return normalized;
  }

  return "mcp";
}

export function normalizeOAuthClientDisplayName(
  clientName: string | undefined,
  redirectUris: readonly string[],
): string {
  const isGemini =
    redirectUris.some((uri) => {
      try {
        const host = new URL(uri).hostname.toLowerCase();
        return hostMatchesDomain(host, "googleusercontent.com") || hostMatchesDomain(host, "google.com");
      } catch {
        return false;
      }
    }) || inferMcpChatClientId({ redirectUri: redirectUris[0], clientName }) === "gemini";
  if (isGemini) {
    return "Gemini";
  }
  return (clientName?.trim() || "MCP Client").slice(0, 120);
}

export function registerDynamicClient(input: {
  clientName?: string;
  alias?: string;
  redirectUris: string[];
  allowedRedirectOrigins?: readonly string[];
  tokenEndpointAuthMethod?: string;
}):
  | {
      ok: true;
      clientId: string;
      clientSecret?: string;
      clientSecretExpiresAt?: number;
      tokenEndpointAuthMethod: TokenEndpointAuthMethod;
      clientName: string;
      alias: string;
      redirectUris: string[];
    }
  | { ok: false; error: string } {
  const secret = getOAuthSecret();
  if (!secret) return { ok: false, error: "OAuth is not configured on this server." };

  const cleanedUris = Array.from(
    new Set(input.redirectUris.map((u) => u.trim()).filter(Boolean)),
  );
  if (cleanedUris.length === 0) {
    return { ok: false, error: "At least one redirect_uri is required." };
  }
  for (const uri of cleanedUris) {
    if (!isAllowedRedirectUri(uri, input.allowedRedirectOrigins)) {
      return { ok: false, error: `Redirect URI origin is not allowed: ${uri}` };
    }
  }
  const clientName = normalizeOAuthClientDisplayName(input.clientName, cleanedUris);
  const alias = normalizeClientAlias(input.alias) ?? generateClientAlias();
  const authMethod = normalizeTokenEndpointAuthMethod(input.tokenEndpointAuthMethod);
  const compact: CompactDynamicClientRecord = {
    n: clientName,
    u: cleanedUris,
    al: alias,
    ...(authMethod !== "none" ? { a: authMethod } : {}),
    i: Math.floor(Date.now() / 1000),
  };
  const compressed = zlib.deflateRawSync(Buffer.from(JSON.stringify(compact), "utf-8"), {
    level: 9,
  });
  const encoded = compressed.toString("base64url");
  const sig = signHmac(`cs_cidz:${encoded}`, secret);
  const clientId = `cs_cidz_${encoded}.${sig}`;
  if (authMethod !== "none") {
    return {
      ok: true,
      clientId,
      clientSecret: deriveDynamicClientSecret(clientId, secret),
      clientSecretExpiresAt: 0,
      tokenEndpointAuthMethod: authMethod,
      clientName,
      alias,
      redirectUris: cleanedUris,
    };
  }
  return {
    ok: true,
    clientId,
    tokenEndpointAuthMethod: "none",
    clientName,
    alias,
    redirectUris: cleanedUris,
  };
}

export function verifyDynamicClientId(
  clientId: string,
): {
  name: string;
  alias: string;
  redirect_uris: string[];
  token_endpoint_auth_method: TokenEndpointAuthMethod;
} | null {
  const secret = getOAuthSecret();
  if (!secret || !clientId) return null;

  const staticCid = process.env.MCP_OAUTH_CLIENT_ID?.trim();
  if (staticCid && timingSafeEqualUtf8(clientId, staticCid)) {
    const staticSecret = process.env.MCP_OAUTH_CLIENT_SECRET?.trim();
    return {
      name: "Configured MCP Client",
      alias: deriveDeterministicAlias(clientId),
      redirect_uris: [],
      token_endpoint_auth_method: staticSecret ? "client_secret_post" : "none",
    };
  }

  if (clientId.startsWith("cs_cidz_")) {
    const rest = clientId.slice("cs_cidz_".length);
    const dotIdx = rest.lastIndexOf(".");
    if (dotIdx <= 0) return null;
    const encoded = rest.slice(0, dotIdx);
    const sig = rest.slice(dotIdx + 1);
    if (!encoded || !sig) return null;
    const expectedSig = signHmac(`cs_cidz:${encoded}`, secret);
    if (!timingSafeEqualUtf8(sig, expectedSig)) return null;
    try {
      const inflated = zlib.inflateRawSync(Buffer.from(encoded, "base64url"), {
        maxOutputLength: 16 * 1024,
      });
      const parsed = JSON.parse(inflated.toString("utf-8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const rec = parsed as Partial<CompactDynamicClientRecord>;
      if (!Array.isArray(rec.u)) return null;
      const uris = rec.u.filter((u): u is string => typeof u === "string");
      if (uris.length === 0) return null;
      return {
        name: normalizeOAuthClientDisplayName(
          typeof rec.n === "string" ? rec.n : undefined,
          uris,
        ),
        alias: normalizeClientAlias(rec.al) ?? deriveDeterministicAlias(clientId),
        redirect_uris: uris,
        token_endpoint_auth_method: normalizeTokenEndpointAuthMethod(
          typeof rec.a === "string" ? rec.a : undefined,
        ),
      };
    } catch {
      return null;
    }
  }

  const parsed = verifyEnvelope<DynamicClientRecord & Record<string, unknown>>(
    "cs_cid",
    clientId,
    secret,
  );
  if (!parsed || !Array.isArray(parsed.redirect_uris)) return null;
  const uris = parsed.redirect_uris.filter((u): u is string => typeof u === "string");
  if (uris.length === 0) return null;
  return {
    name: normalizeOAuthClientDisplayName(
      typeof parsed.name === "string" ? parsed.name : undefined,
      uris,
    ),
    alias: normalizeClientAlias(parsed.alias) ?? deriveDeterministicAlias(clientId),
    redirect_uris: uris,
    token_endpoint_auth_method: normalizeTokenEndpointAuthMethod(
      typeof parsed.auth_method === "string" ? parsed.auth_method : undefined,
    ),
  };
}

export function verifyDynamicClientSecret(
  clientId: string,
  clientSecret?: string,
): { ok: true } | { ok: false; error: string; description: string } {
  const secret = getOAuthSecret();
  if (!secret) {
    return { ok: false, error: "server_error", description: "OAuth is not configured." };
  }

  const staticCid = process.env.MCP_OAUTH_CLIENT_ID?.trim();
  if (staticCid && timingSafeEqualUtf8(clientId, staticCid)) {
    const staticSecret = process.env.MCP_OAUTH_CLIENT_SECRET?.trim();
    if (!staticSecret) return { ok: true };
    if (!clientSecret || !timingSafeEqualUtf8(clientSecret, staticSecret)) {
      return { ok: false, error: "invalid_client", description: "Invalid or missing client_secret." };
    }
    return { ok: true };
  }

  const client = verifyDynamicClientId(clientId);
  if (!client) {
    return { ok: false, error: "invalid_client", description: "Unknown client_id." };
  }
  if (client.token_endpoint_auth_method === "none") {
    return { ok: true };
  }
  const expected = deriveDynamicClientSecret(clientId, secret);
  if (!clientSecret || !timingSafeEqualUtf8(clientSecret, expected)) {
    return { ok: false, error: "invalid_client", description: "Invalid or missing client_secret." };
  }
  return { ok: true };
}

export function isRedirectUriAllowedForClient(
  client: { redirect_uris: string[] },
  redirectUri: string,
  allowedOrigins?: readonly string[],
): boolean {
  if (!isAllowedRedirectUri(redirectUri, allowedOrigins)) return false;
  if (client.redirect_uris.length === 0) return true;
  return client.redirect_uris.includes(redirectUri);
}

export interface EmbeddedPrincipalClaims {
  prov?: "cognito" | "builtin";
  sub?: string | null;
  email?: string | null;
  groups?: string[];
  roles?: McpRole[];
}

function toPrincipalAuth(claims: EmbeddedPrincipalClaims): McpPrincipalAuth {
  const provider = claims.prov === "cognito" ? "cognito" : "builtin";
  const groups = Array.isArray(claims.groups)
    ? claims.groups.filter((g): g is string => typeof g === "string")
    : [];
  const validRoles: McpRole[] = Array.isArray(claims.roles)
    ? Array.from(
        new Set(
          claims.roles
            .map((r: string): McpRole | null => {
              if (r === "free" || r === "paid") return "member";
              if (r === "viewer" || r === "member" || r === "protected" || r === "admin") return r;
              return null;
            })
            .filter((r): r is McpRole => r !== null),
        ),
      )
    : [];
  const roles: McpRole[] =
    validRoles.length > 0
      ? validRoles
      : provider === "cognito"
        ? resolveMcpRolesFromCognitoGroups(groups)
        : ["admin"];
  return {
    provider,
    roles,
    groups,
    subject: typeof claims.sub === "string" ? claims.sub : null,
    email: typeof claims.email === "string" ? claims.email : null,
  };
}

interface AuthCodeClaims extends EmbeddedPrincipalClaims, Record<string, unknown> {
  typ: "code";
  cid: string;
  ru: string;
  cc: string;
  ccm: "S256";
  chat: string;
  scope: string;
  jti: string;
  exp: number;
}

export function createAuthorizationCode(input: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  chatClientId: string;
  scope?: string;
  principal?: McpPrincipalAuth;
}): string | null {
  const secret = getOAuthSecret();
  if (!secret) return null;
  if (input.codeChallengeMethod !== "S256" || !input.codeChallenge.trim()) {
    return null;
  }
  const chat = normalizeClientIdAlias(input.chatClientId).toLowerCase() || "mcp";
  const principal = input.principal ?? { roles: ["admin"], groups: [], provider: "builtin" };
  const claims: AuthCodeClaims = {
    typ: "code",
    cid: input.clientId,
    ru: input.redirectUri,
    cc: input.codeChallenge.trim(),
    ccm: "S256",
    chat,
    scope: input.scope?.trim() || "mcp:tools",
    jti: crypto.randomBytes(12).toString("base64url"),
    exp: Math.floor(Date.now() / 1000) + AUTH_CODE_TTL_SEC,
    prov: principal.provider === "cognito" ? "cognito" : "builtin",
    ...(principal.subject ? { sub: principal.subject } : {}),
    ...(principal.email ? { email: principal.email } : {}),
    groups: principal.groups,
    roles: principal.roles,
  };
  return signEnvelope("cs_code", claims, secret);
}

interface TokenClaims extends EmbeddedPrincipalClaims, Record<string, unknown> {
  typ: "access" | "refresh";
  cid: string;
  chat: string;
  scope: string;
  exp: number;
}

function mintTokenPair(input: {
  clientId: string;
  chatClientId: string;
  scope: string;
  principal: EmbeddedPrincipalClaims;
  secret: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
}): {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
} {
  const accessTtl = input.accessTokenTtlSec ?? DEFAULT_ACCESS_TOKEN_TTL_SEC;
  const refreshTtl = input.refreshTokenTtlSec ?? DEFAULT_REFRESH_TOKEN_TTL_SEC;
  const now = Math.floor(Date.now() / 1000);
  const shared: EmbeddedPrincipalClaims = {
    prov: input.principal.prov === "cognito" ? "cognito" : "builtin",
    ...(input.principal.sub ? { sub: input.principal.sub } : {}),
    ...(input.principal.email ? { email: input.principal.email } : {}),
    groups: Array.isArray(input.principal.groups) ? input.principal.groups : [],
    roles: Array.isArray(input.principal.roles) ? input.principal.roles : ["admin"],
  };
  const accessClaims: TokenClaims = {
    typ: "access",
    cid: input.clientId,
    chat: input.chatClientId,
    scope: input.scope,
    exp: now + accessTtl,
    ...shared,
  };
  const refreshClaims: TokenClaims = {
    typ: "refresh",
    cid: input.clientId,
    chat: input.chatClientId,
    scope: input.scope,
    exp: now + refreshTtl,
    ...shared,
  };
  return {
    access_token: signEnvelope("cs_at", accessClaims, input.secret),
    token_type: "Bearer",
    expires_in: accessTtl,
    refresh_token: signEnvelope("cs_rt", refreshClaims, input.secret),
    scope: input.scope,
  };
}

export function exchangeAuthorizationCode(input: {
  code: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
}):
  | {
      ok: true;
      tokens: {
        access_token: string;
        token_type: "Bearer";
        expires_in: number;
        refresh_token: string;
        scope: string;
      };
    }
  | { ok: false; error: string; description: string } {
  const secret = getOAuthSecret();
  if (!secret) {
    return { ok: false, error: "server_error", description: "OAuth is not configured." };
  }
  const claims = verifyEnvelope<AuthCodeClaims>("cs_code", input.code, secret);
  if (!claims || claims.typ !== "code") {
    return { ok: false, error: "invalid_grant", description: "Authorization code is invalid." };
  }
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp < now) {
    return { ok: false, error: "invalid_grant", description: "Authorization code expired." };
  }
  if (usedAuthCodeJtis.has(claims.jti)) {
    return { ok: false, error: "invalid_grant", description: "Authorization code was already used." };
  }
  if (!timingSafeEqualUtf8(claims.cid, input.clientId)) {
    return { ok: false, error: "invalid_grant", description: "client_id mismatch." };
  }
  if (verifyDynamicClientId(claims.cid)) {
    const secretCheck = verifyDynamicClientSecret(claims.cid, input.clientSecret);
    if (!secretCheck.ok) {
      return secretCheck;
    }
  }
  if (!timingSafeEqualUtf8(claims.ru, input.redirectUri)) {
    return { ok: false, error: "invalid_grant", description: "redirect_uri mismatch." };
  }
  if (!input.codeVerifier || input.codeVerifier.length < 43 || input.codeVerifier.length > 128) {
    return { ok: false, error: "invalid_grant", description: "Invalid PKCE code_verifier." };
  }
  const computedChallenge = crypto
    .createHash("sha256")
    .update(input.codeVerifier, "utf-8")
    .digest("base64url");
  if (!timingSafeEqualUtf8(computedChallenge, claims.cc)) {
    return { ok: false, error: "invalid_grant", description: "PKCE S256 verification failed." };
  }

  rememberUsedJti(claims.jti);
  return {
    ok: true,
    tokens: mintTokenPair({
      clientId: claims.cid,
      chatClientId: claims.chat,
      scope: claims.scope,
      principal: claims,
      secret,
      accessTokenTtlSec: input.accessTokenTtlSec,
      refreshTokenTtlSec: input.refreshTokenTtlSec,
    }),
  };
}

export function verifyRefreshTokenClientId(refreshToken: string): string | null {
  const secret = getOAuthSecret();
  if (!secret || !refreshToken) return null;
  const claims = verifyEnvelope<TokenClaims>("cs_rt", refreshToken, secret);
  if (!claims || claims.typ !== "refresh") return null;
  if (typeof claims.exp !== "number" || claims.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return typeof claims.cid === "string" && claims.cid ? claims.cid : null;
}

export function exchangeRefreshToken(input: {
  refreshToken: string;
  clientId?: string;
  clientSecret?: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
}):
  | {
      ok: true;
      tokens: {
        access_token: string;
        token_type: "Bearer";
        expires_in: number;
        refresh_token: string;
        scope: string;
      };
    }
  | { ok: false; error: string; description: string } {
  const secret = getOAuthSecret();
  if (!secret) {
    return { ok: false, error: "server_error", description: "OAuth is not configured." };
  }
  const claims = verifyEnvelope<TokenClaims>("cs_rt", input.refreshToken, secret);
  if (!claims || claims.typ !== "refresh") {
    return { ok: false, error: "invalid_grant", description: "Refresh token is invalid." };
  }
  if (typeof claims.exp !== "number" || claims.exp < Math.floor(Date.now() / 1000)) {
    return { ok: false, error: "invalid_grant", description: "Refresh token expired." };
  }
  if (input.clientId && !timingSafeEqualUtf8(claims.cid, input.clientId)) {
    return { ok: false, error: "invalid_grant", description: "client_id mismatch." };
  }
  if (verifyDynamicClientId(claims.cid)) {
    const secretCheck = verifyDynamicClientSecret(claims.cid, input.clientSecret);
    if (!secretCheck.ok) {
      return secretCheck;
    }
  }
  return {
    ok: true,
    tokens: mintTokenPair({
      clientId: claims.cid,
      chatClientId: claims.chat,
      scope: claims.scope,
      principal: claims,
      secret,
      accessTokenTtlSec: input.accessTokenTtlSec,
      refreshTokenTtlSec: input.refreshTokenTtlSec,
    }),
  };
}

export interface CognitoStatePayload {
  mcp_client_id: string;
  mcp_redirect_uri: string;
  mcp_state: string;
  mcp_code_challenge: string;
  mcp_code_challenge_method: string;
  mcp_scope: string;
  chat_client_id: string;
  cog_redirect_uri: string;
  cog_code_verifier: string;
  state_nonce_hash?: string;
}

export interface CognitoStateClaims extends CognitoStatePayload, Record<string, unknown> {
  typ: "cog_state";
  exp: number;
}

export function createCognitoStateToken(payload: CognitoStatePayload): string | null {
  const secret = getOAuthSecret();
  if (!secret) return null;
  const claims: CognitoStateClaims = {
    typ: "cog_state",
    ...payload,
    exp: Math.floor(Date.now() / 1000) + COGNITO_STATE_TTL_SEC,
  };
  return signEnvelope("cs_cst", claims, secret);
}

export function verifyCognitoStateToken(token: string | null | undefined): CognitoStateClaims | null {
  const secret = getOAuthSecret();
  if (!secret || !token) return null;
  const parsed = verifyEnvelope<CognitoStateClaims>("cs_cst", token, secret);
  if (!parsed || parsed.typ !== "cog_state" || typeof parsed.exp !== "number") return null;
  if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
  return parsed;
}

export function createCognitoStateCookieBundle(
  payload: Omit<CognitoStatePayload, "state_nonce_hash">,
): { stateNonce: string; cookieToken: string } | null {
  const stateNonce = `cs_cn_${crypto.randomBytes(24).toString("base64url")}`;
  const stateNonceHash = crypto
    .createHash("sha256")
    .update(stateNonce, "utf-8")
    .digest("base64url");
  const cookieToken = createCognitoStateToken({
    ...payload,
    state_nonce_hash: stateNonceHash,
  });
  if (!cookieToken) return null;
  return { stateNonce, cookieToken };
}

export function verifyCognitoStateCookieBundle(
  rawState: string | null | undefined,
  cookieToken: string | null | undefined,
): CognitoStateClaims | null {
  if (!rawState) return null;
  if (rawState.startsWith("cs_cn_")) {
    const parsed = verifyCognitoStateToken(cookieToken);
    if (!parsed || typeof parsed.state_nonce_hash !== "string" || !parsed.state_nonce_hash) {
      return null;
    }
    const computedHash = crypto
      .createHash("sha256")
      .update(rawState, "utf-8")
      .digest("base64url");
    if (!timingSafeEqualUtf8(computedHash, parsed.state_nonce_hash)) {
      return null;
    }
    return parsed;
  }
  if (rawState.startsWith("cs_cst_")) {
    const parsed = verifyCognitoStateToken(rawState);
    if (!parsed || parsed.state_nonce_hash) return null;
    return parsed;
  }
  return null;
}

export function createConsentCsrfToken(ttlSec = 600): string | null {
  const secret = getOAuthSecret();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const nonce = crypto.randomBytes(12).toString("base64url");
  return signEnvelope("cs_csrf", { exp, nonce }, secret);
}

export function verifyConsentCsrfToken(token: string | null | undefined): boolean {
  const secret = getOAuthSecret();
  if (!secret || !token) return false;
  const parsed = verifyEnvelope<{ exp: number; nonce: string }>("cs_csrf", token, secret);
  if (!parsed || typeof parsed.exp !== "number") return false;
  return parsed.exp >= Math.floor(Date.now() / 1000);
}

export async function verifyMcpBearerRequest(
  request: Request,
): Promise<
  | {
      ok: true;
      clientId: string;
      oauthClientId?: string;
      authMethod: "oauth" | "cognito_jwt" | "bearer";
      scope: string;
      principal: McpPrincipalAuth;
    }
  | { ok: false; reason: string }
> {
  const header = request.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  const rawToken = match?.[1]?.trim() ?? "";
  if (!rawToken) {
    logWarn("mcp.auth.rejected", { component: "mcp.auth", reason: "missing_bearer" });
    return { ok: false, reason: "Missing Authorization: Bearer token." };
  }

  // 1. ShimShimma signed OAuth 2.1 access token (carries Cognito roles/groups or built-in admin)
  const secret = getOAuthSecret();
  if (secret && rawToken.startsWith("cs_at_")) {
    const claims = verifyEnvelope<TokenClaims>("cs_at", rawToken, secret);
    if (!claims || claims.typ !== "access") {
      logWarn("mcp.auth.rejected", { component: "mcp.auth", method: "oauth", reason: "invalid_token" });
      return { ok: false, reason: "Invalid OAuth access token." };
    }
    if (typeof claims.exp !== "number" || claims.exp < Math.floor(Date.now() / 1000)) {
      logWarn("mcp.auth.rejected", { component: "mcp.auth", method: "oauth", reason: "token_expired" });
      return { ok: false, reason: "OAuth access token expired." };
    }
    const chat = normalizeClientIdAlias(claims.chat).toLowerCase() || "mcp";
    const principal = toPrincipalAuth(claims);
    logDebug("mcp.auth.verified", { component: "mcp.auth", method: "oauth", client_id: chat, provider: principal.provider, roles: principal.roles });
    return {
      ok: true,
      clientId: chat,
      oauthClientId: claims.cid,
      authMethod: "oauth",
      scope: claims.scope || "mcp:tools",
      principal,
    };
  }

  // 2. Direct Amazon Cognito RS256 JWT (access or ID token)
  if (isCognitoJwtConfigured() && rawToken.startsWith("eyJ") && rawToken.split(".").length === 3) {
    const verified = await verifyCognitoJwt(rawToken);
    if (!verified.ok) {
      logWarn("mcp.auth.rejected", { component: "mcp.auth", method: "cognito_jwt", reason: verified.reason });
      return { ok: false, reason: verified.reason };
    }
    const snapshot = await loadPermissionsSnapshot("default");
    const roles = resolveMcpRolesFromCognitoGroups(
      verified.claims.groups,
      snapshot.oauthPrincipals,
    );
    const headerCid = request.headers.get("x-shimshimma-client-id")?.trim();
    const clientId = headerCid
      ? normalizeClientIdAlias(headerCid).toLowerCase()
      : "mcp";
    logDebug("mcp.auth.verified", { component: "mcp.auth", method: "cognito_jwt", client_id: clientId, roles, groups: verified.claims.groups });
    return {
      ok: true,
      clientId,
      authMethod: "cognito_jwt",
      scope: snapshot.oauthSettings.scopes_supported.join(" "),
      principal: {
        provider: "cognito",
        roles,
        groups: verified.claims.groups,
        subject: verified.claims.sub,
        email: verified.claims.email,
      },
    };
  }

  // 3. Static MCP_BEARER_TOKEN (admin role for direct CLI/test usage)
  const staticToken = getStaticBearerToken();
  if (staticToken && timingSafeEqualUtf8(rawToken, staticToken)) {
    const headerCid = request.headers.get("x-shimshimma-client-id")?.trim();
    const clientId = headerCid
      ? normalizeClientIdAlias(headerCid).toLowerCase()
      : "mcp";
    logDebug("mcp.auth.verified", { component: "mcp.auth", method: "bearer", client_id: clientId, roles: ["admin"] });
    return {
      ok: true,
      clientId,
      authMethod: "bearer",
      scope: "mcp:tools",
      principal: {
        provider: "bearer",
        roles: ["admin"],
        groups: [],
        subject: null,
        email: null,
      },
    };
  }

  logWarn("mcp.auth.rejected", { component: "mcp.auth", reason: "token_rejected" });
  return { ok: false, reason: "Bearer token rejected." };
}
