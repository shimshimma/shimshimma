"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  deleteOAuthClientAction,
  deleteOAuthPrincipalAction,
  updateClientRoleAction,
  updateOAuthClientAction,
  deleteAppSecretAction,
  listAppSecretsAction,
  setAppSecretAction,
  updateOAuthSettingsAction,
  upsertOAuthPrincipalAction,
  type ActionResult,
} from "@/app/actions";
import type { RuntimeMode } from "@/core/app-config";
import { formatClientAlias } from "@/core/client-alias";
import type { ClientRole } from "@/core/client-roles";
import type { SystemErrorEntry } from "@/core/error-log";
import type { LogEventEntry, LogLevel } from "@/core/logger";
import {
  MCP_ROLES,
  parseOAuthRedirectOriginsText,
  type McpRole,
  type OAuthClientRule,
  type OAuthPrincipalMatchType,
  type OAuthPrincipalRule,
  type OAuthSettingsRule,
  type ShimPermissionRule,
} from "@/mcp/policy";
import type { ClientSummary } from "@/core/runs-summary";
import type { InstalledShim } from "@/runtime/store";
import { MANAGED_SECRET_DEFINITIONS, type AppSecretStatus } from "@/core/secrets-catalog";
import {
  INITIAL_CONNECTION_ORIGINS,
  formatFriendlyTime,
  formatMemoryBytes,
  formatUptime,
  friendlyClientName,
} from "@/core/ui-labels";
import type {
  AdminCloudConsoleData,
  HealthCheckItem,
  RuntimeSystemInfo,
} from "@/core/workspace-status";
import type { SettingsSectionId } from "./StudioShell";
import { notifyStudioRefresh } from "./useStudioSync";

function urlHostLabel(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

function displayOAuthClientName(client: OAuthClientRule): string {
  const low = client.client_name.trim().toLowerCase();
  if (
    low === "google" ||
    client.redirect_uris.some((u) => /\.googleusercontent\.com\b|\.google\.com\b/i.test(u))
  ) {
    return "Gemini";
  }
  return friendlyClientName(client.client_name);
}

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
  checks,
  systemInfo,
  adminCloudConsole,
  recentLogs = [],
  recentErrors,
  clients,
  oauthPrincipals,
  oauthClients,
  oauthSettings,
  activeSection,
  onChangeSection,
  onRequestSignIn,
}: {
  canEdit: boolean;
  canSignIn: boolean;
  runtimeMode: RuntimeMode;
  storageBackend: "memory" | "postgres";
  oauthEnabled: boolean;
  oauthOpenAccess: boolean;
  authProtected: boolean;
  theme: "light" | "dark";
  onChangeTheme: (next: "light" | "dark") => void;
  mcpUrl: string | null;
  checks: HealthCheckItem[];
  systemInfo?: RuntimeSystemInfo | null;
  adminCloudConsole?: AdminCloudConsoleData | null;
  recentLogs?: LogEventEntry[];
  recentErrors: SystemErrorEntry[];
  shims: InstalledShim[];
  shimPermissions: ShimPermissionRule[];
  clients: ClientSummary[];
  oauthPrincipals: OAuthPrincipalRule[];
  oauthClients: OAuthClientRule[];
  oauthSettings: OAuthSettingsRule | null;
  activeSection: SettingsSectionId;
  onChangeSection: (next: SettingsSectionId) => void;
  onRequestSignIn?: () => void;
}) {
  const router = useRouter();
  const [banner, setBanner] = useState<ActionResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [logLevelFilter, setLogLevelFilter] = useState<"all" | LogLevel>("all");
  const [confirmDeletePrincipalId, setConfirmDeletePrincipalId] = useState<string | null>(null);
  const [confirmDeleteClientId, setConfirmDeleteClientId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const [redirectOrigins, setRedirectOrigins] = useState<string[]>(
    oauthSettings?.allowed_redirect_origins ?? [],
  );
  const [newOriginInput, setNewOriginInput] = useState("");
  const [scopesText, setScopesText] = useState(
    (oauthSettings?.scopes_supported ?? ["mcp:tools"]).join(", "),
  );
  const [accessTtlSec, setAccessTtlSec] = useState(
    String(oauthSettings?.access_token_ttl_sec ?? 86_400),
  );

  const [newMatchType, setNewMatchType] = useState<OAuthPrincipalMatchType>("email");
  const [newMatchValue, setNewMatchValue] = useState("");
  const [newRole, setNewRole] = useState<McpRole>("member");
  const [newCanUpload, setNewCanUpload] = useState(false);
  const [newCanDelegate, setNewCanDelegate] = useState(false);

  const sections = useMemo(() => {
    const items: Array<{ id: SettingsSectionId; label: string }> = [];
    if (canEdit && adminCloudConsole) {
      items.push({ id: "amplify", label: "Amplify" });
    }
    items.push({ id: "connections", label: "Connections" });
    if (canEdit) {
      items.push({ id: "oauth", label: "OAuth" });
      items.push({ id: "access", label: "Access" });
      items.push({ id: "keys", label: "Keys" });
    }
    items.push({ id: "health", label: "Health" });
    items.push({ id: "general", label: "General" });
    return items;
  }, [adminCloudConsole, canEdit]);

  const effectiveSection: SettingsSectionId = sections.some((s) => s.id === activeSection)
    ? activeSection
    : (sections[0]?.id ?? "connections");

  const [secretStatuses, setSecretStatuses] = useState<AppSecretStatus[]>([]);
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [customSecretName, setCustomSecretName] = useState("");
  const [customSecretValue, setCustomSecretValue] = useState("");

  useEffect(() => {
    if (!canEdit || effectiveSection !== "keys") return;
    let cancelled = false;
    void listAppSecretsAction().then((res) => {
      if (!cancelled && res.ok && res.statuses) {
        setSecretStatuses(res.statuses);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canEdit, effectiveSection]);


  const runAction = (fn: () => Promise<ActionResult>) => {
    setBanner(null);
    startTransition(async () => {
      try {
        const res = await fn();
        setBanner(res);
        notifyStudioRefresh();
        router.refresh();
      } catch (err) {
        setBanner({
          ok: false,
          message:
            err instanceof Error && err.message
              ? err.message
              : "Request failed. Refresh and try again.",
        });
      }
    });
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1600);
    } catch {
      setBanner({ ok: false, message: "Clipboard unavailable." });
    }
  };

  const missingCanonicalOrigins = useMemo(() => {
    const present = new Set(redirectOrigins.map((u) => u.trim().toLowerCase().replace(/\/+$/, "")));
    return INITIAL_CONNECTION_ORIGINS.filter(
      (origin) => !present.has(origin.trim().toLowerCase().replace(/\/+$/, "")),
    );
  }, [redirectOrigins]);

  const handleAddOrigin = (raw?: string) => {
    const candidate = (raw ?? newOriginInput).trim();
    if (!candidate) return;
    const parsed = parseOAuthRedirectOriginsText(candidate);
    if (!parsed.ok || parsed.entries.length === 0) {
      setBanner({
        ok: false,
        message: `Invalid URL "${candidate}". Use a full http:// or https:// URL.`,
      });
      return;
    }
    const entry = parsed.entries[0];
    if (!entry) return;
    const normalized = `${entry.scheme}://${entry.host}`;
    if (!redirectOrigins.includes(normalized)) {
      setRedirectOrigins((prev) => [...prev, normalized]);
    }
    if (!raw) setNewOriginInput("");
    setBanner(null);
  };

  const handleSaveOAuthSettings = () => {
    const parsed = parseOAuthRedirectOriginsText(redirectOrigins.join("\n"));
    if (!parsed.ok) {
      setBanner({
        ok: false,
        message: `Invalid URL "${parsed.invalid}".`,
      });
      return;
    }
    runAction(() =>
      updateOAuthSettingsAction({
        allowedRedirectOriginEntries: parsed.entries,
        scopesSupported: scopesText,
        accessTokenTtlSec: Number(accessTtlSec) || 86_400,
      }),
    );
  };

  const filteredLogs =
    logLevelFilter === "all"
      ? recentLogs
      : recentLogs.filter((entry) => entry.level === logLevelFilter);

  const cloudCategories: Array<{ key: "amplify" | "logs" | "monitoring" | "aws"; title: string }> = [
    { key: "amplify", title: "Amplify & Database" },
    { key: "logs", title: "CloudWatch Logs" },
    { key: "monitoring", title: "CloudWatch Monitoring" },
    { key: "aws", title: "AWS Services" },
  ];

  return (
    <div className="cs-stack-lg cs-fade-in">
      <div className="cs-section-head">
        <h1 className="cs-display">Settings</h1>
        {!canEdit && canSignIn && onRequestSignIn && (
          <button type="button" className="cs-btn cs-btn-primary" onClick={onRequestSignIn}>
            Sign in
          </button>
        )}
      </div>

      <div className="cs-filters" role="tablist" aria-label="Settings sections">
        {sections.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={effectiveSection === item.id}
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

      
      {effectiveSection === "keys" && canEdit && (
        <section className="cs-composer cs-stack-md" aria-label="Write-only encrypted API keys">
          <div className="cs-settings-row">
            <div>
              <h2 className="cs-heading">Secure Keys (Write-Only)</h2>
              <p className="cs-meta">
                Admin-only encrypted database storage (AES-256-GCM). Saved values can be replaced or cleared, never viewed.
              </p>
            </div>
          </div>

          <div className="cs-stack-sm">
            {MANAGED_SECRET_DEFINITIONS.map((def) => {
              const st = secretStatuses.find((s) => s.name === def.name);
              const draft = secretDrafts[def.name] ?? "";
              return (
                <div key={def.name} className="cs-settings-row">
                  <div className="cs-stack-xs" style={{ flex: 1 }}>
                    <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                      <strong>{def.label}</strong>
                      <code>{def.name}</code>
                      <span className="cs-badge">
                        {st?.source === "database"
                          ? "Saved in DB (write-only)"
                          : st?.source === "env"
                            ? "Set in Env"
                            : "Not set"}
                      </span>
                    </div>
                    <span className="cs-meta">{def.description}</span>
                    <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                      <input
                        type="password"
                        autoComplete="new-password"
                        className="cs-input"
                        placeholder={st?.configured ? "Enter new value to rotate..." : "Paste secret value..."}
                        value={draft}
                        onChange={(e) =>
                          setSecretDrafts((prev) => ({ ...prev, [def.name]: e.target.value }))
                        }
                      />
                      <button
                        type="button"
                        className="cs-btn cs-btn-primary"
                        disabled={isPending || !draft.trim()}
                        onClick={() =>
                          runAction(async () => {
                            const res = await setAppSecretAction({ name: def.name, value: draft });
                            if (res.ok) {
                              if (res.statuses) setSecretStatuses(res.statuses);
                              setSecretDrafts((prev) => ({ ...prev, [def.name]: "" }));
                            }
                            return res;
                          })
                        }
                      >
                        {st?.source === "database" ? "Replace" : "Save"}
                      </button>
                      {st?.source === "database" && (
                        <button
                          type="button"
                          className="cs-btn"
                          disabled={isPending}
                          onClick={() =>
                            runAction(async () => {
                              const res = await deleteAppSecretAction({ name: def.name });
                              if (res.ok && res.statuses) setSecretStatuses(res.statuses);
                              return res;
                            })
                          }
                        >
                          Clear DB Key
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {secretStatuses.filter(
            (st) => !MANAGED_SECRET_DEFINITIONS.some((def) => def.name === st.name),
          ).length > 0 && (
            <div className="cs-stack-sm">
              <strong>Custom Saved Keys</strong>
              {secretStatuses
                .filter((st) => !MANAGED_SECRET_DEFINITIONS.some((def) => def.name === st.name))
                .map((st) => {
                  const draft = secretDrafts[st.name] ?? "";
                  return (
                    <div key={st.name} className="cs-settings-row">
                      <div className="cs-stack-xs" style={{ flex: 1 }}>
                        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                          <code>{st.name}</code>
                          <span className="cs-badge">
                            {st.source === "database"
                              ? "Saved in DB (write-only)"
                              : st.source === "env"
                                ? "Set in Env"
                                : "Not set"}
                          </span>
                          {st.updated_at && (
                            <span className="cs-meta">Updated {formatFriendlyTime(st.updated_at)}</span>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                          <input
                            type="password"
                            autoComplete="new-password"
                            className="cs-input"
                            placeholder="Enter new value to rotate..."
                            value={draft}
                            onChange={(e) =>
                              setSecretDrafts((prev) => ({ ...prev, [st.name]: e.target.value }))
                            }
                          />
                          <button
                            type="button"
                            className="cs-btn cs-btn-primary"
                            disabled={isPending || !draft.trim()}
                            onClick={() =>
                              runAction(async () => {
                                const res = await setAppSecretAction({ name: st.name, value: draft });
                                if (res.ok) {
                                  if (res.statuses) setSecretStatuses(res.statuses);
                                  setSecretDrafts((prev) => ({ ...prev, [st.name]: "" }));
                                }
                                return res;
                              })
                            }
                          >
                            Replace
                          </button>
                          {st.source === "database" && (
                            <button
                              type="button"
                              className="cs-btn"
                              disabled={isPending}
                              onClick={() =>
                                runAction(async () => {
                                  const res = await deleteAppSecretAction({ name: st.name });
                                  if (res.ok && res.statuses) setSecretStatuses(res.statuses);
                                  return res;
                                })
                              }
                            >
                              Clear DB Key
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
            </div>
          )}

          <div className="cs-settings-row">
            <div className="cs-stack-xs" style={{ flex: 1 }}>
              <strong>Add Custom Shim Key</strong>
              <span className="cs-meta">
                Store any UPPER_SNAKE_CASE key declared in a custom JS or Python shim manifest.
              </span>
              <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                <input
                  type="text"
                  className="cs-input"
                  placeholder="MY_CUSTOM_API_KEY"
                  value={customSecretName}
                  onChange={(e) => setCustomSecretName(e.target.value.toUpperCase())}
                />
                <input
                  type="password"
                  autoComplete="new-password"
                  className="cs-input"
                  placeholder="Secret value (write-only)"
                  value={customSecretValue}
                  onChange={(e) => setCustomSecretValue(e.target.value)}
                />
                <button
                  type="button"
                  className="cs-btn cs-btn-primary"
                  disabled={isPending || !customSecretName.trim() || !customSecretValue.trim()}
                  onClick={() =>
                    runAction(async () => {
                      const res = await setAppSecretAction({
                        name: customSecretName,
                        value: customSecretValue,
                      });
                      if (res.ok) {
                        if (res.statuses) setSecretStatuses(res.statuses);
                        setCustomSecretName("");
                        setCustomSecretValue("");
                      }
                      return res;
                    })
                  }
                >
                  Save Key
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {effectiveSection === "amplify" && canEdit && adminCloudConsole && (
        <section className="cs-composer cs-stack-md" aria-label="AWS Console and Quick Links">
          <div className="cs-settings-row">
            <div className="cs-settings-title">AWS Console &amp; Quick Links</div>
            <div className="cs-inline-actions">
              <span className="cs-pill cs-pill-soft">{adminCloudConsole.appName}</span>
              <span className="cs-pill cs-pill-soft">{adminCloudConsole.environment}</span>
              <span className="cs-pill cs-pill-soft">{adminCloudConsole.region}</span>
            </div>
          </div>

          {cloudCategories.map((cat) => {
            const items = adminCloudConsole.links.filter((link) => link.category === cat.key);
            if (items.length === 0) return null;
            return (
              <div key={cat.key} className="cs-stack-xs">
                <div className="cs-label">{cat.title}</div>
                <div className="cs-cloud-grid">
                  {items.map((item) => (
                    <a
                      key={item.id}
                      href={item.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="cs-cloud-link"
                    >
                      <div className="cs-cloud-link-head">
                        <span className="cs-settings-title">{item.label}</span>
                        {item.badge && <span className="cs-pill cs-pill-soft">{item.badge}</span>}
                      </div>
                      <div className="cs-meta">{item.description}</div>
                    </a>
                  ))}
                </div>
              </div>
            );
          })}

          <div className="cs-stack-xs">
            <div className="cs-label">CLI commands</div>
            <div className="cs-stack-xs">
              {adminCloudConsole.cliShortcuts.map((shortcut, idx) => (
                <div key={shortcut.label} className="cs-cli-row">
                  <div className="cs-cli-body">
                    <div className="cs-meta">{shortcut.label}</div>
                    <code className="cs-cli-cmd">{shortcut.command}</code>
                  </div>
                  <button
                    type="button"
                    className="cs-btn cs-btn-compact"
                    onClick={() => void handleCopy(`cli-${idx}`, shortcut.command)}
                  >
                    {copiedKey === `cli-${idx}` ? "Copied" : "Copy"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {effectiveSection === "connections" && (
        <div className="cs-stack-lg">
          <section className="cs-composer cs-stack-sm">
            <div className="cs-settings-title">Connector URL</div>
            {mcpUrl ? (
              <div className="cs-mcp-copy-bar">
                <span className="cs-mcp-copy-url">{mcpUrl}</span>
                <button
                  type="button"
                  className="cs-btn cs-btn-primary"
                  onClick={() => void handleCopy("mcp-url", mcpUrl)}
                >
                  {copiedKey === "mcp-url" ? "Copied" : "Copy"}
                </button>
              </div>
            ) : (
              <div className="cs-meta">Sign in to view.</div>
            )}
          </section>

          <section className="cs-composer cs-stack-sm">
            <div className="cs-settings-title">Assistants ({clients.length})</div>
            {clients.length === 0 ? (
              <p className="cs-meta">None connected yet.</p>
            ) : (
              <div className="cs-stack-sm">
                {clients.map((c) => (
                  <div key={c.client_id} className="cs-settings-row">
                    <div>
                      <div className="cs-inline-actions">
                        <div className="cs-settings-title">
                          {friendlyClientName(c.display_name || c.client_id)}
                        </div>
                        {c.alias && (
                          <span className="cs-client-chip cs-tone-sage">
                            {formatClientAlias(c.alias)}
                          </span>
                        )}
                      </div>
                      <div className="cs-meta">
                        <code>{c.client_id}</code> · {formatFriendlyTime(c.last_seen_at)}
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
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {effectiveSection === "oauth" && canEdit && (
        <div className="cs-stack-lg">
          <section className="cs-composer cs-stack-md">
            <div className="cs-settings-row">
              <div className="cs-settings-title">Redirect URLs ({redirectOrigins.length})</div>
              <div className="cs-inline-actions">
                <span className="cs-pill cs-pill-soft">
                  OAuth: {oauthEnabled ? "On" : "Off"}
                </span>
                <span className="cs-pill cs-pill-soft">
                  Open: {oauthOpenAccess ? "On" : "Off"}
                </span>
              </div>
            </div>

            {redirectOrigins.length === 0 ? (
              <div className="cs-meta">No redirect URLs configured.</div>
            ) : (
              <div className="cs-url-list">
                {redirectOrigins.map((origin, idx) => (
                  <div key={`${origin}-${idx}`} className="cs-url-row">
                    <div className="cs-url-main">
                      <span className="cs-client-chip cs-tone-cobalt">
                        {urlHostLabel(origin)}
                      </span>
                      <code className="cs-url-text" title={origin}>
                        {origin}
                      </code>
                    </div>
                    <div className="cs-inline-actions">
                      <button
                        type="button"
                        className="cs-btn cs-btn-compact"
                        onClick={() => void handleCopy(`origin-${idx}`, origin)}
                      >
                        {copiedKey === `origin-${idx}` ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        className="cs-btn cs-btn-compact cs-btn-danger"
                        onClick={() =>
                          setRedirectOrigins((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="cs-url-add-row">
              <input
                type="url"
                className="cs-input"
                aria-label="New redirect URL"
                placeholder="https://example.com/oauth/callback"
                value={newOriginInput}
                onChange={(e) => setNewOriginInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddOrigin();
                  }
                }}
              />
              <button
                type="button"
                className="cs-btn"
                disabled={!newOriginInput.trim()}
                onClick={() => handleAddOrigin()}
              >
                Add URL
              </button>
            </div>

            {missingCanonicalOrigins.length > 0 && (
              <div className="cs-chip-row">
                <span className="cs-meta">Presets:</span>
                {missingCanonicalOrigins.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="cs-companion-chip"
                    onClick={() => handleAddOrigin(preset)}
                  >
                    + {urlHostLabel(preset)}
                  </button>
                ))}
              </div>
            )}

            <div className="cs-form-grid">
              <label className="cs-field-block">
                <span className="cs-label">Scopes</span>
                <input
                  className="cs-input"
                  value={scopesText}
                  onChange={(e) => setScopesText(e.target.value)}
                />
              </label>
              <label className="cs-field-block">
                <span className="cs-label">Token lifetime (sec)</span>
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
                onClick={handleSaveOAuthSettings}
              >
                Save OAuth settings
              </button>
            </div>
          </section>

          <section className="cs-composer cs-stack-sm">
            <div className="cs-settings-title">Registered clients ({oauthClients.length})</div>
            {oauthClients.length === 0 ? (
              <p className="cs-meta">None registered yet.</p>
            ) : (
              <div className="cs-stack-sm">
                {oauthClients.map((c) => (
                  <div key={c.client_id} className="cs-result-card">
                    <div className="cs-settings-row">
                      <div className="cs-inline-actions">
                        <span className="cs-settings-title">{displayOAuthClientName(c)}</span>
                        {c.alias && (
                          <span className="cs-client-chip cs-tone-sage">
                            {formatClientAlias(c.alias)}
                          </span>
                        )}
                        <span className="cs-pill cs-pill-soft">{c.max_role}</span>
                        <span
                          className={`cs-status-pill ${c.enabled ? "cs-status-pill-ok" : "cs-status-pill-neutral"}`}
                        >
                          {c.enabled ? "Enabled" : "Disabled"}
                        </span>
                      </div>
                      <div className="cs-inline-actions">
                        <button
                          type="button"
                          className="cs-btn cs-btn-compact"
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
                              className="cs-btn cs-btn-compact cs-btn-danger"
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
                              className="cs-btn cs-btn-compact cs-btn-quiet"
                              onClick={() => setConfirmDeleteClientId(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="cs-btn cs-btn-compact cs-btn-danger"
                            disabled={isPending}
                            onClick={() => setConfirmDeleteClientId(c.client_id)}
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="cs-url-chip-list">
                      {c.redirect_uris.map((uri) => (
                        <code key={uri} className="cs-url-text" title={uri}>
                          {uri}
                        </code>
                      ))}
                    </div>
                    <div className="cs-meta">
                      ID: <code>{c.client_id}</code>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {effectiveSection === "access" && canEdit && (
        <section className="cs-composer cs-stack-md">
          <div className="cs-settings-title">Access rules ({oauthPrincipals.length})</div>
          <div className="cs-url-list">
            {oauthPrincipals.map((p) => (
              <div key={p.principal_id} className="cs-url-row">
                <div className="cs-url-main">
                  <span className="cs-pill cs-pill-soft">{p.match_type}</span>
                  <code className="cs-url-text">{p.match_value}</code>
                  <span className="cs-client-chip cs-tone-plum">{p.role}</span>
                  {p.can_upload && <span className="cs-pill cs-pill-soft">upload</span>}
                  {p.can_delegate && <span className="cs-pill cs-pill-soft">delegate</span>}
                </div>
                {confirmDeletePrincipalId === p.principal_id ? (
                  <div className="cs-inline-actions">
                    <button
                      type="button"
                      className="cs-btn cs-btn-compact cs-btn-danger"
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
                      className="cs-btn cs-btn-compact cs-btn-quiet"
                      onClick={() => setConfirmDeletePrincipalId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="cs-btn cs-btn-compact cs-btn-danger"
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
                aria-label="Match type"
                value={newMatchType}
                onChange={(e) => setNewMatchType(e.target.value as OAuthPrincipalMatchType)}
              >
                <option value="email">email</option>
                <option value="group">group</option>
                <option value="sub">sub</option>
              </select>
              <input
                className="cs-input"
                aria-label="Match value"
                placeholder="Value"
                value={newMatchValue}
                onChange={(e) => setNewMatchValue(e.target.value)}
              />
              <select
                className="cs-select"
                aria-label="Role"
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
      )}

      {effectiveSection === "health" && (
        <div className="cs-stack-lg">
          <section className="cs-composer cs-stack-sm">
            <div className="cs-settings-title">Checks ({checks.length})</div>
            <div className="cs-stack-xs">
              {checks.map((ch) => (
                <div key={ch.label} className="cs-settings-row">
                  <div className="cs-inline-actions">
                    <span
                      className={`cs-dot ${ch.ok ? "cs-dot-ok" : ch.optional ? "cs-dot-warn" : "cs-dot-err"}`}
                    />
                    <div>
                      <div className="cs-settings-title">{ch.label}</div>
                      <div className="cs-meta">{ch.detail}</div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {canEdit && (
            <section className="cs-composer cs-stack-sm" aria-label="Recent runtime logs">
              <div className="cs-settings-row">
                <div className="cs-settings-title">Recent runtime logs ({filteredLogs.length})</div>
                <div className="cs-segmented" role="group" aria-label="Filter logs by level">
                  {(["all", "error", "warn", "info", "debug", "trace"] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      aria-pressed={logLevelFilter === lvl}
                      onClick={() => setLogLevelFilter(lvl)}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
              </div>
              {filteredLogs.length === 0 ? (
                <div className="cs-meta">No logs for this level yet.</div>
              ) : (
                <div className="cs-log-list">
                  {filteredLogs.map((entry, idx) => (
                    <div key={`${entry.ts}-${entry.event}-${idx}`} className="cs-log-row">
                      <div className="cs-log-meta">
                        <span className={`cs-log-badge cs-log-badge-${entry.level}`}>
                          {entry.level}
                        </span>
                        <span className="cs-meta cs-tabular">{formatFriendlyTime(entry.ts)}</span>
                        {entry.component && <code className="cs-log-comp">{entry.component}</code>}
                        <strong className="cs-log-event">{entry.event}</strong>
                        {entry.duration_ms !== undefined && (
                          <span className="cs-meta cs-tabular">{entry.duration_ms}ms</span>
                        )}
                      </div>
                      {entry.fields && Object.keys(entry.fields).length > 0 && (
                        <code className="cs-log-fields">{JSON.stringify(entry.fields)}</code>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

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

      {effectiveSection === "general" && (
        <section className="cs-composer cs-stack-md">
          <div className="cs-settings-row">
            <div className="cs-settings-title">Theme</div>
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
              <div className="cs-settings-title">Runtime</div>
              <div className="cs-meta">
                <code>{runtimeMode}</code> ·{" "}
                <code>{storageBackend === "memory" ? "Memory (local)" : "Postgres"}</code>
              </div>
            </div>
            <span className="cs-pill cs-pill-soft">
              {authProtected ? "Auth required" : oauthEnabled ? "Open OAuth" : "Direct"}
            </span>
          </div>

          {systemInfo && (
            <div className="cs-settings-row" aria-label="System information">
              <div className="cs-meta">
                {systemInfo.osLabel} ({systemInfo.arch}) · {systemInfo.cpuCores} cores ·{" "}
                {formatMemoryBytes(systemInfo.memoryAvailableBytes)} free /{" "}
                {formatMemoryBytes(systemInfo.memoryTotalBytes)} · Node {systemInfo.nodeVersion} ·
                up {formatUptime(systemInfo.uptimeSec)}
              </div>
            </div>
          )}

        </section>
      )}
    </div>
  );
}
