"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  deleteOAuthClientAction,
  deleteOAuthPrincipalAction,
  updateClientRoleAction,
  updateClientTierAction,
  updateOAuthClientAction,
  updateOAuthSettingsAction,
  upsertOAuthPrincipalAction,
  type ActionResult,
} from "@/app/actions";
import type { RuntimeMode } from "@/core/app-config";
import type { ClientRole, ClientTier } from "@/core/client-roles";
import type { SystemErrorEntry } from "@/core/error-log";
import {
  MCP_ROLES,
  type McpRole,
  type OAuthClientRule,
  type OAuthPrincipalMatchType,
  type OAuthPrincipalRule,
  type OAuthSettingsRule,
  type ShimPermissionRule,
} from "@/mcp/policy";
import type { ClientSummary } from "@/core/runs-summary";
import type { InstalledShim } from "@/runtime/store";
import type { SpendSummary } from "@/core/spend-guard";
import {
  formatFriendlyTime,
  formatMemoryBytes,
  formatUptime,
  friendlyClientName,
} from "@/core/ui-labels";
import type { HealthCheckItem, RuntimeSystemInfo } from "@/core/workspace-status";
import { useFirebaseWorkspace } from "@/aistudio/FirebaseProvider";
import type { SettingsSectionId } from "./StudioShell";
import { notifyStudioRefresh } from "./useStudioSync";

const SECTION_ITEMS: Array<{ id: SettingsSectionId; label: string; description: string }> = [
  { id: "general", label: "General", description: "Theme, workspace mode, system details, and cloud sync." },
  { id: "connections", label: "Connections", description: "Connector URL and linked assistants." },
  { id: "access", label: "Access & OAuth", description: "Sign-in policies, principals, and clients." },
  { id: "health", label: "Health & Spend", description: "Checks, budgets, and recent errors." },
];

export default function SettingsWorkspace({
  canEdit,
  canSignIn,
  runtimeMode,
  storageBackend,
  oauthEnabled,
  oauthOpenAccess,
  authProtected,
  theme,
  onChangeTheme,
  mcpUrl,
  spend,
  checks,
  systemInfo,
  recentErrors,
  shims,
  shimPermissions,
  clients,
  oauthPrincipals,
  oauthClients,
  oauthSettings,
  activeSection,
  onChangeSection,
  onSyncFirestore,
  onRestoreFirestore,
  onRequestSignIn,
}: {
  canEdit: boolean;
  canSignIn: boolean;
  runtimeMode: RuntimeMode;
  storageBackend: "firestore_aistudio" | "postgres";
  oauthEnabled: boolean;
  oauthOpenAccess: boolean;
  authProtected: boolean;
  theme: "light" | "dark";
  onChangeTheme: (next: "light" | "dark") => void;
  mcpUrl: string | null;
  spend?: SpendSummary;
  checks: HealthCheckItem[];
  systemInfo?: RuntimeSystemInfo | null;
  recentErrors: SystemErrorEntry[];
  shims: InstalledShim[];
  shimPermissions: ShimPermissionRule[];
  clients: ClientSummary[];
  oauthPrincipals: OAuthPrincipalRule[];
  oauthClients: OAuthClientRule[];
  oauthSettings: OAuthSettingsRule | null;
  activeSection: SettingsSectionId;
  onChangeSection: (next: SettingsSectionId) => void;
  onSyncFirestore: () => Promise<void>;
  onRestoreFirestore: () => Promise<void>;
  onRequestSignIn?: () => void;
}) {
  const router = useRouter();
  const firebase = useFirebaseWorkspace();
  const [banner, setBanner] = useState<ActionResult | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [confirmDeletePrincipalId, setConfirmDeletePrincipalId] = useState<string | null>(null);
  const [confirmDeleteClientId, setConfirmDeleteClientId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const [originsText, setOriginsText] = useState(
    (oauthSettings?.allowed_redirect_origins ?? []).join("\n"),
  );
  const [scopesText, setScopesText] = useState(
    (oauthSettings?.scopes_supported ?? ["mcp:tools"]).join(", "),
  );
  const [defaultClientId, setDefaultClientId] = useState(
    oauthSettings?.default_client_id ?? "mcp",
  );
  const [accessTtlSec, setAccessTtlSec] = useState(
    String(oauthSettings?.access_token_ttl_sec ?? 86_400),
  );

  const [newMatchType, setNewMatchType] = useState<OAuthPrincipalMatchType>("email");
  const [newMatchValue, setNewMatchValue] = useState("");
  const [newRole, setNewRole] = useState<McpRole>("free");
  const [newCanUpload, setNewCanUpload] = useState(false);
  const [newCanDelegate, setNewCanDelegate] = useState(false);

  const runAction = (fn: () => Promise<ActionResult>) => {
    setBanner(null);
    startTransition(async () => {
      const res = await fn();
      setBanner(res);
      notifyStudioRefresh();
      router.refresh();
    });
  };

  const handleCopyMcp = async () => {
    if (!mcpUrl) return;
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      setBanner({ ok: false, message: "Clipboard isn't available in this browser context." });
    }
  };

  const dailyPct = spend && spend.daily_cap_usd > 0
    ? Math.min(100, Math.round((spend.daily_usd / spend.daily_cap_usd) * 100))
    : 0;
  const monthlyPct = spend && spend.monthly_cap_usd > 0
    ? Math.min(100, Math.round((spend.monthly_usd / spend.monthly_cap_usd) * 100))
    : 0;

  return (
    <div className="cs-stack-lg cs-fade-in">
      <div className="cs-section-head">
        <div>
          <h1 className="cs-display">Settings</h1>
          <p className="cs-meta">
            {shims.length} shim{shims.length === 1 ? "" : "s"} installed · {shimPermissions.length} access rule
            {shimPermissions.length === 1 ? "" : "s"} ·{" "}
            {runtimeMode === "aistudio" ? "AI Studio mode" : "AWS Amplify Gen 3"}
          </p>
        </div>
        {!canEdit && canSignIn && onRequestSignIn && (
          <button type="button" className="cs-btn cs-btn-primary" onClick={onRequestSignIn}>
            Sign in to edit
          </button>
        )}
      </div>

      <div className="cs-filters" role="tablist" aria-label="Settings sections">
        {SECTION_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeSection === item.id}
            className="cs-filter-btn"
            onClick={() => onChangeSection(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {banner && (
        <div
          role="status"
          aria-live="polite"
          className={`cs-feedback ${banner.ok ? "cs-feedback-ok" : "cs-feedback-err"}`}
        >
          {banner.message}
        </div>
      )}

      {activeSection === "general" && (
        <section className="cs-composer cs-stack-md">
          <div className="cs-settings-row">
            <div>
              <div className="cs-settings-title">Appearance</div>
              <div className="cs-meta">Choose light or dark workspace theme.</div>
            </div>
            <div className="cs-segmented" role="group" aria-label="Theme">
              <button
                type="button"
                aria-pressed={theme === "light"}
                onClick={() => onChangeTheme("light")}
              >
                Light
              </button>
              <button
                type="button"
                aria-pressed={theme === "dark"}
                onClick={() => onChangeTheme("dark")}
              >
                Dark
              </button>
            </div>
          </div>

          <div className="cs-settings-row">
            <div>
              <div className="cs-settings-title">Runtime &amp; storage</div>
              <div className="cs-meta">
                Mode: <code>{runtimeMode}</code> · Backend:{" "}
                <code>{storageBackend === "firestore_aistudio" ? "AI Studio + Firestore" : "Managed Postgres"}</code>
              </div>
            </div>
            <span className="cs-pill cs-pill-soft">
              {authProtected ? "Auth required" : oauthEnabled ? "Open OAuth" : "Direct"}
            </span>
          </div>

          {systemInfo && (
            <div className="cs-settings-row" aria-label="System information">
              <div>
                <div className="cs-settings-title">System</div>
                <div className="cs-meta">
                  OS: <strong>{systemInfo.osLabel}</strong> ({systemInfo.arch}) · Processor:{" "}
                  <strong>
                    {systemInfo.cpuCores} {systemInfo.cpuCores === 1 ? "core" : "cores"}
                  </strong>
                  {systemInfo.cpuModel ? ` (${systemInfo.cpuModel})` : ""} · Memory:{" "}
                  <strong>{formatMemoryBytes(systemInfo.memoryAvailableBytes)} free</strong> of{" "}
                  {formatMemoryBytes(systemInfo.memoryTotalBytes)} (app{" "}
                  {formatMemoryBytes(systemInfo.processRssBytes)}) · Runtime:{" "}
                  <code>Node {systemInfo.nodeVersion}</code> · Uptime{" "}
                  {formatUptime(systemInfo.uptimeSec)}
                </div>
              </div>
            </div>
          )}

          {runtimeMode === "aistudio" && firebase.configured && (
            <div className="cs-settings-row">
              <div>
                <div className="cs-settings-title">Cloud sync</div>
                <div className="cs-meta">
                  {firebase.user
                    ? `Signed in as ${firebase.user.email ?? "Google user"}.`
                    : "Sign in with Google to save and restore workspace snapshots."}
                </div>
              </div>
              <div className="cs-inline-actions">
                {firebase.user ? (
                  <>
                    <button
                      type="button"
                      className="cs-btn"
                      disabled={isPending}
                      onClick={() => void onSyncFirestore()}
                    >
                      Save snapshot
                    </button>
                    <button
                      type="button"
                      className="cs-btn"
                      disabled={isPending}
                      onClick={() => void onRestoreFirestore()}
                    >
                      Restore snapshot
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="cs-btn cs-btn-primary"
                    onClick={() => void firebase.signInWithGoogle()}
                  >
                    Sync with Google
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {activeSection === "connections" && (
        <div className="cs-stack-lg">
          <section className="cs-composer cs-stack-sm">
            <div className="cs-settings-title">Connector URL</div>
            <div className="cs-meta">Paste this URL into your chat client to link ShimShimma tools.</div>
            {mcpUrl ? (
              <div className="cs-mcp-copy-bar">
                <span className="cs-mcp-copy-url">{mcpUrl}</span>
                <button type="button" className="cs-btn cs-btn-primary" onClick={() => void handleCopyMcp()}>
                  {copiedUrl ? "Copied" : "Copy"}
                </button>
              </div>
            ) : (
              <div className="cs-meta">Sign in to view the connector URL.</div>
            )}
          </section>

          <section className="cs-composer cs-stack-sm">
            <div className="cs-settings-title">Connected assistants ({clients.length})</div>
            {clients.length === 0 ? (
              <p className="cs-meta">No assistants have connected yet.</p>
            ) : (
              <div className="cs-stack-sm">
                {clients.map((c) => (
                  <div key={c.client_id} className="cs-settings-row">
                    <div>
                      <div className="cs-settings-title">{friendlyClientName(c.display_name || c.client_id)}</div>
                      <div className="cs-meta">
                        ID: <code>{c.client_id}</code> · Last seen {formatFriendlyTime(c.last_seen_at)}
                      </div>
                    </div>
                    {canEdit && (
                      <div className="cs-inline-actions">
                        <select
                          aria-label={`Role for ${c.client_id}`}
                          className="cs-select"
                          disabled={isPending}
                          value={c.role}
                          onChange={(e) =>
                            runAction(() =>
                              updateClientRoleAction({
                                clientId: c.client_id,
                                role: e.target.value as ClientRole,
                              }),
                            )
                          }
                        >
                          <option value="both">Both</option>
                          <option value="requester">Requester</option>
                          <option value="worker">Worker</option>
                          <option value="disabled">Disabled</option>
                        </select>
                        <select
                          aria-label={`Tier for ${c.client_id}`}
                          className="cs-select"
                          disabled={isPending}
                          value={c.tier}
                          onChange={(e) =>
                            runAction(() =>
                              updateClientTierAction({
                                clientId: c.client_id,
                                tier: e.target.value as ClientTier,
                              }),
                            )
                          }
                        >
                          <option value="free">Free</option>
                          <option value="paid">Paid</option>
                        </select>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {activeSection === "access" && (
        <div className="cs-stack-lg">
          {!canEdit ? (
            <div className="cs-card-soft">
              <p className="cs-meta">Sign in as an operator to manage OAuth clients and principal rules.</p>
            </div>
          ) : (
            <>
              <section className="cs-composer cs-stack-sm">
                <div className="cs-settings-title">OAuth defaults</div>
                <div className="cs-meta">
                  OAuth: <strong>{oauthEnabled ? "Enabled" : "Disabled"}</strong> · Open access:{" "}
                  <strong>{oauthOpenAccess ? "On" : "Off"}</strong>
                </div>
                <label className="cs-field-block">
                  <span className="cs-label">Allowed redirect origins (one per line)</span>
                  <textarea
                    className="cs-textarea cs-textarea-mono"
                    rows={3}
                    value={originsText}
                    onChange={(e) => setOriginsText(e.target.value)}
                  />
                </label>
                <div className="cs-inline-actions">
                  <label className="cs-field-block">
                    <span className="cs-label">Scopes</span>
                    <input
                      className="cs-input"
                      value={scopesText}
                      onChange={(e) => setScopesText(e.target.value)}
                    />
                  </label>
                  <label className="cs-field-block">
                    <span className="cs-label">Default client ID</span>
                    <input
                      className="cs-input"
                      value={defaultClientId}
                      onChange={(e) => setDefaultClientId(e.target.value)}
                    />
                  </label>
                  <label className="cs-field-block">
                    <span className="cs-label">Access TTL (sec)</span>
                    <input
                      className="cs-input"
                      type="number"
                      value={accessTtlSec}
                      onChange={(e) => setAccessTtlSec(e.target.value)}
                    />
                  </label>
                </div>
                <div>
                  <button
                    type="button"
                    className="cs-btn cs-btn-primary"
                    disabled={isPending}
                    onClick={() =>
                      runAction(() =>
                        updateOAuthSettingsAction({
                          allowedRedirectOrigins: originsText,
                          scopesSupported: scopesText,
                          defaultClientId,
                          accessTokenTtlSec: Number(accessTtlSec) || 86_400,
                        }),
                      )
                    }
                  >
                    Save OAuth defaults
                  </button>
                </div>
              </section>

              <section className="cs-composer cs-stack-sm">
                <div className="cs-settings-title">Principal rules ({oauthPrincipals.length})</div>
                <div className="cs-stack-xs">
                  {oauthPrincipals.map((p) => (
                    <div key={p.principal_id} className="cs-settings-row">
                      <div className="cs-meta">
                        <strong>{p.match_type}</strong>: <code>{p.match_value}</code> →{" "}
                        <strong>{p.role}</strong>
                        {p.can_upload ? " · upload" : ""}
                        {p.can_delegate ? " · delegate" : ""}
                      </div>
                      {confirmDeletePrincipalId === p.principal_id ? (
                        <div className="cs-inline-actions">
                          <button
                            type="button"
                            className="cs-btn cs-btn-danger"
                            disabled={isPending}
                            onClick={() => {
                              setConfirmDeletePrincipalId(null);
                              runAction(() => deleteOAuthPrincipalAction({ principalId: p.principal_id }));
                            }}
                          >
                            Confirm remove
                          </button>
                          <button
                            type="button"
                            className="cs-btn cs-btn-quiet"
                            onClick={() => setConfirmDeletePrincipalId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="cs-btn cs-btn-danger"
                          disabled={isPending}
                          onClick={() => setConfirmDeletePrincipalId(p.principal_id)}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                <div className="cs-disclosure">
                  <div className="cs-label">Add rule</div>
                  <div className="cs-inline-actions">
                    <select
                      className="cs-select"
                      value={newMatchType}
                      onChange={(e) => setNewMatchType(e.target.value as OAuthPrincipalMatchType)}
                    >
                      <option value="email">email</option>
                      <option value="group">group</option>
                      <option value="sub">sub</option>
                    </select>
                    <input
                      className="cs-input"
                      placeholder="Value"
                      value={newMatchValue}
                      onChange={(e) => setNewMatchValue(e.target.value)}
                    />
                    <select
                      className="cs-select"
                      value={newRole}
                      onChange={(e) => setNewRole(e.target.value as McpRole)}
                    >
                      {MCP_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    <label className="cs-check-field">
                      <input
                        type="checkbox"
                        checked={newCanUpload}
                        onChange={(e) => setNewCanUpload(e.target.checked)}
                      />
                      <span>Upload</span>
                    </label>
                    <label className="cs-check-field">
                      <input
                        type="checkbox"
                        checked={newCanDelegate}
                        onChange={(e) => setNewCanDelegate(e.target.checked)}
                      />
                      <span>Delegate</span>
                    </label>
                    <button
                      type="button"
                      className="cs-btn cs-btn-primary"
                      disabled={isPending || !newMatchValue.trim()}
                      onClick={() => {
                        const val = newMatchValue.trim();
                        setNewMatchValue("");
                        runAction(() =>
                          upsertOAuthPrincipalAction({
                            matchType: newMatchType,
                            matchValue: val,
                            role: newRole,
                            canUpload: newCanUpload,
                            canDelegate: newCanDelegate,
                          }),
                        );
                      }}
                    >
                      Add
                    </button>
                  </div>
                </div>
              </section>

              <section className="cs-composer cs-stack-sm">
                <div className="cs-settings-title">Registered OAuth clients ({oauthClients.length})</div>
                {oauthClients.length === 0 ? (
                  <p className="cs-meta">No dynamically registered clients.</p>
                ) : (
                  <div className="cs-stack-xs">
                    {oauthClients.map((c) => (
                      <div key={c.client_id} className="cs-settings-row">
                        <div className="cs-meta">
                          <strong>{c.client_name}</strong> (<code>{c.client_id}</code>) · max role {c.max_role}
                        </div>
                        <div className="cs-inline-actions">
                          <button
                            type="button"
                            className="cs-btn"
                            disabled={isPending}
                            onClick={() =>
                              runAction(() =>
                                updateOAuthClientAction({
                                  clientId: c.client_id,
                                  enabled: !c.enabled,
                                  maxRole: c.max_role,
                                  allowedScopes: c.allowed_scopes,
                                }),
                              )
                            }
                          >
                            {c.enabled ? "Disable" : "Enable"}
                          </button>
                          {confirmDeleteClientId === c.client_id ? (
                            <>
                              <button
                                type="button"
                                className="cs-btn cs-btn-danger"
                                disabled={isPending}
                                onClick={() => {
                                  setConfirmDeleteClientId(null);
                                  runAction(() => deleteOAuthClientAction({ clientId: c.client_id }));
                                }}
                              >
                                Confirm remove
                              </button>
                              <button
                                type="button"
                                className="cs-btn cs-btn-quiet"
                                onClick={() => setConfirmDeleteClientId(null)}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="cs-btn cs-btn-danger"
                              disabled={isPending}
                              onClick={() => setConfirmDeleteClientId(c.client_id)}
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      )}

      {activeSection === "health" && (
        <div className="cs-stack-lg">
          {spend && (
            <section className="cs-composer cs-stack-sm">
              <div className="cs-settings-title">Spend guard</div>
              <div>
                <div className="cs-meter-head">
                  <span>Daily spend</span>
                  <span className="cs-tabular">
                    ${spend.daily_usd.toFixed(2)} / ${spend.daily_cap_usd.toFixed(2)}
                  </span>
                </div>
                <div
                  className="cs-meter-track"
                  role="progressbar"
                  aria-label="Daily spend"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={dailyPct}
                >
                  <div
                    className={`cs-meter-fill${dailyPct >= 95 ? " cs-meter-fill-err" : dailyPct >= 75 ? " cs-meter-fill-warn" : ""}`}
                    style={{ ["--pct" as string]: `${dailyPct}%` }}
                  />
                </div>
              </div>
              <div>
                <div className="cs-meter-head">
                  <span>Monthly spend</span>
                  <span className="cs-tabular">
                    ${spend.monthly_usd.toFixed(2)} / ${spend.monthly_cap_usd.toFixed(2)}
                  </span>
                </div>
                <div
                  className="cs-meter-track"
                  role="progressbar"
                  aria-label="Monthly spend"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={monthlyPct}
                >
                  <div
                    className={`cs-meter-fill${monthlyPct >= 95 ? " cs-meter-fill-err" : monthlyPct >= 75 ? " cs-meter-fill-warn" : ""}`}
                    style={{ ["--pct" as string]: `${monthlyPct}%` }}
                  />
                </div>
              </div>
            </section>
          )}

          <section className="cs-composer cs-stack-sm">
            <div className="cs-settings-title">Checks ({checks.length})</div>
            <div className="cs-stack-xs">
              {checks.map((ch) => (
                <div key={ch.label} className="cs-settings-row">
                  <div className="cs-inline-actions">
                    <span className={`cs-dot ${ch.ok ? "cs-dot-ok" : ch.optional ? "cs-dot-warn" : "cs-dot-err"}`} />
                    <div>
                      <div className="cs-settings-title">{ch.label}</div>
                      <div className="cs-meta">{ch.detail}</div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {canEdit && recentErrors.length > 0 && (
            <section className="cs-composer cs-stack-sm">
              <div className="cs-settings-title">Recent errors ({recentErrors.length})</div>
              <div className="cs-stack-xs">
                {recentErrors.map((err, i) => (
                  <div key={`${err.ts}-${i}`} className="cs-feedback cs-feedback-err">
                    <div className="cs-meta">
                      {formatFriendlyTime(err.ts)} · {err.category} · {err.code}
                    </div>
                    <div>{err.message}</div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
