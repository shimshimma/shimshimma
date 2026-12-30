// lib/app-config.ts
// Zero-dependency runtime configuration helpers for AWS Amplify Gen 3 and Google AI Studio modes.
// Defaults to "amplify" unless SHIMSHIMMA_MODE (or NEXT_PUBLIC_SHIMSHIMMA_MODE) is set to "aistudio".
// Automatically reads AMPLIFY_APP_NAME / AMPLIFY_ENVIRONMENT_NAME injected by Amplify Gen 3,
// plus optional SHIMSHIMMA_APP_NAME / SHIMSHIMMA_ENV / SHIMSHIMMA_BRAND_NAME overrides.

export type RuntimeMode = "amplify" | "aistudio";

const APP_NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const HOST_LABEL_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::(\d{1,5}))?$/i;
const IPV6_LOOPBACK_RE = /^\[::1\](?::(\d{1,5}))?$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isAiStudioHostUrl(raw: string | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return (
      host.endsWith(".run.app") ||
      host.endsWith(".usercontent.goog") ||
      host.endsWith(".aistudio.google.com") ||
      host.endsWith(".cloudshell.dev")
    );
  } catch {
    return false;
  }
}

export function getRuntimeMode(): RuntimeMode {
  const raw = (
    process.env.SHIMSHIMMA_MODE?.trim() ||
    process.env.NEXT_PUBLIC_SHIMSHIMMA_MODE?.trim() ||
    ""
  ).toLowerCase();
  if (raw === "aistudio" || raw === "ai-studio" || raw === "ai_studio") {
    return "aistudio";
  }
  if (raw === "amplify") {
    return "amplify";
  }
  const onAiStudioRuntime =
    Boolean(process.env.K_SERVICE?.trim()) ||
    isAiStudioHostUrl(process.env.APP_URL);
  const hasAmplifyApp = Boolean(process.env.AMPLIFY_APP_NAME?.trim());
  if (onAiStudioRuntime && !hasPostgresEnvConfig() && !hasAmplifyApp) {
    return "aistudio";
  }
  return "amplify";
}

export function isAiStudioMode(): boolean {
  return getRuntimeMode() === "aistudio";
}

export function isAmplifyMode(): boolean {
  return getRuntimeMode() === "amplify";
}

export function isShimLabMode(): boolean {
  const raw = process.env.SHIMSHIMMA_LAB_MODE?.trim().toLowerCase() ?? "";
  if (raw === "true" || raw === "1" || raw === "yes" || raw === "on") {
    return true;
  }
  if (raw === "false" || raw === "0" || raw === "no" || raw === "off") {
    return false;
  }
  return isAiStudioMode();
}

export function getAppName(): string {
  const raw =
    process.env.SHIMSHIMMA_APP_NAME?.trim() ||
    process.env.AMPLIFY_APP_NAME?.trim() ||
    "";
  return raw || "shim";
}

export function getAppEnvironment(): string {
  const raw =
    process.env.SHIMSHIMMA_ENV?.trim() ||
    process.env.AMPLIFY_ENVIRONMENT_NAME?.trim() ||
    "";
  return raw || (isAiStudioMode() ? "aistudio" : "production");
}

export function getAppRegion(): string {
  return (
    process.env.AWS_REGION?.trim() ||
    process.env.AWS_DEFAULT_REGION?.trim() ||
    "us-east-1"
  );
}

export function getAppBrandName(): string {
  return process.env.SHIMSHIMMA_BRAND_NAME?.trim() || "ShimShimma";
}

export function isLocalhostHostname(hostHeader: string): boolean {
  const lower = hostHeader.toLowerCase();
  if (lower.startsWith("[::1]")) return true;
  const hostname = lower.split(":")[0] ?? "";
  return hostname === "localhost" || hostname === "127.0.0.1";
}

export function sanitizeHostHeader(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim() ?? "";
  if (!first || first.length > 253) return null;
  if (hasControlChars(first) || /[\s@/?#\\]/.test(first)) return null;

  const ipv6Match = first.match(IPV6_LOOPBACK_RE);
  if (ipv6Match) {
    const portStr = ipv6Match[1];
    if (portStr !== undefined) {
      const port = Number(portStr);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    return first.toLowerCase();
  }

  const match = first.match(HOST_LABEL_RE);
  if (!match) return null;
  const portStr = match[1];
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return first.toLowerCase();
}

export function normalizeOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 2048) return null;
  if (hasControlChars(trimmed) || /\s/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.hash) return null;
  const isLocal =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    return null;
  }
  return parsed.origin;
}

export function getConfiguredAppOrigin(): string | null {
  const explicit = normalizeOrigin(process.env.AMPLIFY_APP_ORIGIN);
  if (explicit) return explicit;

  if (isAiStudioMode()) {
    const aiStudioOrigin = normalizeOrigin(process.env.APP_URL);
    if (aiStudioOrigin) return aiStudioOrigin;
  }

  const appName = (
    process.env.SHIMSHIMMA_APP_NAME?.trim() ||
    process.env.AMPLIFY_APP_NAME?.trim() ||
    ""
  ).toLowerCase();
  if (!appName || !APP_NAME_RE.test(appName)) return null;

  const env = (
    process.env.SHIMSHIMMA_ENV?.trim() ||
    process.env.AMPLIFY_ENVIRONMENT_NAME?.trim() ||
    ""
  ).toLowerCase();
  if (!env || env === "production") {
    return `https://${appName}.amplify.app`;
  }
  return null;
}

export function isAmplifyRelayConfigured(): boolean {
  return Boolean(
    process.env.AMPLIFY_BACKEND_BRANCH_ARN?.trim() ||
      process.env.AMPLIFY_DATABASE_HOST?.trim(),
  );
}

export function hasPostgresEnvConfig(): boolean {
  return Boolean(
    isAmplifyRelayConfigured() ||
      process.env.DATABASE_URL?.trim() ||
      process.env.AMPLIFY_DATABASE_URL?.trim() ||
      process.env.DB_CONNECTION_STRING?.trim() ||
      process.env.PGHOST?.trim(),
  );
}

export function getStorageBackendLabel(): "firestore_aistudio" | "postgres" {
  if (isAiStudioMode() && !hasPostgresEnvConfig()) {
    return "firestore_aistudio";
  }
  return "postgres";
}

export function resolvePublicOrigin(
  headerStore: { get(name: string): string | null },
  fallbackUrl?: string,
): string {
  const explicit = normalizeOrigin(process.env.AMPLIFY_APP_ORIGIN);
  if (explicit) return explicit;

  const sanitizedHost =
    sanitizeHostHeader(headerStore.get("x-forwarded-host")) ??
    sanitizeHostHeader(headerStore.get("host"));
  if (sanitizedHost) {
    if (isLocalhostHostname(sanitizedHost)) {
      const rawProto = headerStore.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
      const proto = rawProto === "https" ? "https" : "http";
      const candidate = normalizeOrigin(`${proto}://${sanitizedHost}`);
      if (candidate) return candidate;
    } else {
      const candidate = normalizeOrigin(`https://${sanitizedHost}`);
      if (candidate) return candidate;
    }
  }

  const configured = getConfiguredAppOrigin();
  if (configured) return configured;

  if (fallbackUrl) {
    const parsedFallback = normalizeOrigin(fallbackUrl);
    if (parsedFallback) return parsedFallback;
  }
  return "";
}

export function getCognitoCallbackUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/api/mcp/oauth/cognito/callback`;
}

export function getAppUserAgent(suffix?: string): string {
  const brand = getAppBrandName();
  const origin = getConfiguredAppOrigin() ?? "https://shim.amplify.app";
  return `${brand}${suffix ? `-${suffix}` : ""}/1.0 (+${origin})`;
}

export function buildAmplifyVarCommand(
  name: string,
  opts?: { secret?: boolean; placeholder?: string; env?: string },
): string {
  const appName = getAppName();
  const env = opts?.env ?? getAppEnvironment();
  const appFlag =
    process.env.SHIMSHIMMA_APP_NAME?.trim() || process.env.AMPLIFY_APP_NAME?.trim()
      ? ` --app ${appName}`
      : "";
  const valPart = opts?.secret
    ? " --secret"
    : opts?.placeholder
      ? ` ${opts.placeholder}`
      : "";
  return `aws amplifygen3 var set ${name}${valPart} -e ${env}${appFlag}`;
}
