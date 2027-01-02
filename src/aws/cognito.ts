// lib/mcp/cognito.ts
// Zero-dependency Amazon Cognito OAuth 2.1 Hosted UI client and native Node.js
// RS256 JWKS verifier for ShimShimma MCP. Uses node:crypto createPublicKey (JWK).
import crypto from "node:crypto";

export interface CognitoConfig {
  userPoolId: string;
  clientId: string;
  clientSecret: string | null;
  domain: string;
  region: string;
  issuer: string;
}

export interface CognitoVerifiedClaims {
  sub: string;
  email: string | null;
  username: string | null;
  groups: string[];
  tokenUse: "access" | "id";
  exp: number;
}

interface JwksCacheEntry {
  jwks: Array<Record<string, unknown>>;
  fetchedAtMs: number;
}

const JWKS_TTL_MS = 60 * 60 * 1000; // 1 hour
const JWKS_RETRY_COOLDOWN_MS = 30 * 1000; // 30s
const jwksCache = new Map<string, JwksCacheEntry>();

function normalizeCognitoDomain(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("http://")) return `https://${trimmed.slice("http://".length)}`;
  return `https://${trimmed}`;
}

export function getCognitoConfig(): CognitoConfig | null {
  const userPoolId = process.env.COGNITO_USER_POOL_ID?.trim() ?? "";
  const clientId = process.env.COGNITO_CLIENT_ID?.trim() ?? "";
  if (!userPoolId || !clientId) return null;

  const inferredRegion = userPoolId.includes("_")
    ? userPoolId.split("_")[0] ?? ""
    : "";
  const region =
    process.env.COGNITO_REGION?.trim() ||
    inferredRegion ||
    process.env.AWS_REGION?.trim() ||
    "us-east-1";
  const domain = normalizeCognitoDomain(process.env.COGNITO_DOMAIN ?? "");
  const clientSecret = process.env.COGNITO_CLIENT_SECRET?.trim() || null;

  return {
    userPoolId,
    clientId,
    clientSecret,
    domain,
    region,
    issuer: `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`,
  };
}

export function isCognitoJwtConfigured(): boolean {
  return Boolean(getCognitoConfig());
}

export function isCognitoOAuthConfigured(): boolean {
  const cfg = getCognitoConfig();
  return Boolean(cfg && cfg.domain);
}

export function buildCognitoAuthorizeUrl(args: {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope?: string;
}): string | null {
  const cfg = getCognitoConfig();
  if (!cfg || !cfg.domain) return null;
  const url = new URL(`${cfg.domain}/oauth2/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", args.redirectUri);
  url.searchParams.set("scope", args.scope ?? "openid email profile");
  url.searchParams.set("state", args.state);
  url.searchParams.set("code_challenge", args.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function exchangeCognitoAuthorizationCode(args: {
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<
  | { ok: true; accessToken: string; idToken?: string }
  | { ok: false; error: string }
> {
  const cfg = getCognitoConfig();
  if (!cfg || !cfg.domain) {
    return { ok: false, error: "Cognito OAuth is not configured." };
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: cfg.clientId,
    redirect_uri: args.redirectUri,
    code: args.code,
    code_verifier: args.codeVerifier,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (cfg.clientSecret) {
    const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, "utf-8").toString("base64");
    headers.Authorization = `Basic ${basic}`;
  }

  const resp = await fetch(`${cfg.domain}/oauth2/token`, {
    method: "POST",
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    return {
      ok: false,
      error: `Cognito token exchange failed (${resp.status}): ${(await resp.text()).slice(0, 200)}`,
    };
  }

  const data = (await resp.json()) as {
    access_token?: string;
    id_token?: string;
  };
  if (!data.access_token) {
    return { ok: false, error: "Cognito token response missing access_token." };
  }

  return {
    ok: true,
    accessToken: data.access_token,
    ...(data.id_token ? { idToken: data.id_token } : {}),
  };
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function verifyCognitoJwtWithJwks(args: {
  token: string;
  jwks: Array<Record<string, unknown>>;
  expectedIssuer: string;
  expectedClientId: string;
  nowSec?: number;
}): { ok: true; claims: CognitoVerifiedClaims } | { ok: false; reason: string } {
  const parts = args.token.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "Malformed JWT." };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) {
    return { ok: false, reason: "Malformed JWT segments." };
  }

  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return { ok: false, reason: "Unable to decode JWT JSON." };
  }

  if (header.alg !== "RS256") {
    return { ok: false, reason: `Unsupported JWT alg '${String(header.alg ?? "")}'; expected RS256.` };
  }
  const kid = typeof header.kid === "string" ? header.kid : "";
  if (!kid) {
    return { ok: false, reason: "JWT header missing kid." };
  }

  const jwk = args.jwks.find((k) => k.kid === kid && k.kty === "RSA");
  if (!jwk) {
    return { ok: false, reason: `No matching RSA JWK found for kid '${kid}'.` };
  }

  let signatureValid = false;
  try {
    const publicKey = crypto.createPublicKey({
      key: jwk as unknown as crypto.JsonWebKey,
      format: "jwk",
    });
    signatureValid = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${headerB64}.${payloadB64}`, "utf-8"),
      publicKey,
      Buffer.from(sigB64, "base64url"),
    );
  } catch {
    return { ok: false, reason: "JWT signature verification failed." };
  }
  if (!signatureValid) {
    return { ok: false, reason: "Invalid JWT signature." };
  }

  if (payload.iss !== args.expectedIssuer) {
    return { ok: false, reason: "JWT issuer mismatch." };
  }

  const now = args.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = typeof payload.exp === "number" ? payload.exp : 0;
  if (!exp || exp <= now - 30) {
    return { ok: false, reason: "JWT expired." };
  }
  if (typeof payload.nbf === "number" && payload.nbf > now + 30) {
    return { ok: false, reason: "JWT not yet valid." };
  }

  const tokenUse = payload.token_use;
  if (tokenUse === "access") {
    if (payload.client_id !== args.expectedClientId) {
      return { ok: false, reason: "Cognito access token client_id mismatch." };
    }
  } else if (tokenUse === "id") {
    if (payload.aud !== args.expectedClientId) {
      return { ok: false, reason: "Cognito ID token aud mismatch." };
    }
  } else {
    return { ok: false, reason: `Unsupported Cognito token_use '${String(tokenUse ?? "")}'.` };
  }

  const sub = typeof payload.sub === "string" ? payload.sub : "";
  if (!sub) {
    return { ok: false, reason: "JWT missing sub claim." };
  }

  const groups = Array.isArray(payload["cognito:groups"])
    ? payload["cognito:groups"].filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : [];

  return {
    ok: true,
    claims: {
      sub,
      email: typeof payload.email === "string" ? payload.email : null,
      username:
        typeof payload["cognito:username"] === "string"
          ? payload["cognito:username"]
          : typeof payload.username === "string"
            ? payload.username
            : null,
      groups,
      tokenUse,
      exp,
    },
  };
}

async function fetchCognitoJwks(issuer: string, forceRefresh = false): Promise<Array<Record<string, unknown>>> {
  const cached = jwksCache.get(issuer);
  const ageMs = cached ? Date.now() - cached.fetchedAtMs : Infinity;
  if (cached && !forceRefresh && ageMs < JWKS_TTL_MS) {
    return cached.jwks;
  }
  if (cached && forceRefresh && ageMs < JWKS_RETRY_COOLDOWN_MS) {
    return cached.jwks;
  }

  let resp: Response;
  try {
    resp = await fetch(`${issuer}/.well-known/jwks.json`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status >= 500) {
      if (process.env.NODE_ENV !== "test") {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      resp = await fetch(`${issuer}/.well-known/jwks.json`, {
        signal: AbortSignal.timeout(10_000),
      });
    }
  } catch {
    if (process.env.NODE_ENV !== "test") {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    resp = await fetch(`${issuer}/.well-known/jwks.json`, {
      signal: AbortSignal.timeout(10_000),
    });
  }
  if (!resp.ok) {
    throw new Error(`Failed to fetch Cognito JWKS (${resp.status}).`);
  }
  const data = (await resp.json()) as { keys?: unknown };
  const keys = Array.isArray(data.keys)
    ? data.keys.filter(
        (k): k is Record<string, unknown> => Boolean(k && typeof k === "object" && !Array.isArray(k)),
      )
    : [];
  jwksCache.set(issuer, { jwks: keys, fetchedAtMs: Date.now() });
  return keys;
}

export async function verifyCognitoJwt(
  token: string,
): Promise<{ ok: true; claims: CognitoVerifiedClaims } | { ok: false; reason: string }> {
  const cfg = getCognitoConfig();
  if (!cfg) {
    return { ok: false, reason: "Amazon Cognito is not configured." };
  }

  let jwks: Array<Record<string, unknown>>;
  try {
    jwks = await fetchCognitoJwks(cfg.issuer, false);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  let res = verifyCognitoJwtWithJwks({
    token,
    jwks,
    expectedIssuer: cfg.issuer,
    expectedClientId: cfg.clientId,
  });

  if (!res.ok && res.reason.startsWith("No matching RSA JWK")) {
    try {
      jwks = await fetchCognitoJwks(cfg.issuer, true);
      res = verifyCognitoJwtWithJwks({
        token,
        jwks,
        expectedIssuer: cfg.issuer,
        expectedClientId: cfg.clientId,
      });
    } catch {
      // Keep original mismatch error
    }
  }

  return res;
}
