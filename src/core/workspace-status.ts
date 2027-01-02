// lib/workspace-status.ts
// Pure helpers for building connection health checks, merging recent errors,
// and redacting operator-only details for read-only guest visitors.
import os from "node:os";
import {
  buildAmplifyVarCommand,
  getAppEnvironment,
  getAppName,
  getAppRegion,
  getCognitoCallbackUrl,
  getConfiguredAppOrigin,
  getRuntimeMode,
  getStorageBackendLabel,
  isLocalMode,
} from "@/core/app-config";
import { getLogLevel, type LogThreshold } from "@/core/logger";
import { getBedrockRegion, isBedrockConfigured, isPollyBridgeConfigured } from "@/aws/bridge";
import { isS3BackupConfigured } from "@/aws/s3";
import type { SystemErrorEntry } from "@/core/error-log";
import type { LibraryAsset } from "@/core/library";
import {
  getUnauthenticatedMcpRole,
  isMcpEnabled,
  isMcpOAuthConfigured,
  isMcpOAuthEnabled,
  isMcpOpenAccessEnabled,
} from "@/mcp/auth";
import { isCognitoJwtConfigured, isCognitoOAuthConfigured } from "@/aws/cognito";
import { getAgentCoreInterpreterId, isAgentCorePythonConfigured } from "@/runtime/engines/agentcore-python";
import { isCloudflareConfigured } from "@/runtime/engines/cloudflare";
import { isOpenRouterConfigured } from "@/runtime/engines/openrouter";
import { getOperatorAuthStatus } from "@/core/operator-auth";
import { getPlaywrightConfigStatus } from "@/runtime/engines/playwright";
import type { RunRecord, RunsSummaryResponse } from "@/core/runs-summary";
import type { InstalledShim } from "@/runtime/store";
import { isYouTubeConfigured } from "@/runtime/engines/youtube";

export interface HealthCheckItem {
  label: string;
  ok: boolean;
  optional?: boolean;
  detail: string;
  setupCmd?: string;
}

export interface ControlPanelShareLinks {
  visible: boolean;
  publicEnabled: boolean;
  mcpEnabled: boolean;
  mcpUrl: string | null;
}

export interface RuntimeSystemInfo {
  osLabel: string;
  arch: string;
  cpuCores: number;
  cpuModel: string | null;
  memoryTotalBytes: number;
  memoryAvailableBytes: number;
  processRssBytes: number;
  nodeVersion: string;
  uptimeSec: number;
}

export function getRuntimeSystemInfo(): RuntimeSystemInfo {
  const rawPlatform = os.platform();
  const osBase =
    rawPlatform === "linux"
      ? "Linux"
      : rawPlatform === "darwin"
        ? "macOS"
        : rawPlatform === "win32"
          ? "Windows"
          : os.type() || rawPlatform;
  const release = os.release().trim();
  const osLabel = release ? `${osBase} ${release}` : osBase;

  const cpus = os.cpus();
  const cpuCores =
    Array.isArray(cpus) && cpus.length > 0
      ? cpus.length
      : typeof os.availableParallelism === "function"
        ? os.availableParallelism()
        : 1;
  const rawModel = cpus?.[0]?.model?.trim() ?? "";
  const cpuModel =
    rawModel && rawModel.toLowerCase() !== "unknown"
      ? rawModel.replace(/\s+/g, " ")
      : null;

  const hostTotal = Math.max(0, os.totalmem());
  const hostFree = Math.max(0, os.freemem());
  const processRssBytes = Math.max(0, process.memoryUsage().rss);

  let constrained: number | undefined;
  try {
    constrained =
      typeof process.constrainedMemory === "function"
        ? process.constrainedMemory()
        : undefined;
  } catch {
    constrained = undefined;
  }

  const hasContainerCeiling =
    typeof constrained === "number" &&
    Number.isFinite(constrained) &&
    constrained > 0 &&
    constrained < hostTotal;

  const memoryTotalBytes = hasContainerCeiling ? constrained! : hostTotal;
  const memoryAvailableBytes = hasContainerCeiling
    ? Math.min(hostFree, Math.max(0, memoryTotalBytes - processRssBytes))
    : Math.min(hostTotal, hostFree);

  return {
    osLabel,
    arch: os.arch(),
    cpuCores,
    cpuModel,
    memoryTotalBytes,
    memoryAvailableBytes,
    processRssBytes,
    nodeVersion: process.version,
    uptimeSec: Math.max(0, Math.floor(os.uptime())),
  };
}

const MAX_SHARE_URL_LENGTH = 2048;

export function parseSafeHttpsUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SHARE_URL_LENGTH) return null;
  if (/\s/.test(trimmed)) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  return parsed.toString();
}

export function getControlPanelShareLinks(opts: {
  canEdit: boolean;
  origin?: string | null;
}): ControlPanelShareLinks {
  const publicEnabled = process.env.PUBLIC_SHARE_LINKS?.trim().toLowerCase() === "true";
  const mcpEnabled = isMcpEnabled();
  const visible = opts.canEdit || publicEnabled;
  if (!visible) {
    return {
      visible: false,
      publicEnabled,
      mcpEnabled,
      mcpUrl: null,
    };
  }
  const cleanOrigin = (opts.origin ?? getConfiguredAppOrigin() ?? "").trim().replace(/\/+$/, "");
  const safeOrigin = cleanOrigin ? parseSafeHttpsUrl(cleanOrigin) : null;
  const mcpUrl = safeOrigin ? `${safeOrigin.replace(/\/+$/, "")}/mcp` : null;
  return {
    visible: true,
    publicEnabled,
    mcpEnabled,
    mcpUrl,
  };
}

export { ZERO_CREDENTIAL_SHIMS, isZeroCredentialShim } from "@/core/ui-labels";

export interface AdminCloudLink {
  id: string;
  label: string;
  description: string;
  href: string;
  category: "amplify" | "logs" | "monitoring" | "aws";
  badge?: string;
}

export interface AdminCliShortcut {
  label: string;
  command: string;
}

export interface AdminCloudConsoleData {
  region: string;
  appName: string;
  environment: string;
  logLevel: LogThreshold;
  links: AdminCloudLink[];
  cliShortcuts: AdminCliShortcut[];
}

export function encodeCloudWatchLogGroup(groupName: string): string {
  return groupName.replace(/\//g, "$252F");
}

function buildCloudWatchLogGroupUrl(region: string, groupName: string): string {
  return `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${encodeURIComponent(region)}#logsV2:log-groups/log-group/${encodeCloudWatchLogGroup(groupName)}`;
}

export function buildAdminCloudConsoleData(): AdminCloudConsoleData {
  const region = getAppRegion();
  const appName = getAppName();
  const environment = getAppEnvironment();
  const logLevel = getLogLevel();
  const appId = process.env.AMPLIFY_APP_ID?.trim() || "";
  const bucket = (process.env.BUCKET_NAME || process.env.S3_BUCKET || "").trim();
  const bucketRegion = (process.env.BUCKET_REGION || region).trim();
  const poolId = process.env.COGNITO_USER_POOL_ID?.trim() || "";
  const poolRegionMatch = poolId.match(/^([a-z]{2}-[a-z]+-\d+)_/);
  const cognitoRegion = poolRegionMatch?.[1] || process.env.COGNITO_REGION?.trim() || region;
  const bedrockRegion = getBedrockRegion();

  const runtimeGroup = `/aws/amplifygen3/${appName}/${environment}/runtime-logs.local`;
  const accessGroup = `/aws/amplifygen3/${appName}/${environment}/access-logs`;
  const dbGroup = `/aws/amplifygen3/${appName}/${environment}/database-logs`;
  const buildGroup = `/aws/amplifygen3/${appName}/build`;
  const wafGroup = `/aws/amplifygen3/${appName}/${environment}/waf`;

  const amplifyHref = appId
    ? `https://${region}.console.aws.amazon.com/amplify/apps/${encodeURIComponent(appId)}`
    : `https://${region}.console.aws.amazon.com/amplify/apps`;

  const cognitoHref = poolId
    ? `https://${cognitoRegion}.console.aws.amazon.com/cognito/v2/idp/user-pools/${encodeURIComponent(poolId)}/users?region=${encodeURIComponent(cognitoRegion)}`
    : `https://${cognitoRegion}.console.aws.amazon.com/cognito/v2/idp/user-pools?region=${encodeURIComponent(cognitoRegion)}`;

  const s3Href = bucket
    ? `https://s3.console.aws.amazon.com/s3/buckets/${encodeURIComponent(bucket)}?region=${encodeURIComponent(bucketRegion)}`
    : `https://s3.console.aws.amazon.com/s3/buckets?region=${encodeURIComponent(bucketRegion)}`;

  const rawLinks: AdminCloudLink[] = [
    {
      id: "amplify-app",
      label: "Amplify Console",
      description: `App '${appName}' (${environment}): deployments, env vars & secrets, domains.`,
      href: amplifyHref,
      category: "amplify",
      badge: "App",
    },
    {
      id: "database-logs",
      label: "Database Logs",
      description: "Managed Postgres errors, slow queries, and DDL statements (100% sampled).",
      href: buildCloudWatchLogGroupUrl(region, dbGroup),
      category: "amplify",
      badge: "Postgres",
    },
    {
      id: "cw-runtime",
      label: "Runtime Logs",
      description: "100% of structured JSON app logs (MCP, OAuth, shims, engines, DB, S3).",
      href: buildCloudWatchLogGroupUrl(region, runtimeGroup),
      category: "logs",
      badge: "100%",
    },
    {
      id: "cw-access",
      label: "Access Logs",
      description: "HTTP web & backend /rest + /auth request logs (5% default in production).",
      href: buildCloudWatchLogGroupUrl(region, accessGroup),
      category: "logs",
      badge: "HTTP",
    },
    {
      id: "cw-build",
      label: "Build & Deploy Logs",
      description: "Full deployment build output and migration logs ([migrate]).",
      href: buildCloudWatchLogGroupUrl(region, buildGroup),
      category: "logs",
      badge: "Build",
    },
    {
      id: "cw-waf",
      label: "Firewall (WAF) Logs",
      description: "AWS WAF allow/block request decisions (enable sampling via logs-config).",
      href: buildCloudWatchLogGroupUrl(region, wafGroup),
      category: "logs",
      badge: "WAF",
    },
    {
      id: "cw-insights",
      label: "CloudWatch Logs Insights",
      description: "Run structured JSON queries across runtime, access, and database logs.",
      href: `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${encodeURIComponent(region)}#logsV2:logs-insights`,
      category: "logs",
      badge: "Query",
    },
    {
      id: "cw-metrics",
      label: "CloudWatch Metrics",
      description: "Unsampled AWS/AmplifyGen3 metrics (Web*, Compute*, Waf*, Backend*, Database*).",
      href: `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${encodeURIComponent(region)}#metricsV2:graph=~();namespace=AWS/AmplifyGen3`,
      category: "monitoring",
      badge: "Unsampled",
    },
    {
      id: "cw-alarms",
      label: "CloudWatch Alarms",
      description: "Create and review alarms for 5xx errors, throttling, latency, and storage.",
      href: `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${encodeURIComponent(region)}#alarmsV2:`,
      category: "monitoring",
      badge: "Alerts",
    },
    {
      id: "secrets-manager",
      label: "AWS Secrets Manager",
      description: `Regional secrets console (${region}). Amplify env secrets live under Amplify Console.`,
      href: `https://${region}.console.aws.amazon.com/secretsmanager/listsecrets?region=${encodeURIComponent(region)}`,
      category: "aws",
      badge: "Secrets",
    },
    {
      id: "cognito",
      label: "Amazon Cognito",
      description: poolId ? `User Pool ${poolId}: users, passwords, and shim-* groups.` : "User pools, users, and shim-* groups.",
      href: cognitoHref,
      category: "aws",
      badge: "Auth",
    },
    {
      id: "s3",
      label: "Amazon S3",
      description: bucket ? `Bucket '${bucket}': uploads, artifacts, and backups.` : "S3 buckets for uploads, artifacts, and backups.",
      href: s3Href,
      category: "aws",
      badge: "Storage",
    },
    {
      id: "bedrock",
      label: "Amazon Bedrock",
      description: `Model access and inference overview in ${bedrockRegion}.`,
      href: `https://${bedrockRegion}.console.aws.amazon.com/bedrock/home?region=${encodeURIComponent(bedrockRegion)}#/overview`,
      category: "aws",
      badge: "AI",
    },
  ];

  const links = rawLinks.filter((item) => Boolean(parseSafeHttpsUrl(item.href)));

  const cliShortcuts: AdminCliShortcut[] = [
    {
      label: "Tail live runtime logs",
      command: `aws amplifygen3 logs get -e ${environment} -a ${appName} --region ${region} -f`,
    },
    {
      label: "Filter error & warn JSON logs",
      command: `aws amplifygen3 logs get -e ${environment} -a ${appName} --region ${region} --filter '{ $.level = "error" || $.level = "warn" }'`,
    },
    {
      label: "Read Postgres database logs",
      command: `aws amplifygen3 logs get --log-type database -e ${environment} -a ${appName} --region ${region} --since 1h`,
    },
    {
      label: "Set runtime LOG_LEVEL to debug",
      command: `aws amplifygen3 var set LOG_LEVEL debug -e ${environment} -a ${appName} --region ${region}`,
    },
    {
      label: "List Amplify env vars & secrets",
      command: `aws amplifygen3 var list -e ${environment} -a ${appName} --region ${region}`,
    },
    {
      label: "Open Managed Postgres SQL shell",
      command: `aws amplifygen3 db connect -e ${environment} -a ${appName} --region ${region}`,
    },
  ];

  return {
    region,
    appName,
    environment,
    logLevel,
    links,
    cliShortcuts,
  };
}

export function buildWorkspaceChecks(opts: {
  includeSetupCommands: boolean;
  origin?: string;
}): HealthCheckItem[] {
  const runtimeMode = getRuntimeMode();
  const localMode = isLocalMode();
  const storageBackend = getStorageBackendLabel();
  const mcpEnabled = isMcpEnabled();
  const mcpOAuthEnabled = isMcpOAuthEnabled();
  const mcpOAuthConfigured = isMcpOAuthConfigured();
  const mcpOpenAccess = isMcpOpenAccessEnabled();
  const cognitoJwtConfigured = isCognitoJwtConfigured();
  const cognitoOAuthConfigured = isCognitoOAuthConfigured();
  const publicShareLinks = process.env.PUBLIC_SHARE_LINKS?.trim().toLowerCase() === "true";
  const resolvedOrigin = (opts.origin ?? getConfiguredAppOrigin() ?? "").trim().replace(/\/+$/, "");
  const callbackUrl = resolvedOrigin ? getCognitoCallbackUrl(resolvedOrigin) : null;
  const activeEnv = getAppEnvironment();
  const youtubeConfigured = isYouTubeConfigured();
  const pollyBridgeConfigured = isPollyBridgeConfigured();
  const bedrockConfigured = isBedrockConfigured();
  const bedrockRegion = getBedrockRegion();
  const cloudflareConfigured = isCloudflareConfigured();
  const openrouterConfigured = isOpenRouterConfigured();
  const operatorAuth = getOperatorAuthStatus();
  const playwrightStatus = getPlaywrightConfigStatus();
  const agentCoreConfigured = isAgentCorePythonConfigured();
  const agentCoreId = getAgentCoreInterpreterId();
  const s3BackupConfigured = isS3BackupConfigured();
  const mockAwsBridge = process.env.MOCK_AWS_BRIDGE === "true";

  const maybeCmd = (cmd: string | undefined) => (opts.includeSetupCommands ? cmd : undefined);

  const rawChecks: HealthCheckItem[] = [
    {
      label: "Runtime mode & storage",
      ok: true,
      detail:
        runtimeMode === "local"
          ? storageBackend === "memory"
            ? "Local mode active · In-memory fallback store (set DATABASE_URL or deploy on AWS Amplify Gen 3 for Postgres)"
            : "Local mode active · Postgres configured"
          : "AWS Amplify Gen 3 mode (default) · Managed Postgres + S3",
    },
    {
      label: "Assistant connector",
      ok: mcpEnabled,
      detail: !mcpOAuthEnabled
        ? mcpOpenAccess
          ? `Connector is live — no sign-in needed (access level: ${getUnauthenticatedMcpRole()})`
          : "Connector is live and protected with an access key"
        : cognitoOAuthConfigured && mcpOAuthConfigured
          ? "Connector is live and protected with sign-in"
          : mcpOAuthConfigured
            ? "Connector is live and protected with sign-in"
            : cognitoJwtConfigured
              ? "Connector is live and protected with token sign-in"
              : mcpOpenAccess
                ? `Connector is live — no sign-in needed (access level: ${getUnauthenticatedMcpRole()})`
                : mcpEnabled
                  ? "Connector is live and protected with an access key"
                  : "Set up a connector secret or enable open access to connect assistants",
      setupCmd:
        mcpEnabled || localMode
          ? undefined
          : maybeCmd(buildAmplifyVarCommand("MCP_OAUTH_SECRET", { secret: true, env: activeEnv })),
    },
    {
      label: "User sign-in & permissions",
      ok: cognitoJwtConfigured,
      optional: true,
      detail: !mcpOAuthEnabled
        ? "Sign-in is currently turned off"
        : cognitoOAuthConfigured
          ? `Sign-in and group permissions are active${callbackUrl ? ` (callback: ${callbackUrl})` : ""}`
          : cognitoJwtConfigured
            ? "Direct token sign-in is active (add a sign-in domain for hosted login)"
            : `Optional — connect Amazon Cognito for individual sign-in and group permissions${callbackUrl ? ` (callback: ${callbackUrl})` : ""}`,
      setupCmd:
        cognitoJwtConfigured || !mcpOAuthEnabled || localMode
          ? undefined
          : maybeCmd(buildAmplifyVarCommand("COGNITO_USER_POOL_ID", { placeholder: "<pool-id>", env: activeEnv })),
    },
    {
      label: "Amazon S3 storage & uploads",
      ok: s3BackupConfigured,
      optional: localMode,
      detail: s3BackupConfigured
        ? "Handling uploads, staged files, and direct downloads"
        : localMode
          ? "Optional in local mode — in-memory store active"
          : "Set BUCKET_NAME or S3_BUCKET for direct S3 uploads (Postgres fallback active)",
      setupCmd:
        s3BackupConfigured || localMode
          ? undefined
          : maybeCmd(buildAmplifyVarCommand("S3_BUCKET", { placeholder: "<bucket-name>", env: activeEnv })),
    },
    {
      label: "Workspace lock",
      ok: operatorAuth.configured,
      optional: true,
      detail: operatorAuth.configured
        ? operatorAuth.mode === "cognito"
          ? "Read-only for guests; sign in with Amazon Cognito to edit"
          : "Read-only for guests; sign in to edit"
        : "Open mode — connect Amazon Cognito before sharing",
      setupCmd: operatorAuth.configured
        ? undefined
        : maybeCmd(buildAmplifyVarCommand("COGNITO_USER_POOL_ID", { placeholder: "<pool-id>", env: activeEnv })),
    },
    {
      label: "Share links & public demo",
      ok: publicShareLinks,
      optional: true,
      detail: publicShareLinks
        ? "Connector link visible to guests"
        : "Connector link visible to admins only",
      setupCmd: publicShareLinks
        ? undefined
        : maybeCmd(buildAmplifyVarCommand("PUBLIC_SHARE_LINKS", { placeholder: "true", env: activeEnv })),
    },
    {
      label: "YouTube",
      ok: youtubeConfigured,
      optional: true,
      detail: youtubeConfigured ? "Ready to upload and update videos" : "Connect YouTube to upload videos",
    },
    {
      label: "Polly",
      ok: pollyBridgeConfigured,
      optional: true,
      detail: mockAwsBridge ? "Test mode" : pollyBridgeConfigured ? "Ready for spoken audio" : "Add voice credentials to turn scripts into audio",
    },
    {
      label: "Bedrock",
      ok: bedrockConfigured,
      optional: true,
      detail: mockAwsBridge ? `Test mode (${bedrockRegion})` : bedrockConfigured ? `Ready (${bedrockRegion})` : "Connect Bedrock to compare AWS models",
    },
    {
      label: "Cloudflare Workers AI",
      ok: cloudflareConfigured,
      optional: true,
      detail: mockAwsBridge ? "Test mode" : cloudflareConfigured ? "Ready" : "Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID",
      setupCmd: cloudflareConfigured
        ? undefined
        : maybeCmd(buildAmplifyVarCommand("CLOUDFLARE_API_TOKEN", { secret: true, env: activeEnv })),
    },
    {
      label: "OpenRouter",
      ok: openrouterConfigured,
      optional: true,
      detail: mockAwsBridge ? "Test mode" : openrouterConfigured ? "Ready" : "Add a key to try extra AI models",
      setupCmd: openrouterConfigured
        ? undefined
        : maybeCmd(buildAmplifyVarCommand("OPENROUTER_API_KEY", { secret: true, env: activeEnv })),
    },
    {
      label: "Playwright",
      ok: playwrightStatus.ok,
      detail: playwrightStatus.ok ? "Ready to record webpages" : "Browser not found in this environment",
    },
    {
      label: "Python runtime (AgentCore)",
      ok: agentCoreConfigured,
      optional: true,
      detail: mockAwsBridge && agentCoreConfigured
        ? `Test mode (${agentCoreId})`
        : agentCoreConfigured
          ? `Ready (${agentCoreId})`
          : localMode
            ? "Local python3/venv fallback (set AGENTCORE_CODE_INTERPRETER_ID for AWS microVMs)"
            : "Run './setup.sh agentcore' to enable python_venv shims on Amplify",
      setupCmd: agentCoreConfigured || localMode ? undefined : maybeCmd("./setup.sh agentcore"),
    },
  ];

  if (!opts.includeSetupCommands) {
    return rawChecks.map((item) => ({
      label: item.label,
      ok: item.ok,
      ...(item.optional !== undefined ? { optional: item.optional } : {}),
      detail: item.ok ? "Connected" : item.optional ? "Optional" : "Unavailable",
    }));
  }

  return rawChecks;
}

export function mergeRecentErrors(
  inMemoryErrors: SystemErrorEntry[],
  runs: RunRecord[],
  limit = 10,
): SystemErrorEntry[] {
  const seenJobIds = new Set(
    inMemoryErrors.map((e) => e.job_id).filter((id): id is string => Boolean(id)),
  );
  const dbFailures: SystemErrorEntry[] = runs
    .filter((r) => r.state === "failed" && !seenJobIds.has(r.job_id))
    .slice(0, limit)
    .map((r) => ({
      ts: r.updated_at,
      severity: "error",
      category: "shim",
      code: r.error_code ?? "JOB_FAILED",
      message: r.error_message ?? r.summary ?? "Task failed.",
      hint: r.error_hint ?? undefined,
      shim: r.shim_version_id,
      task: r.task_name,
      job_id: r.job_id,
      client_id: r.client_id,
    }));
  return [...inMemoryErrors, ...dbFailures]
    .sort((a, b) => (a.ts < b.ts ? 1 : -1))
    .slice(0, limit);
}

export function redactForReadOnlyView(input: {
  runsData: RunsSummaryResponse | null;
  shims: InstalledShim[];
  assets: LibraryAsset[];
  allowPublicShowcaseAssets?: boolean;
}): {
  runsData: RunsSummaryResponse | null;
  shims: InstalledShim[];
  assets: LibraryAsset[];
} {
  const redactRun = (r: RunRecord): RunRecord => ({
    ...r,
    client_id: "assistant",
    target_client_id: null,
    summary: null,
    error_code: null,
    error_message: null,
    error_hint: null,
    output_preview: null,
    logs: [],
    missing_inputs: [],
    download_url: null,
    watch_url: null,
    artifact_id: null,
    artifacts: [],
    completed_by: null,
    video_id: null,
    target_action: null,
    outcome: null,
  });

  const runsData: RunsSummaryResponse | null = input.runsData
    ? {
        counts: input.runsData.counts,
        clients: [],
        held_jobs: [],
        runs: input.runsData.runs.map(redactRun),
      }
    : null;

  const shims: InstalledShim[] = input.shims.map((s) => {
    const rawQ = s.readiness_report?.quarantine;
    const quarantineUntil =
      s.readiness_status === "quarantined" &&
      rawQ &&
      typeof rawQ === "object" &&
      !Array.isArray(rawQ) &&
      typeof (rawQ as { quarantine_until?: unknown }).quarantine_until === "string"
        ? (rawQ as { quarantine_until: string }).quarantine_until
        : null;
    return {
      ...s,
      manifest_json: {},
      readiness_report: {
        ...(quarantineUntil ? { quarantine: { quarantine_until: quarantineUntil } } : {}),
      },
      recent_revisions: [],
    };
  });

  const showPublicAssets =
    input.allowPublicShowcaseAssets ??
    process.env.PUBLIC_SHOWCASE_ASSETS?.trim().toLowerCase() === "true";

  const assets: LibraryAsset[] = showPublicAssets
    ? input.assets.map((a) => ({
        ...a,
        title: `${a.source_tool} output`,
        summary: null,
        source_client: "Assistant",
        target_client: null,
        download_url: "",
        inline_url: "",
        watch_url: null,
      }))
    : [];

  return { runsData, shims, assets };
}
