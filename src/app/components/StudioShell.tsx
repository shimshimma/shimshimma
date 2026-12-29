"use client";

import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { signOutOperatorAction } from "@/app/actions";
import type { RuntimeMode } from "@/core/app-config";
import type { SystemErrorEntry } from "@/core/error-log";
import type { LibraryAsset } from "@/core/library";
import type {
  OAuthClientRule,
  OAuthPrincipalRule,
  OAuthSettingsRule,
  ShimPermissionRule,
} from "@/mcp/policy";
import type { OperatorSessionState } from "@/core/operator-auth";
import type { RunsSummaryResponse } from "@/core/runs-summary";
import type { InstalledShim } from "@/runtime/store";
import { friendlyShimName } from "@/core/ui-labels";
import type {
  ControlPanelShareLinks,
  HealthCheckItem,
  RuntimeSystemInfo,
} from "@/core/workspace-status";
import FirebaseErrorBoundary from "@/aistudio/FirebaseErrorBoundary";
import FirebaseProvider, { useFirebaseWorkspace } from "@/aistudio/FirebaseProvider";
import HomeDesk from "./HomeDesk";
import SettingsWorkspace from "./SettingsWorkspace";
import SignInModal, { BrandEmblem } from "./SignInModal";
import { notifyStudioRefresh, useStudioSync } from "./useStudioSync";
import WorkshopPanel from "./WorkshopPanel";

export type WorkspaceTab = "runs" | "shims" | "settings";
export type SettingsSectionId = "general" | "connections" | "access" | "health";
export type ShimWorkbenchMode = "try" | "access";

interface StudioShellProps {
  session: OperatorSessionState;
  runtimeMode: RuntimeMode;
  storageBackend: "firestore_aistudio" | "postgres";
  oauthEnabled: boolean;
  oauthOpenAccess: boolean;
  shareLinks: ControlPanelShareLinks;
  runsData: RunsSummaryResponse | null;
  shims: InstalledShim[];
  assets: LibraryAsset[];
  checks: HealthCheckItem[];
  systemInfo?: RuntimeSystemInfo | null;
  recentErrors: SystemErrorEntry[];
  shimPermissions: ShimPermissionRule[];
  oauthPrincipals: OAuthPrincipalRule[];
  oauthClients: OAuthClientRule[];
  oauthSettings: OAuthSettingsRule | null;
  dbError: string;
  initialTab: WorkspaceTab;
  initialSettingsSection: SettingsSectionId;
  initialShimId: string | null;
  initialShimMode: ShimWorkbenchMode;
  initialPopout: boolean;
  initialAuthError?: string | null;
}

function buildStudioUrl(params: {
  tab: WorkspaceTab;
  section?: SettingsSectionId;
  shim?: string | null;
  mode?: ShimWorkbenchMode;
  popout?: boolean;
}): string {
  const sp = new URLSearchParams();
  sp.set("tab", params.tab);
  if (params.tab === "settings" && params.section) {
    sp.set("section", params.section);
  }
  if (params.tab === "shims") {
    if (params.shim) sp.set("shim", params.shim);
    if (params.mode && params.mode !== "try") sp.set("mode", params.mode);
  }
  if (params.popout) {
    sp.set("popout", "1");
  }
  return `/?${sp.toString()}`;
}

function StudioShellInner(
  props: StudioShellProps & {
    theme: "light" | "dark";
    onChangeTheme: (next: "light" | "dark") => void;
  },
) {
  const {
    session,
    runtimeMode,
    storageBackend,
    oauthEnabled,
    oauthOpenAccess,
    shareLinks,
    runsData,
    shims,
    assets,
    checks,
    systemInfo,
    recentErrors,
    shimPermissions,
    oauthPrincipals,
    oauthClients,
    oauthSettings,
    dbError,
    initialTab,
    initialSettingsSection,
    initialShimId,
    initialShimMode,
    initialPopout,
    initialAuthError = null,
    theme,
    onChangeTheme,
  } = props;

  const router = useRouter();
  const firebase = useFirebaseWorkspace();
  const [tab, setTab] = useState<WorkspaceTab>(initialTab);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>(initialSettingsSection);
  const [selectedShimId, setSelectedShimId] = useState<string | null>(initialShimId);
  const [shimMode, setShimMode] = useState<ShimWorkbenchMode>(initialShimMode);
  const [popout, setPopout] = useState<boolean>(initialPopout);
  const canSignIn = session.canSignInWithCognito || session.canSignInWithPassword;
  const [signInOpen, setSignInOpen] = useState(Boolean(!session.canEdit && initialAuthError));
  const [authError, setAuthError] = useState<string | null>(initialAuthError);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [isSigningOut, startSignOut] = useTransition();

  const canEdit = session.canEdit;
  const authProtected = oauthEnabled && !oauthOpenAccess;

  // Cross-window live sync via BroadcastChannel
  useStudioSync(
    useCallback(() => {
      router.refresh();
    }, [router]),
  );

  // Sync URL query params without triggering full route navigation flicker
  const syncUrl = useCallback(
    (next: {
      tab: WorkspaceTab;
      section?: SettingsSectionId;
      shim?: string | null;
      mode?: ShimWorkbenchMode;
      popout?: boolean;
    }) => {
      if (typeof window === "undefined") return;
      const nextUrl = buildStudioUrl({
        tab: next.tab,
        section: next.section ?? settingsSection,
        shim: next.shim !== undefined ? next.shim : selectedShimId,
        mode: next.mode ?? shimMode,
        popout: next.popout ?? popout,
      });
      if (window.location.pathname + window.location.search !== nextUrl) {
        window.history.replaceState(null, "", nextUrl);
      }
    },
    [popout, selectedShimId, settingsSection, shimMode],
  );

  useEffect(() => {
    const onPopState = () => {
      const sp = new URLSearchParams(window.location.search);
      const rawTab = sp.get("tab");
      if (rawTab === "runs" || rawTab === "shims" || rawTab === "settings") {
        setTab(rawTab);
      } else {
        setTab("runs");
      }
      const rawSec = sp.get("section");
      if (
        rawSec === "general" ||
        rawSec === "connections" ||
        rawSec === "access" ||
        rawSec === "health"
      ) {
        setSettingsSection(rawSec);
      }
      const rawShim = sp.get("shim");
      setSelectedShimId(rawShim || null);
      const rawMode = sp.get("mode");
      if (rawMode === "try" || rawMode === "access") {
        setShimMode(rawMode);
      } else {
        setShimMode("try");
      }
      setPopout(sp.get("popout") === "1");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigateTab = useCallback(
    (nextTab: WorkspaceTab, nextSection?: SettingsSectionId) => {
      setTab(nextTab);
      const resolvedSection = nextSection ?? settingsSection;
      if (nextSection) setSettingsSection(nextSection);
      syncUrl({ tab: nextTab, section: resolvedSection });
    },
    [settingsSection, syncUrl],
  );

  const handleSelectShim = useCallback(
    (nextShimId: string | null, nextMode?: ShimWorkbenchMode) => {
      const resolvedMode = nextMode ?? shimMode;
      setSelectedShimId(nextShimId);
      if (nextMode) setShimMode(nextMode);
      syncUrl({ tab: "shims", shim: nextShimId, mode: resolvedMode });
    },
    [shimMode, syncUrl],
  );

  const handleChangeShimMode = useCallback(
    (nextMode: ShimWorkbenchMode) => {
      setShimMode(nextMode);
      syncUrl({ tab: "shims", shim: selectedShimId, mode: nextMode });
    },
    [selectedShimId, syncUrl],
  );

  const handleChangeSettingsSection = useCallback(
    (nextSection: SettingsSectionId) => {
      setSettingsSection(nextSection);
      syncUrl({ tab: "settings", section: nextSection });
    },
    [syncUrl],
  );

  const handleChangeTheme = (next: "light" | "dark") => {
    onChangeTheme(next);
    void firebase.persistTheme(next);
  };

  const handleSignOut = () => {
    startSignOut(async () => {
      await signOutOperatorAction();
      notifyStudioRefresh();
      router.refresh();
    });
  };

  const handleCopyMcp = async () => {
    if (!shareLinks.mcpUrl) return;
    try {
      await navigator.clipboard.writeText(shareLinks.mcpUrl);
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 2000);
    } catch {
      setCopiedMcp(false);
    }
  };

  const handleSyncFirestore = async () => {
    await firebase.syncSnapshot({
      theme,
      shims,
      runs: runsData?.runs ?? [],
      permissions: shimPermissions,
      clients: runsData?.clients ?? [],
      assets,
    });
  };

  const handleRestoreFirestore = async () => {
    const res = await firebase.restoreSnapshot();
    if (res.ok) {
      notifyStudioRefresh();
      router.refresh();
    }
  };

  const runsAlertCount = useMemo(() => {
    if (!runsData) return 0;
    const active = runsData.counts.active ?? 0;
    const held = runsData.held_jobs.length;
    return active > 0 || held > 0 ? Math.max(active, held) : 0;
  }, [runsData]);

  const popoutTitle = useMemo(() => {
    if (tab === "runs") return "Runs";
    if (tab === "settings") {
      const label =
        settingsSection === "connections"
          ? "Connections"
          : settingsSection === "access"
            ? "Access & OAuth"
            : settingsSection === "health"
              ? "Health & Spend"
              : "General";
      return `Settings · ${label}`;
    }
    const activeShim = shims.find((s) => s.shim_version_id === selectedShimId);
    if (activeShim) {
      const modeLabel = shimMode === "access" ? "Access" : "Try";
      return `${friendlyShimName(activeShim.shim_version_id)} · ${modeLabel}`;
    }
    return "Shims Workbench";
  }, [tab, settingsSection, shims, selectedShimId, shimMode]);

  const shellClass = popout
    ? "cs-shell cs-shell-popout"
    : tab === "shims"
      ? "cs-shell cs-shell-wide"
      : "cs-shell";

  return (
    <main className={shellClass}>
      {popout ? (
        <header className="cs-popout-bar" aria-label="Companion display bar">
          <div className="cs-popout-title">
            <span className="cs-dot cs-dot-ok" aria-hidden="true" />
            <span>
              <strong>ShimShimma</strong> · {popoutTitle}
            </span>
          </div>
          <div className="cs-inline-actions">
            <button
              type="button"
              className="cs-icon-btn"
              onClick={() => handleChangeTheme(theme === "light" ? "dark" : "light")}
              aria-label={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
              title={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
            >
              {theme === "light" ? (
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M16.8 12.1A7 7 0 0 1 7.9 3.2a7 7 0 1 0 8.9 8.9Z"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <circle cx="10" cy="10" r="3.6" stroke="currentColor" strokeWidth="1.6" />
                  <path
                    d="M10 2.5V4.2M10 15.8V17.5M17.5 10H15.8M4.2 10H2.5M15.3 4.7L14.1 5.9M5.9 14.1L4.7 15.3M15.3 15.3L14.1 14.1M5.9 5.9L4.7 4.7"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                  />
                </svg>
              )}
            </button>
            <a
              href={buildStudioUrl({
                tab,
                section: settingsSection,
                shim: selectedShimId,
                mode: shimMode,
                popout: false,
              })}
              className="cs-link-btn"
            >
              Main window
            </a>
          </div>
        </header>
      ) : (
        <>
          <header className="cs-masthead">
            <button
              type="button"
              className="cs-wordmark"
              onClick={() => navigateTab("runs")}
              aria-label="ShimShimma — go to Runs"
            >
              <BrandEmblem size={20} />
              <span className="cs-wordmark-text">
                <span>Shim</span>
                <em>Shimma</em>
              </span>
            </button>

            <nav className="cs-nav" aria-label="Main navigation">
              <button
                type="button"
                className="cs-nav-link"
                aria-current={tab === "runs" ? "page" : undefined}
                onClick={() => navigateTab("runs")}
              >
                <span>Runs</span>
                {runsAlertCount > 0 && (
                  <span className="cs-nav-badge cs-tabular" aria-label={`${runsAlertCount} active or waiting`}>
                    {runsAlertCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="cs-nav-link"
                aria-current={tab === "shims" ? "page" : undefined}
                onClick={() => navigateTab("shims")}
              >
                Shims
              </button>
              <button
                type="button"
                className="cs-nav-link"
                aria-current={tab === "settings" ? "page" : undefined}
                onClick={() => navigateTab("settings")}
              >
                Settings
              </button>
            </nav>

            <div className="cs-masthead-actions">
              {!canEdit && <span className="cs-meta cs-hide-mobile">Read only</span>}
              {shareLinks.visible && shareLinks.mcpUrl && (
                <button
                  type="button"
                  className={`cs-btn cs-btn-mcp${copiedMcp ? " cs-btn-mcp-copied" : ""}`}
                  onClick={handleCopyMcp}
                  title={`Copy Connector URL: ${shareLinks.mcpUrl}`}
                  aria-label={copiedMcp ? "Connector URL copied" : "Connector URL"}
                >
                  {copiedMcp ? (
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M3.2 8.4L6.4 11.6L12.8 4.8"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <rect
                        x="5.2"
                        y="5.2"
                        width="8"
                        height="8"
                        rx="1.6"
                        stroke="currentColor"
                        strokeWidth="1.4"
                      />
                      <path
                        d="M10.8 5.2V3.6C10.8 2.9 10.2 2.4 9.6 2.4H3.6C2.9 2.4 2.4 2.9 2.4 3.6V9.6C2.4 10.2 2.9 10.8 3.6 10.8H5.2"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                      />
                    </svg>
                  )}
                  <span>{copiedMcp ? "Copied" : "Connector URL"}</span>
                </button>
              )}
              {runtimeMode === "aistudio" && firebase.configured && !firebase.user && (
                <button
                  type="button"
                  className="cs-btn cs-btn-quiet"
                  onClick={() => void firebase.signInWithGoogle()}
                  title="Sync with Google"
                >
                  <span>
                    Sync<span className="cs-hide-mobile"> with Google</span>
                  </span>
                </button>
              )}
              <button
                type="button"
                className="cs-icon-btn"
                onClick={() => handleChangeTheme(theme === "light" ? "dark" : "light")}
                aria-label={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
                title={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
              >
                {theme === "light" ? (
                  <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path
                      d="M16.8 12.1A7 7 0 0 1 7.9 3.2a7 7 0 1 0 8.9 8.9Z"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : (
                  <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <circle cx="10" cy="10" r="3.6" stroke="currentColor" strokeWidth="1.6" />
                    <path
                      d="M10 2.5V4.2M10 15.8V17.5M17.5 10H15.8M4.2 10H2.5M15.3 4.7L14.1 5.9M5.9 14.1L4.7 15.3M15.3 15.3L14.1 14.1M5.9 5.9L4.7 4.7"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                )}
              </button>
              {!canEdit && canSignIn && (
                <button
                  type="button"
                  className="cs-btn cs-btn-primary"
                  onClick={() => setSignInOpen(true)}
                >
                  Sign in
                </button>
              )}
              {canEdit && (session.authMethod === "cognito" || session.authMethod === "session") && (
                <button
                  type="button"
                  className="cs-btn cs-btn-quiet"
                  disabled={isSigningOut}
                  onClick={handleSignOut}
                >
                  Sign out
                </button>
              )}
            </div>
          </header>

          {!canEdit && (
            <div className="cs-top-bars">
              <div className="cs-banner-readonly">
                <span>
                  {shareLinks.visible && shareLinks.mcpUrl ? (
                    <>
                      <strong>Read-only preview.</strong> Use Connector URL in the header to link your assistant to
                      enabled shims, or{" "}
                      {canSignIn
                        ? "sign in to manage shims, approvals, and settings."
                        : "sign in through SSO to make changes."}
                    </>
                  ) : (
                    <>
                      <strong>Read-only preview.</strong> Private run summaries, assistant IDs, and access rules are
                      hidden.
                      {canSignIn
                        ? " Sign in to run shims, approve requests, or manage settings."
                        : " Sign in through SSO to make changes."}
                    </>
                  )}
                </span>
                {canSignIn && (
                  <button type="button" className="cs-link-btn" onClick={() => setSignInOpen(true)}>
                    Sign in →
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {tab === "runs" &&
        (runsData ? (
          <HomeDesk
            canEdit={canEdit}
            runsData={runsData}
            assets={assets}
            checks={checks}
            popout={popout}
            mcpUrl={shareLinks.visible ? shareLinks.mcpUrl : null}
            onCopyMcp={shareLinks.visible && shareLinks.mcpUrl ? handleCopyMcp : undefined}
            copiedMcp={copiedMcp}
            onGoShims={() => navigateTab("shims")}
            onOpenSettingsSection={(sec) => navigateTab("settings", sec)}
            onRequestSignIn={canSignIn ? () => setSignInOpen(true) : undefined}
          />
        ) : (
          <div className="cs-empty">
            <h1 className="cs-display cs-empty-title">Unable to load activity</h1>
            <p className="cs-meta cs-mb-sm">{dbError}</p>
            <button type="button" className="cs-btn cs-btn-primary" onClick={() => router.refresh()}>
              Retry
            </button>
          </div>
        ))}

      {tab === "shims" && (
        <WorkshopPanel
          canEdit={canEdit}
          authProtected={authProtected}
          shims={shims}
          shimPermissions={shimPermissions}
          selectedShimId={selectedShimId}
          mode={shimMode}
          popout={popout}
          onSelectShim={handleSelectShim}
          onChangeMode={handleChangeShimMode}
          onRequestSignIn={canSignIn ? () => setSignInOpen(true) : undefined}
        />
      )}

      {tab === "settings" && (
        <SettingsWorkspace
          canEdit={canEdit}
          canSignIn={canSignIn}
          runtimeMode={runtimeMode}
          storageBackend={storageBackend}
          oauthEnabled={oauthEnabled}
          oauthOpenAccess={oauthOpenAccess}
          authProtected={authProtected}
          theme={theme}
          onChangeTheme={handleChangeTheme}
          mcpUrl={shareLinks.visible ? shareLinks.mcpUrl : null}
          spend={runsData?.spend}
          checks={checks}
          systemInfo={systemInfo}
          recentErrors={recentErrors}
          shims={shims}
          shimPermissions={shimPermissions}
          clients={runsData?.clients ?? []}
          oauthPrincipals={oauthPrincipals}
          oauthClients={oauthClients}
          oauthSettings={oauthSettings}
          activeSection={settingsSection}
          onChangeSection={handleChangeSettingsSection}
          onSyncFirestore={handleSyncFirestore}
          onRestoreFirestore={handleRestoreFirestore}
          onRequestSignIn={canSignIn ? () => setSignInOpen(true) : undefined}
        />
      )}

      {!popout && (
        <footer className="cs-footer">
          <span>
            ShimShimma · Cloud connector ·{" "}
            {runtimeMode === "aistudio" ? "AI Studio (Firestore)" : "AWS Amplify Gen 3"}
          </span>
          <Link href="/privacy">Privacy</Link>
        </footer>
      )}

      {signInOpen && (
        <SignInModal
          canSignInWithCognito={session.canSignInWithCognito}
          canSignInWithPassword={session.canSignInWithPassword}
          initialError={authError}
          onClose={() => {
            setAuthError(null);
            setSignInOpen(false);
          }}
        />
      )}
    </main>
  );
}

export default function StudioShell(props: StudioShellProps) {
  const [theme, setTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    const saved = document.documentElement.dataset.theme;
    if (saved === "dark" || saved === "light") {
      setTheme(saved);
    }
  }, []);

  const changeTheme = (next: "light" | "dark") => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("shimshimma-theme", next);
    } catch {
      // ignore storage failure
    }
  };

  return (
    <FirebaseErrorBoundary>
      <FirebaseProvider
        enabled={props.runtimeMode === "aistudio"}
        theme={theme}
        onThemeHydrated={(remote: "light" | "dark") => {
          setTheme(remote);
          document.documentElement.dataset.theme = remote;
          try {
            localStorage.setItem("shimshimma-theme", remote);
          } catch {
            // ignore storage failure
          }
        }}
      >
        <StudioShellInner {...props} theme={theme} onChangeTheme={changeTheme} />
      </FirebaseProvider>
    </FirebaseErrorBoundary>
  );
}
