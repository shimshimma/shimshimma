import { headers } from "next/headers";
import StudioShell, {
  type SettingsSectionId,
  type ShimWorkbenchMode,
  type WorkspaceTab,
} from "@/app/components/StudioShell";
import {
  getRuntimeMode,
  getStorageBackendLabel,
  resolvePublicOrigin,
} from "@/core/app-config";
import { pool } from "@/aws/db";
import { getRecentErrors } from "@/core/error-log";
import { maybeRunHousekeeping } from "@/core/housekeeping";
import { loadLibraryAssets, type LibraryAsset } from "@/core/library";
import { getRecentLogEvents } from "@/core/logger";
import { isMcpOAuthEnabled, isMcpOpenAccessEnabled } from "@/mcp/auth";
import { loadPermissionsSnapshot, type PermissionsSnapshot } from "@/mcp/permissions-store";
import { getOperatorSessionState } from "@/core/operator-auth";
import { getRunsSummary, type RunsSummaryResponse } from "@/core/runs-summary";
import { loadInstalledShims, type InstalledShim } from "@/runtime/store";
import {
  buildAdminCloudConsoleData,
  buildWorkspaceChecks,
  getControlPanelShareLinks,
  getRuntimeSystemInfo,
  mergeRecentErrors,
  redactForReadOnlyView,
} from "@/core/workspace-status";

function firstParam(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return (val[0] ?? "").trim();
  return typeof val === "string" ? val.trim() : "";
}

function parseTab(raw: string): WorkspaceTab {
  if (raw === "shims" || raw === "settings" || raw === "runs") return raw;
  return "runs";
}

function parseSettingsSection(raw: string): SettingsSectionId {
  if (
    raw === "amplify" ||
    raw === "connections" ||
    raw === "oauth" ||
    raw === "access" ||
    raw === "keys" ||
    raw === "health" ||
    raw === "general"
  ) {
    return raw;
  }
  return "connections";
}

function parseShimMode(raw: string): ShimWorkbenchMode {
  if (raw === "try" || raw === "access") return raw;
  return "try";
}

function parseAuthError(raw: string): string | null {
  switch (raw) {
    case "not_admin":
      return "Your Amazon Cognito account does not have admin access to manage this workspace. Ask an admin to add you to the shim-admin group.";
    case "cognito_cancelled":
      return "Amazon Cognito sign-in was cancelled.";
    case "cognito_failed":
      return "Amazon Cognito sign-in failed. Please try again.";
    case "cognito_not_configured":
      return "Amazon Cognito sign-in is not configured on this workspace.";
    case "invalid_state":
      return "Your sign-in session expired or did not match. Please try again.";
    default:
      return null;
  }
}

export default async function StudioPage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const session = await getOperatorSessionState();

  const initialTab = parseTab(firstParam(searchParams.tab));
  const initialSettingsSection = parseSettingsSection(firstParam(searchParams.section));
  const initialShimId = firstParam(searchParams.shim) || null;
  const initialShimMode = parseShimMode(firstParam(searchParams.mode));
  const initialPopout = firstParam(searchParams.popout) === "1";
  const initialAuthError = parseAuthError(firstParam(searchParams.auth_error));

  const runtimeMode = getRuntimeMode();
  const storageBackend = getStorageBackendLabel();
  const oauthEnabled = isMcpOAuthEnabled();
  const oauthOpenAccess = isMcpOpenAccessEnabled();

  let dbError = "Unable to connect right now.";
  let initialRuns: RunsSummaryResponse | null = null;
  let initialShims: InstalledShim[] = [];
  let initialAssets: LibraryAsset[] = [];
  let permissions: PermissionsSnapshot = {
    shimPermissions: [],
    oauthPrincipals: [],
    oauthClients: [],
    oauthSettings: {
      allowed_redirect_origins: [],
      scopes_supported: ["mcp:tools"],
      access_token_ttl_sec: 86_400,
      refresh_token_ttl_sec: 2_592_000,
    },
  };

  try {
    await pool.query("SELECT 1");
    if (session.canEdit || !oauthEnabled) {
      void maybeRunHousekeeping(60);
    }
    [initialRuns, initialShims, initialAssets, permissions] = await Promise.all([
      getRunsSummary({ limit: 40 }),
      loadInstalledShims({ includeUnpublished: session.canEdit }),
      loadLibraryAssets({ limit: 40 }),
      loadPermissionsSnapshot("default"),
    ]);
  } catch (err) {
    dbError = err instanceof Error ? err.message : "Database check failed";
  }

  const headerStore = await headers();
  const origin = resolvePublicOrigin(headerStore);
  const shareLinks = getControlPanelShareLinks({ canEdit: session.canEdit, origin });
  const checks = buildWorkspaceChecks({
    includeSetupCommands: session.canEdit,
    origin: origin ?? undefined,
  });
  const recentErrors = session.canEdit
    ? mergeRecentErrors(getRecentErrors(15), initialRuns?.runs ?? [], 15)
    : [];

  const showLivePreview = session.canEdit || !oauthEnabled;
  const viewData = showLivePreview
    ? { runsData: initialRuns, shims: initialShims, assets: initialAssets }
    : redactForReadOnlyView({
        runsData: initialRuns,
        shims: initialShims,
        assets: initialAssets,
      });

  const systemInfo = session.canEdit ? getRuntimeSystemInfo() : null;
  const adminCloudConsole =
    session.canEdit && runtimeMode === "amplify" ? buildAdminCloudConsoleData() : null;
  const recentLogs = session.canEdit ? getRecentLogEvents({ limit: 40 }) : [];

  return (
    <StudioShell
      session={session}
      runtimeMode={runtimeMode}
      storageBackend={storageBackend}
      oauthEnabled={oauthEnabled}
      oauthOpenAccess={oauthOpenAccess}
      shareLinks={shareLinks}
      runsData={viewData.runsData}
      shims={viewData.shims}
      assets={viewData.assets}
      checks={checks}
      systemInfo={systemInfo}
      adminCloudConsole={adminCloudConsole}
      recentLogs={recentLogs}
      recentErrors={recentErrors}
      shimPermissions={session.canEdit ? permissions.shimPermissions : []}
      oauthPrincipals={session.canEdit ? permissions.oauthPrincipals : []}
      oauthClients={session.canEdit ? permissions.oauthClients : []}
      oauthSettings={session.canEdit ? permissions.oauthSettings : null}
      dbError={session.canEdit ? dbError : "Unable to load right now."}
      initialTab={initialTab}
      initialSettingsSection={initialSettingsSection}
      initialShimId={initialShimId}
      initialShimMode={initialShimMode}
      initialPopout={initialPopout}
      initialAuthError={initialAuthError}
    />
  );
}
