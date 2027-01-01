// lib/local-store.ts
// Self-contained in-process SQL-compatible store used ONLY in local memory mode
// (`SHIMSHIMMA_MODE=local`) when Managed Postgres is not configured.
// playgrounds, delegation queue, and Remote MCP endpoint work out of the box
// in Google local memory while keeping AWS Amplify Gen 3 Postgres untouched.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { INITIAL_CONNECTION_ORIGINS, isZeroCredentialShim } from "@/core/ui-labels";

interface ShimVersionRow {
  shim_version_id: string;
  tenant_id: string;
  shim_name: string;
  version: string;
  zip_sha256: string;
  ai_policy: string;
  status: string;
  manifest_json: Record<string, unknown>;
  permission_diff_json: Record<string, unknown>;
  s3_bundle_key: string | null;
  published_at: string | null;
  origin: string;
  is_customized: boolean;
  baseline_sha256: string;
  revision: number;
  last_modified_by: string;
  last_diff_json: Record<string, unknown>;
  modified_at: string | null;
  unpublished_at: string | null;
  readiness_status: string;
  readiness_report_json: Record<string, unknown>;
  readiness_checked_at: string | null;
}

interface ShimBundleRow {
  shim_version_id: string;
  tenant_id: string;
  entrypoint: string;
  source_code: string;
  uploaded_by: string;
  s3_backup_key: string | null;
  provisioning_status: string;
  updated_at: string;
}

interface ShimRevisionRow {
  revision_id: string;
  tenant_id: string;
  shim_version_id: string;
  revision: number;
  action: string;
  sha256: string;
  manifest_json: Record<string, unknown>;
  entrypoint: string | null;
  source_code: string | null;
  diff_json: Record<string, unknown>;
  changed_by: string;
  reason: string | null;
  s3_backup_key: string | null;
  created_at: string;
}

interface ClientProfileRow {
  tenant_id: string;
  client_id: string;
  verified_capabilities: string[];
  probe_results_json: Record<string, unknown>;
  last_probed_at: string;
}

interface JobRow {
  job_id: string;
  tenant_id: string;
  parent_job_id: string | null;
  request_id: string;
  idempotency_key: string;
  client_id: string;
  target_client_id: string | null;
  namespace: string;
  shim_version_id: string;
  task_name: string;
  runtime: string;
  ai_policy: string;
  attestation: string;
  state: string;
  attempt_count: number;
  delegation_token: string | null;
  s3_backup_key: string | null;
  input_json: Record<string, unknown>;
  result_json: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

interface ArtifactRow {
  artifact_id: string;
  tenant_id: string;
  namespace: string;
  sha256: string;
  s3_key: string;
  s3_backup_key: string | null;
  mime_type: string;
  byte_size: number;
  retention_class: string;
  attestation: string;
  source_job_id: string | null;
  derived_from: string[];
  created_at: string;
}

interface ArtifactBlobRow {
  artifact_id: string;
  tenant_id: string;
  content_type: string;
  data_base64: string;
}

interface IdempotencyRow {
  tenant_id: string;
  idempotency_key: string;
  operation: string;
  request_hash: string;
  response_json: Record<string, unknown>;
}

interface IocRunLocalRow extends Record<string, unknown> {
  run_id: string;
  tenant_id: string;
  client_id: string;
  job_id: string;
  shim_name: string;
  shim_version_id: string;
  task_name: string;
  namespace: string;
  ai_mode: "api" | "custom_ai";
  status: "WAITING_AI" | "RUNNING" | "DONE" | "FAILED";
  step_token: string | null;
  resume_lease_until: string | null;
  input_json: Record<string, unknown>;
  answers_json: string[];
  ticket_json: Record<string, unknown> | null;
  response_json: Record<string, unknown> | null;
  processed_tokens: string[];
  created_at: string;
  updated_at: string;
}

interface ShimPermissionRow {
  tenant_id: string;
  shim_name: string;
  access_class: string;
  min_role: string;
  allow_anonymous: boolean;
  required_scopes: string[];
  notes: string | null;
  updated_by: string;
  updated_at: string;
}

interface OAuthPrincipalRow {
  principal_id: string;
  tenant_id: string;
  match_type: string;
  match_value: string;
  role: string;
  can_upload: boolean;
  can_delegate: boolean;
  allowed_shims: string[];
  denied_shims: string[];
  allowed_scopes: string[];
  enabled: boolean;
  notes: string | null;
  updated_by: string;
  updated_at: string;
}

interface OAuthClientRow {
  client_id: string;
  tenant_id: string;
  client_name: string;
  alias: string | null;
  redirect_uris: string[];
  allowed_scopes: string[];
  max_role: string;
  enabled: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface OAuthSettingsRow {
  tenant_id: string;
  allowed_redirect_origins: string[];
  scopes_supported: string[];
  access_token_ttl_sec: number;
  refresh_token_ttl_sec: number;
  updated_by: string;
  updated_at: string;
}

interface KbDocumentRow {
  doc_id: string;
  tenant_id: string;
  namespace: string;
  slug: string;
  title: string;
  content: string;
  tags: string[];
  metadata_json: Record<string, unknown>;
  sha256: string;
  byte_size: number;
  s3_backup_key: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

interface MemoryStoreState {
  shimVersions: Map<string, ShimVersionRow>;
  shimBundles: Map<string, ShimBundleRow>;
  shimRevisions: ShimRevisionRow[];
  clientProfiles: Map<string, ClientProfileRow>;
  jobs: Map<string, JobRow>;
  artifacts: Map<string, ArtifactRow>;
  artifactBlobs: Map<string, ArtifactBlobRow>;
  idempotency: Map<string, IdempotencyRow>;
  shimPermissions: Map<string, ShimPermissionRow>;
  oauthPrincipals: Map<string, OAuthPrincipalRow>;
  oauthClients: Map<string, OAuthClientRow>;
  oauthSettings: Map<string, OAuthSettingsRow>;
  kbDocuments: Map<string, KbDocumentRow>;
  appSecrets: Map<string, { tenant_id: string; secret_name: string; ciphertext: string; iv: string; auth_tag: string; key_version: number; updated_by: string; created_at: string; updated_at: string }>;
  iocRuns: Map<string, IocRunLocalRow>;
  iocDeltas: Map<string, Array<Record<string, unknown>>>;
}

declare global {
  var __shimshimmaMemoryStoreState: MemoryStoreState | undefined;
}

const OPEN_ANON_SHIMS = new Set<string>();

const OPEN_AUTH_SHIMS = new Set(["openrouter", "claymation", "cloudflare-ai"]);

function parseJsonParam(val: unknown): Record<string, unknown> {
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === "string");
}

function seedBuiltinShims(state: MemoryStoreState): void {
  const shimsDir = path.join(process.cwd(), "shims");
  if (!fs.existsSync(shimsDir)) return;
  const nowIso = new Date().toISOString();
  const entries = fs.readdirSync(shimsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "template") continue;
    const manifestPath = path.join(shimsDir, entry.name, "shim.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = fs.readFileSync(manifestPath, "utf-8");
      const manifest = JSON.parse(raw) as Record<string, unknown>;
      const shimName = typeof manifest.name === "string" ? manifest.name : entry.name;
      const version = typeof manifest.version === "string" ? manifest.version : "1.0.0";
      const shimVersionId = `${shimName}@${version}`;
      const sha = crypto.createHash("sha256").update(raw).digest("hex");
      const aiPolicy = typeof manifest.ai_policy === "string" ? manifest.ai_policy : "none";
      const runtime = typeof manifest.runtime === "string" ? manifest.runtime : "aws_bridge";
      const entryPath = path.join(shimsDir, entry.name, "index.mjs");
      const hasJsBundle = runtime === "amplify_js" && fs.existsSync(entryPath);
      const isZeroCred = isZeroCredentialShim(shimName);
      const isReadyOnBoot = isZeroCred || hasJsBundle;

      state.shimVersions.set(shimVersionId, {
        shim_version_id: shimVersionId,
        tenant_id: "default",
        shim_name: shimName,
        version,
        zip_sha256: sha,
        ai_policy: aiPolicy,
        status: "published",
        manifest_json: manifest,
        permission_diff_json: {},
        s3_bundle_key: null,
        published_at: nowIso,
        origin: "builtin",
        is_customized: false,
        baseline_sha256: sha,
        revision: 1,
        last_modified_by: "system",
        last_diff_json: { summary: "Seeded from repository manifest" },
        modified_at: nowIso,
        unpublished_at: null,
        readiness_status: isReadyOnBoot ? "ready" : "needs_secrets",
        readiness_report_json: isReadyOnBoot
          ? { state: "ready", ready: true, summary: "Ready in local memory mode" }
          : { state: "needs_secrets", ready: false, summary: "Requires environment key before running" },
        readiness_checked_at: nowIso,
      });

      if (hasJsBundle) {
        state.shimBundles.set(shimVersionId, {
          shim_version_id: shimVersionId,
          tenant_id: "default",
          entrypoint: "index.mjs",
          source_code: fs.readFileSync(entryPath, "utf-8"),
          uploaded_by: "system",
          s3_backup_key: null,
          provisioning_status: "ready",
          updated_at: nowIso,
        });
      }

      const isOpenAnon = OPEN_ANON_SHIMS.has(shimName);
      const isOpenAuth = OPEN_AUTH_SHIMS.has(shimName);
      const isOpen = isOpenAnon || isOpenAuth;
      state.shimPermissions.set(`default:${shimName}`, {
        tenant_id: "default",
        shim_name: shimName,
        access_class: isOpen ? "open" : "protected",
        min_role: isOpen ? "member" : "protected",
        allow_anonymous: false,
        required_scopes: ["mcp:tools"],
        notes: isOpenAnon
          ? "Zero-credential tool available in open/anonymous mode"
          : isOpenAuth
            ? "Open tool available to signed-in members"
            : "Requires protected/operator role when OAuth is enabled",
        updated_by: "system",
        updated_at: nowIso,
      });
    } catch {
      // Ignore malformed manifests during seed
    }
  }
}

function seedDefaultState(): MemoryStoreState {
  const nowIso = new Date().toISOString();
  const state: MemoryStoreState = {
    shimVersions: new Map(),
    shimBundles: new Map(),
    shimRevisions: [],
    clientProfiles: new Map(),
    jobs: new Map(),
    artifacts: new Map(),
    artifactBlobs: new Map(),
    idempotency: new Map(),
    shimPermissions: new Map(),
    oauthPrincipals: new Map(),
    oauthClients: new Map(),
    oauthSettings: new Map(),
    kbDocuments: new Map(),
    iocRuns: new Map(),
    appSecrets: new Map(),
    iocDeltas: new Map(),
  };

  seedBuiltinShims(state);

  // client_profiles intentionally starts empty (matching Postgres): assistants are only recorded
  // once they actually connect via /mcp or are restored from user sync.

  const seededPrincipals: Array<Omit<OAuthPrincipalRow, "tenant_id" | "allowed_shims" | "denied_shims" | "allowed_scopes" | "enabled" | "updated_by" | "updated_at">> = [
    {
      principal_id: "prin_default_viewer",
      match_type: "default",
      match_value: "*",
      role: "viewer",
      can_upload: false,
      can_delegate: false,
      notes: "Default signed-in role (read-only until granted a Cognito group)",
    },
    {
      principal_id: "prin_group_viewer",
      match_type: "group",
      match_value: "shim-viewer",
      role: "viewer",
      can_upload: false,
      can_delegate: false,
      notes: "Read-only studio viewer group",
    },
    {
      principal_id: "prin_group_member",
      match_type: "group",
      match_value: "shim-member",
      role: "member",
      can_upload: true,
      can_delegate: false,
      notes: "Signed-in member group with open shim & upload access",
    },
    {
      principal_id: "prin_group_protected",
      match_type: "group",
      match_value: "shim-protected",
      role: "protected",
      can_upload: true,
      can_delegate: true,
      notes: "Protected shim & delegation operators",
    },
    {
      principal_id: "prin_group_admin",
      match_type: "group",
      match_value: "shim-admin",
      role: "admin",
      can_upload: true,
      can_delegate: true,
      notes: "Full workspace administrators",
    },
  ];

  for (const p of seededPrincipals) {
    state.oauthPrincipals.set(p.principal_id, {
      ...p,
      tenant_id: "default",
      allowed_shims: [],
      denied_shims: [],
      allowed_scopes: ["mcp:tools"],
      enabled: true,
      updated_by: "system",
      updated_at: nowIso,
    });
  }

  state.oauthSettings.set("default", {
    tenant_id: "default",
    allowed_redirect_origins: [...INITIAL_CONNECTION_ORIGINS],
    scopes_supported: ["mcp:tools"],
    access_token_ttl_sec: 86_400,
    refresh_token_ttl_sec: 2_592_000,
    updated_by: "system",
    updated_at: nowIso,
  });

  return state;
}

export function getMemoryStoreState(): MemoryStoreState {
  if (!globalThis.__shimshimmaMemoryStoreState) {
    globalThis.__shimshimmaMemoryStoreState = seedDefaultState();
  }
  return globalThis.__shimshimmaMemoryStoreState;
}

export function resetMemoryStoreStateForTests(): void {
  globalThis.__shimshimmaMemoryStoreState = seedDefaultState();
}

function makeResult<T extends QueryResultRow>(rows: T[], rowCount?: number): QueryResult<T> {
  return {
    command: "SELECT",
    rowCount: rowCount ?? rows.length,
    oid: 0,
    fields: [],
    rows,
  };
}

function withinInterval(iso: string, ms: number): boolean {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && Date.now() - ts <= ms;
}

export async function executeMemoryQuery<T extends QueryResultRow = QueryResultRow>(
  rawSql: string,
  params: unknown[] = [],
): Promise<QueryResult<T>> {
  const sql = rawSql.replace(/\s+/g, " ").trim();
  const upper = sql.toUpperCase();
  const state = getMemoryStoreState();
  const nowIso = new Date().toISOString();

  // Transaction & health / lock no-ops
  if (
    upper === "SELECT 1" ||
    upper === "BEGIN" ||
    upper === "COMMIT" ||
    upper === "ROLLBACK" ||
    upper.startsWith("SELECT PG_ADVISORY_XACT_LOCK")
  ) {
    return makeResult([{ "?column?": 1 } as unknown as T]);
  }

  // ---- SHIM VERSIONS ----
  if (upper.includes("FROM PUBLIC.SHIM_VERSIONS SV") && upper.includes("WHERE SV.STATUS = ANY($1")) {
    const allowed = new Set(asStringArray(params[0]));
    const rows = Array.from(state.shimVersions.values())
      .filter((sv) => allowed.has(sv.status))
      .sort((a, b) => a.shim_name.localeCompare(b.shim_name) || b.version.localeCompare(a.version))
      .map((sv) => {
        const bundle = state.shimBundles.get(sv.shim_version_id);
        return {
          ...sv,
          entrypoint: bundle?.entrypoint ?? null,
          source_code: bundle?.source_code ?? null,
          uploaded_by: bundle?.uploaded_by ?? null,
          bundle_s3_backup_key: bundle?.s3_backup_key ?? null,
          provisioning_status: bundle?.provisioning_status ?? "ready",
        };
      });
    return makeResult(rows as unknown as T[]);
  }

  if (
    upper.includes("FROM PUBLIC.SHIM_VERSIONS SV") &&
    (upper.includes("SV.SHIM_VERSION_ID = $1") || upper.includes("SV.SHIM_VERSION_ID = $2"))
  ) {
    const idFirst = upper.includes("SV.SHIM_VERSION_ID = $1");
    const shimVersionId = String(idFirst ? params[0] ?? "" : params[1] ?? "");
    const tenantId = idFirst
      ? upper.includes("SV.TENANT_ID = $2")
        ? String(params[1] ?? "default")
        : "default"
      : String(params[0] ?? "default");
    const sv = state.shimVersions.get(shimVersionId);
    if (!sv || sv.tenant_id !== tenantId) return makeResult([]);
    const bundle = state.shimBundles.get(shimVersionId);
    return makeResult([
      {
        ...sv,
        entrypoint: bundle?.entrypoint ?? null,
        source_code: bundle?.source_code ?? null,
        uploaded_by: bundle?.uploaded_by ?? null,
        bundle_s3_backup_key: bundle?.s3_backup_key ?? null,
        provisioning_status: bundle?.provisioning_status ?? "ready",
      } as unknown as T,
    ]);
  }

  if (upper.includes("FROM PUBLIC.SHIM_VERSIONS") && upper.includes("STATUS = 'PUBLISHED'") && upper.includes("SHIM_NAME = $2")) {
    const tenantId = String(params[0] ?? "default");
    const shimName = String(params[1] ?? "");
    const matches = Array.from(state.shimVersions.values())
      .filter((sv) => sv.tenant_id === tenantId && sv.shim_name === shimName && sv.status === "published")
      .sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? "") || b.version.localeCompare(a.version));
    return makeResult(matches.slice(0, 1) as unknown as T[]);
  }

  if (upper.includes("AS MAX_REV") && upper.includes("PUBLIC.SHIM_VERSIONS")) {
    const tenantId = String(params[0] ?? "default");
    const shimName = String(params[1] ?? "");
    let maxRev = 0;
    for (const sv of state.shimVersions.values()) {
      if (sv.tenant_id === tenantId && sv.shim_name === shimName) {
        maxRev = Math.max(maxRev, sv.revision ?? 0);
        const revs = state.shimRevisions.filter((r) => r.shim_version_id === sv.shim_version_id && r.tenant_id === tenantId);
        for (const r of revs) {
          maxRev = Math.max(maxRev, r.revision ?? 0);
        }
      }
    }
    return makeResult([{ max_rev: maxRev } as unknown as T]);
  }

  if (upper.includes("FROM PUBLIC.SHIM_VERSIONS SV") && upper.includes("WHERE SV.SHIM_NAME = $1 AND SV.TENANT_ID = $2")) {
    const shimName = String(params[0] ?? "");
    const tenantId = String(params[1] ?? "default");
    const matches = Array.from(state.shimVersions.values())
      .filter((sv) => sv.tenant_id === tenantId && sv.shim_name === shimName)
      .sort((a, b) => {
        const pubA = a.status === "published" ? 0 : 1;
        const pubB = b.status === "published" ? 0 : 1;
        if (pubA !== pubB) return pubA - pubB;
        return (b.revision ?? 0) - (a.revision ?? 0);
      });
    const top = matches[0];
    if (!top) return makeResult([]);
    const b = state.shimBundles.get(top.shim_version_id);
    return makeResult([
      {
        ...top,
        entrypoint: b?.entrypoint ?? null,
        source_code: b?.source_code ?? null,
        uploaded_by: b?.uploaded_by ?? null,
      } as unknown as T,
    ]);
  }

  if (upper.includes("FROM PUBLIC.SHIM_VERSIONS") && upper.includes("WHERE SHIM_VERSION_ID = $1 AND TENANT_ID = $2")) {
    const shimVersionId = String(params[0] ?? "");
    const tenantId = String(params[1] ?? "default");
    const sv = state.shimVersions.get(shimVersionId);
    if (!sv || sv.tenant_id !== tenantId) return makeResult([]);
    if (upper.includes("STATUS = 'PUBLISHED'") && sv.status !== "published") return makeResult([]);
    return makeResult([sv as unknown as T]);
  }

  if (upper.includes("FROM PUBLIC.SHIM_VERSIONS") && upper.includes("WHERE TENANT_ID = $1 AND SHIM_VERSION_ID = $2")) {
    const tenantId = String(params[0] ?? "default");
    const shimVersionId = String(params[1] ?? "");
    const sv = state.shimVersions.get(shimVersionId);
    if (!sv || sv.tenant_id !== tenantId) return makeResult([]);
    return makeResult([sv as unknown as T]);
  }

  if (upper.includes("FROM PUBLIC.SHIM_VERSIONS") && upper.includes("READINESS_STATUS = 'QUARANTINED'")) {
    const tenantId = upper.includes("TENANT_ID = $1") ? String(params[0] ?? "default") : "default";
    const rows = Array.from(state.shimVersions.values()).filter((sv) => {
      if (sv.tenant_id !== tenantId || sv.status !== "published") return false;
      return sv.readiness_status === "quarantined";
    });
    return makeResult(rows as unknown as T[]);
  }

  if (upper.includes("FROM PUBLIC.SHIM_VERSIONS") && upper.includes("WHERE TENANT_ID = $1 AND STATUS = 'PUBLISHED'")) {
    const tenantId = String(params[0] ?? "default");
    const rows = Array.from(state.shimVersions.values())
      .filter((sv) => sv.tenant_id === tenantId && sv.status === "published")
      .sort((a, b) => a.shim_name.localeCompare(b.shim_name) || b.version.localeCompare(a.version));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("SELECT") && upper.includes("FROM PUBLIC.SHIM_VERSIONS") && upper.includes("WHERE TENANT_ID = $1")) {
    const tenantId = String(params[0] ?? "default");
    const rows = Array.from(state.shimVersions.values())
      .filter((sv) => sv.tenant_id === tenantId)
      .sort((a, b) => a.shim_name.localeCompare(b.shim_name) || b.version.localeCompare(a.version));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.SHIM_VERSIONS")) {
    const shimVersionId = String(params[0] ?? "");
    const existing = state.shimVersions.get(shimVersionId);
    const next: ShimVersionRow = {
      shim_version_id: shimVersionId,
      tenant_id: String(params[1] ?? "default"),
      shim_name: String(params[2] ?? ""),
      version: String(params[3] ?? "1.0.0"),
      zip_sha256: String(params[4] ?? ""),
      ai_policy: String(params[5] ?? "none"),
      status: "published",
      manifest_json: parseJsonParam(params[6]),
      permission_diff_json: parseJsonParam(params[7]),
      s3_bundle_key: (params[8] as string | null) ?? existing?.s3_bundle_key ?? null,
      published_at: nowIso,
      origin: String(params[9] ?? existing?.origin ?? "custom"),
      is_customized: Boolean(params[10]),
      baseline_sha256: existing?.baseline_sha256 ?? String(params[11] ?? params[4] ?? ""),
      revision: Number(params[12] ?? 1),
      last_modified_by: String(params[13] ?? "operator"),
      last_diff_json: parseJsonParam(params[14]),
      modified_at: nowIso,
      unpublished_at: null,
      readiness_status: String(params[15] ?? "ready"),
      readiness_report_json: parseJsonParam(params[16]),
      readiness_checked_at: nowIso,
    };
    state.shimVersions.set(shimVersionId, next);
    return makeResult([], 1);
  }

  if (upper.startsWith("UPDATE PUBLIC.SHIM_VERSIONS")) {
    if (upper.includes("SET READINESS_STATUS = $3")) {
      const tenantId = String(params[0] ?? "default");
      const shimVersionId = String(params[1] ?? "");
      const sv = state.shimVersions.get(shimVersionId);
      if (sv && sv.tenant_id === tenantId) {
        sv.readiness_status = String(params[2] ?? sv.readiness_status);
        sv.readiness_report_json = parseJsonParam(params[3]);
        sv.readiness_checked_at = nowIso;
      }
      return makeResult([], sv ? 1 : 0);
    }
    if (upper.includes("SET READINESS_REPORT_JSON = $3")) {
      const tenantId = String(params[0] ?? "default");
      const shimVersionId = String(params[1] ?? "");
      const sv = state.shimVersions.get(shimVersionId);
      if (sv && sv.tenant_id === tenantId) {
        sv.readiness_report_json = parseJsonParam(params[2]);
        sv.readiness_checked_at = nowIso;
      }
      return makeResult([], sv ? 1 : 0);
    }
    if (upper.includes("WHERE TENANT_ID = $1 AND SHIM_NAME = $2 AND SHIM_VERSION_ID <> $3")) {
      const tenantId = String(params[0] ?? "default");
      const shimName = String(params[1] ?? "");
      const keepId = String(params[2] ?? "");
      let count = 0;
      for (const sv of state.shimVersions.values()) {
        if (
          sv.tenant_id === tenantId &&
          sv.shim_name === shimName &&
          sv.shim_version_id !== keepId &&
          sv.status === "published"
        ) {
          sv.status = "unpublished";
          sv.unpublished_at = nowIso;
          sv.modified_at = nowIso;
          count += 1;
        }
      }
      return makeResult([], count);
    }
    if (upper.includes("SET STATUS = 'UNPUBLISHED'")) {
      const shimVersionId = String(params[0] ?? "");
      const tenantId = String(params[4] ?? "default");
      const sv = state.shimVersions.get(shimVersionId);
      if (sv && sv.tenant_id === tenantId) {
        sv.status = "unpublished";
        sv.unpublished_at = nowIso;
        sv.last_modified_by = String(params[1] ?? "operator");
        sv.last_diff_json = parseJsonParam(params[2]);
        sv.revision = Number(params[3] ?? sv.revision + 1);
        sv.modified_at = nowIso;
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }
    if (upper.includes("SET STATUS = 'REVOKED'")) {
      const shimVersionId = String(params[0] ?? "");
      const tenantId = String(params[1] ?? "default");
      const sv = state.shimVersions.get(shimVersionId);
      if (sv && sv.tenant_id === tenantId) {
        sv.status = "revoked";
        sv.unpublished_at = nowIso;
        sv.modified_at = nowIso;
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }
    if (upper.includes("SET STATUS = 'PUBLISHED'")) {
      const shimVersionId = String(params[0] ?? "");
      const tenantId = String(params[9] ?? "default");
      const sv = state.shimVersions.get(shimVersionId);
      if (sv && sv.tenant_id === tenantId) {
        sv.status = "published";
        sv.zip_sha256 = String(params[1] ?? sv.zip_sha256);
        sv.manifest_json = parseJsonParam(params[2]);
        sv.ai_policy = String(params[3] ?? sv.ai_policy);
        sv.is_customized = Boolean(params[4]);
        sv.revision = Number(params[5] ?? sv.revision + 1);
        sv.last_modified_by = String(params[6] ?? "operator");
        sv.last_diff_json = parseJsonParam(params[7]);
        sv.s3_bundle_key = (params[8] as string | null) ?? sv.s3_bundle_key;
        sv.published_at = nowIso;
        sv.unpublished_at = null;
        sv.modified_at = nowIso;
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }
    if (upper.includes("SET REVISION = $2")) {
      const shimVersionId = String(params[0] ?? "");
      const tenantId = String(params[4] ?? "default");
      const sv = state.shimVersions.get(shimVersionId);
      if (sv && sv.tenant_id === tenantId) {
        sv.revision = Number(params[1] ?? sv.revision + 1);
        sv.last_modified_by = String(params[2] ?? "operator");
        sv.last_diff_json = parseJsonParam(params[3]);
        sv.modified_at = nowIso;
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }
    return makeResult([], 0);
  }

  // ---- SHIM BUNDLES & REVISIONS ----
  if (upper.startsWith("INSERT INTO PUBLIC.SHIM_BUNDLES")) {
    const shimVersionId = String(params[0] ?? "");
    const existing = state.shimBundles.get(shimVersionId);
    const shouldUpdateProvision = params.length >= 8 ? Boolean(params[7]) : true;
    state.shimBundles.set(shimVersionId, {
      shim_version_id: shimVersionId,
      tenant_id: String(params[1] ?? "default"),
      entrypoint: String(params[2] ?? "index.mjs"),
      source_code: String(params[3] ?? ""),
      uploaded_by: String(params[4] ?? "operator"),
      s3_backup_key: (params[5] as string | null) ?? existing?.s3_backup_key ?? null,
      provisioning_status: shouldUpdateProvision
        ? String(params[6] ?? "ready")
        : existing?.provisioning_status ?? String(params[6] ?? "ready"),
      updated_at: nowIso,
    });
    return makeResult([], 1);
  }

  if (upper.startsWith("UPDATE PUBLIC.SHIM_BUNDLES")) {
    const tenantId = String(params[0] ?? "default");
    const shimVersionId = String(params[1] ?? "");
    const bundle = state.shimBundles.get(shimVersionId);
    if (bundle && bundle.tenant_id === tenantId) {
      bundle.provisioning_status = String(params[2] ?? bundle.provisioning_status);
      bundle.updated_at = nowIso;
      return makeResult([], 1);
    }
    return makeResult([], 0);
  }

  if (upper.startsWith("DELETE FROM PUBLIC.SHIM_BUNDLES")) {
    const shimVersionId = String(params[0] ?? "");
    const tenantId = params.length >= 2 ? String(params[1] ?? "default") : "default";
    const bundle = state.shimBundles.get(shimVersionId);
    if (bundle && bundle.tenant_id === tenantId) {
      state.shimBundles.delete(shimVersionId);
      return makeResult([], 1);
    }
    return makeResult([], 0);
  }

  if (upper.includes("FROM PUBLIC.SHIM_BUNDLES")) {
    const shimVersionId = String(params[0] ?? "");
    const tenantId = params.length >= 2 ? String(params[1] ?? "default") : "default";
    const bundle = state.shimBundles.get(shimVersionId);
    return makeResult(bundle && bundle.tenant_id === tenantId ? [bundle as unknown as T] : []);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.SHIM_REVISIONS")) {
    const isUnpublish = upper.includes("'UNPUBLISH'");
    const isRevoke = upper.includes("'REVOKE'");
    if (isUnpublish || isRevoke) {
      state.shimRevisions.push({
        revision_id: String(params[0] ?? ""),
        tenant_id: String(params[1] ?? "default"),
        shim_version_id: String(params[2] ?? ""),
        revision: Number(params[3] ?? 1),
        action: isUnpublish ? "unpublish" : "revoke",
        sha256: String(params[4] ?? ""),
        manifest_json: parseJsonParam(params[5]),
        entrypoint: (params[6] as string | null) ?? null,
        source_code: (params[7] as string | null) ?? null,
        diff_json: parseJsonParam(params[8]),
        changed_by: String(params[9] ?? "operator"),
        reason: (params[10] as string | null) ?? null,
        s3_backup_key: null,
        created_at: nowIso,
      });
    } else {
      state.shimRevisions.push({
        revision_id: String(params[0] ?? ""),
        tenant_id: String(params[1] ?? "default"),
        shim_version_id: String(params[2] ?? ""),
        revision: Number(params[3] ?? 1),
        action: String(params[4] ?? "publish"),
        sha256: String(params[5] ?? ""),
        manifest_json: parseJsonParam(params[6]),
        entrypoint: (params[7] as string | null) ?? null,
        source_code: (params[8] as string | null) ?? null,
        diff_json: parseJsonParam(params[9]),
        changed_by: String(params[10] ?? "operator"),
        reason: (params[11] as string | null) ?? null,
        s3_backup_key: (params[12] as string | null) ?? null,
        created_at: nowIso,
      });
    }
    return makeResult([], 1);
  }

  if (upper.includes("FROM PUBLIC.SHIM_REVISIONS")) {
    if (upper.includes("SHIM_VERSION_ID = ANY($1")) {
      const ids = new Set(asStringArray(params[0]));
      const byId = new Map<string, ShimRevisionRow[]>();
      for (const r of state.shimRevisions) {
        if (!ids.has(r.shim_version_id)) continue;
        const list = byId.get(r.shim_version_id) ?? [];
        list.push(r);
        byId.set(r.shim_version_id, list);
      }
      const out: ShimRevisionRow[] = [];
      for (const list of byId.values()) {
        list.sort((a, b) => b.revision - a.revision);
        out.push(...list.slice(0, 10));
      }
      return makeResult(out as unknown as T[]);
    }
    if (upper.includes("REVISION = $3")) {
      const shimVersionId = String(params[0] ?? "");
      const tenantId = String(params[1] ?? "default");
      const rev = Number(params[2] ?? 0);
      const hit = state.shimRevisions.find(
        (r) => r.shim_version_id === shimVersionId && r.tenant_id === tenantId && r.revision === rev,
      );
      return makeResult(hit ? [hit as unknown as T] : []);
    }
    return makeResult([]);
  }

  // ---- CLIENT PROFILES ----
  if (upper.includes("FROM PUBLIC.CLIENT_PROFILES")) {
    if (upper.includes("COUNT(")) {
      const tenantId = upper.includes("TENANT_ID = $1") ? String(params[0] ?? "default") : "default";
      const count = Array.from(state.clientProfiles.values()).filter(
        (cp) => cp.tenant_id === tenantId,
      ).length;
      return makeResult([{ cnt: String(count) } as unknown as T]);
    }
    if (upper.includes("CLIENT_ID = ANY($2")) {
      const tenantId = String(params[0] ?? "default");
      const ids = new Set(asStringArray(params[1]));
      const rows = Array.from(state.clientProfiles.values()).filter(
        (cp) => cp.tenant_id === tenantId && ids.has(cp.client_id),
      );
      return makeResult(rows as unknown as T[]);
    }
    if (upper.includes("CLIENT_ID = $2")) {
      const tenantId = String(params[0] ?? "default");
      const clientId = String(params[1] ?? "");
      const cp = state.clientProfiles.get(`${tenantId}:${clientId}`);
      return makeResult(cp ? [cp as unknown as T] : []);
    }
    const tenantId = upper.includes("TENANT_ID = $1") ? String(params[0] ?? "default") : "default";
    const rows = Array.from(state.clientProfiles.values())
      .filter((cp) => cp.tenant_id === tenantId)
      .sort((a, b) => a.client_id.localeCompare(b.client_id));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.CLIENT_PROFILES")) {
    const tenantId = String(params[0] ?? "default");
    const clientId = String(params[1] ?? "");
    const key = `${tenantId}:${clientId}`;
    const existing = state.clientProfiles.get(key);
    const probePatch = parseJsonParam(params[2]);
    if (existing) {
      existing.probe_results_json = { ...existing.probe_results_json, ...probePatch };
      existing.last_probed_at = nowIso;
    } else {
      state.clientProfiles.set(key, {
        tenant_id: tenantId,
        client_id: clientId,
        verified_capabilities: ["prompt", "mcp"],
        probe_results_json: {
          display_name: clientId,
          status: "online",
          role: "both",
          ...probePatch,
        },
        last_probed_at: nowIso,
      });
    }
    return makeResult([], 1);
  }

  if (upper.startsWith("UPDATE PUBLIC.CLIENT_PROFILES")) {
    const tenantId = String(params[0] ?? "default");
    const clientId = String(params[1] ?? "");
    const patch = parseJsonParam(params[2]);
    const cp = state.clientProfiles.get(`${tenantId}:${clientId}`);
    if (!cp) return makeResult([], 0);
    cp.probe_results_json = { ...cp.probe_results_json, ...patch };
    cp.last_probed_at = nowIso;
    return makeResult([cp as unknown as T], 1);
  }

  // ---- JOBS ----
  if (upper.includes("COUNT(*)::TEXT AS TOTAL") && upper.includes("FROM PUBLIC.JOBS")) {
    const all = Array.from(state.jobs.values()).filter((j) => j.tenant_id === "default");
    const dayMs = 24 * 60 * 60 * 1000;
    const row = {
      total: String(all.length),
      succeeded: String(all.filter((j) => j.state === "succeeded").length),
      delegated: String(all.filter((j) => j.state === "delegated").length),
      failed: String(all.filter((j) => j.state === "failed").length),
      active: String(all.filter((j) => ["queued", "leased", "running", "held"].includes(j.state)).length),
      expired: String(all.filter((j) => j.state === "expired").length),
      last_24h: String(all.filter((j) => withinInterval(j.created_at, dayMs)).length),
    };
    return makeResult([row as unknown as T]);
  }

  if (upper.includes("FROM PUBLIC.JOBS J") && upper.includes("LEFT JOIN PUBLIC.ARTIFACTS A")) {
    let rows = Array.from(state.jobs.values()).filter((j) => j.tenant_id === "default");
    if (upper.includes("J.STATE = 'HELD'")) {
      rows = rows
        .filter((j) => j.state === "held")
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(0, 20);
    } else {
      let paramIdx = 0;
      if (upper.includes("J.STATE IN ('QUEUED', 'LEASED', 'RUNNING', 'HELD')")) {
        rows = rows.filter((j) => ["queued", "leased", "running", "held"].includes(j.state));
      } else if (upper.includes("J.STATE = $")) {
        const st = String(params[paramIdx++] ?? "");
        rows = rows.filter((j) => j.state === st);
      }
      if (upper.includes("(J.CLIENT_ID = $")) {
        const cid = String(params[paramIdx++] ?? "");
        rows = rows.filter((j) => j.client_id === cid || j.target_client_id === cid);
      }
      if (upper.includes("J.SHIM_VERSION_ID = $")) {
        const sv = String(params[paramIdx++] ?? "");
        rows = rows.filter((j) => j.shim_version_id === sv);
      }
      const limit = Number(params[paramIdx] ?? 30);
      rows = rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit);
    }
    const enriched = rows.map((j) => {
      const artCount = Array.from(state.artifacts.values()).filter(
        (a) => a.source_job_id === j.job_id && a.tenant_id === j.tenant_id,
      ).length;
      return { ...j, artifact_count: String(artCount) };
    });
    return makeResult(enriched as unknown as T[]);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.JOBS")) {
    const colMatch = sql.match(/INSERT INTO public\.jobs\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i);
    const job: JobRow = {
      job_id: String(params[0] ?? ""),
      tenant_id: "default",
      parent_job_id: null,
      request_id: "",
      idempotency_key: "",
      client_id: "amplify_ui",
      target_client_id: null,
      namespace: "default",
      shim_version_id: "",
      task_name: "",
      runtime: "aws_bridge",
      ai_policy: "none",
      attestation: "bridge_verified",
      state: "running",
      attempt_count: 1,
      delegation_token: null,
      s3_backup_key: null,
      input_json: {},
      result_json: {},
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (colMatch && colMatch[1] && colMatch[2]) {
      const cols = colMatch[1].split(",").map((c) => c.trim().toLowerCase());
      const vals = colMatch[2].split(",").map((v) => v.trim());
      cols.forEach((col, i) => {
        const rawVal = vals[i] ?? "";
        let resolved: unknown;
        const pMatch = rawVal.match(/^\$(\d+)/);
        if (pMatch) {
          resolved = params[Number(pMatch[1]) - 1];
        } else if (rawVal.startsWith("'") && rawVal.endsWith("'")) {
          resolved = rawVal.slice(1, -1);
        } else if (rawVal.toUpperCase() === "NULL") {
          resolved = null;
        }
        if (resolved !== undefined) {
          if (col === "input_json" || col === "result_json") {
            (job as unknown as Record<string, unknown>)[col] = parseJsonParam(resolved);
          } else {
            (job as unknown as Record<string, unknown>)[col] = resolved;
          }
        }
      });
    }
    state.jobs.set(job.job_id, job);
    return makeResult([], 1);
  }

  if (upper.startsWith("UPDATE PUBLIC.JOBS")) {
    // Bulk stale-delegation expiry sweep (lib/delegation.ts)
    if (upper.includes("SET STATE = 'EXPIRED'") && upper.includes("WHERE TENANT_ID = $1")) {
      const tenantId = String(params[0] ?? "default");
      const patch = parseJsonParam(params[1]);
      const hours = Number(params[2] ?? 24);
      const cutoffMs = Date.now() - Math.max(0, hours) * 60 * 60 * 1000;
      const expiredRows: Array<Record<string, unknown>> = [];
      for (const j of state.jobs.values()) {
        if (j.tenant_id === tenantId && j.state === "delegated" && Date.parse(j.updated_at) < cutoffMs) {
          j.state = "expired";
          j.result_json = { ...j.result_json, ...patch };
          j.updated_at = nowIso;
          expiredRows.push({
            job_id: j.job_id,
            parent_job_id: j.parent_job_id,
            client_id: j.client_id,
            target_client_id: j.target_client_id,
          });
        }
      }
      return makeResult(expiredRows as unknown as T[], expiredRows.length);
    }

    // Batch claim unclaimed family-targeted delegated jobs exclusively for one worker
    if (upper.includes("SET TARGET_CLIENT_ID = $3") && upper.includes("FOR UPDATE SKIP LOCKED")) {
      const tenantId = String(params[0] ?? "default");
      const family = String(params[1] ?? "");
      const claimer = String(params[2] ?? "");
      const eligible = Array.from(state.jobs.values())
        .filter((j) => j.tenant_id === tenantId && j.target_client_id === family && j.state === "delegated")
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(0, 25);
      for (const ej of eligible) {
        ej.target_client_id = claimer;
        ej.updated_at = nowIso;
      }
      return makeResult(eligible as unknown as T[], eligible.length);
    }

    // Single-job atomic claim for an unclaimed family-targeted job
    if (upper.includes("SET TARGET_CLIENT_ID = $3") && upper.includes("AND JOB_ID = $2")) {
      const tenantId = String(params[0] ?? "default");
      const singleJobId = String(params[1] ?? "");
      const claimer = String(params[2] ?? "");
      const family = String(params[3] ?? "");
      const targetJob = state.jobs.get(singleJobId);
      if (
        !targetJob ||
        targetJob.tenant_id !== tenantId ||
        targetJob.target_client_id !== family ||
        targetJob.state !== "delegated"
      ) {
        return makeResult([], 0);
      }
      targetJob.target_client_id = claimer;
      targetJob.updated_at = nowIso;
      return makeResult([{ target_client_id: claimer } as unknown as T], 1);
    }

    const jobId = String(params[0] ?? "");
    const job = state.jobs.get(jobId);
    if (!job) return makeResult([], 0);

    // Atomic state-guarded held-job claim/reject (prevent double approve/reject)
    if (upper.includes("AND STATE = 'HELD'")) {
      const tenantId = upper.includes("AND TENANT_ID = $2") ? String(params[1] ?? "default") : "default";
      if (job.tenant_id !== tenantId || job.state !== "held") {
        return makeResult([], 0);
      }
    }

    if (upper.includes("SET STATE = $2, S3_BACKUP_KEY = $3, RESULT_JSON = $4")) {
      job.state = String(params[1] ?? job.state);
      job.s3_backup_key = (params[2] as string | null) ?? job.s3_backup_key;
      job.result_json = parseJsonParam(params[3]);
      job.updated_at = nowIso;
    } else if (upper.includes("SET STATE = $2, RESULT_JSON = $3")) {
      job.state = String(params[1] ?? job.state);
      job.result_json = parseJsonParam(params[2]);
      job.updated_at = nowIso;
    } else if (upper.includes("SET STATE = 'SUCCEEDED'")) {
      job.state = "succeeded";
      job.result_json = parseJsonParam(params[1]);
      job.updated_at = nowIso;
    } else if (upper.includes("SET STATE = 'FAILED'")) {
      job.state = "failed";
      if (upper.includes("S3_BACKUP_KEY = $2")) {
        job.s3_backup_key = (params[1] as string | null) ?? job.s3_backup_key;
      }
      const resultParam = upper.includes("RESULT_JSON = $3") ? params[2] : params[1];
      job.result_json = parseJsonParam(resultParam);
      job.updated_at = nowIso;
    } else if (upper.includes("SET STATE = 'RUNNING'")) {
      job.state = "running";
      job.updated_at = nowIso;
    } else if (upper.includes("SET STATE = 'EXPIRED'")) {
      job.state = "expired";
      job.updated_at = nowIso;
    }
    return makeResult([job as unknown as T], 1);
  }

  if (upper.startsWith("SELECT JOB_ID, S3_BACKUP_KEY FROM PUBLIC.JOBS") && upper.includes("CREATED_AT < $2")) {
    const tenantId = String(params[0] ?? "default");
    const cutoffMs = new Date(String(params[1] ?? "")).getTime();
    const rows = Array.from(state.jobs.values())
      .filter((j) => j.tenant_id === tenantId && new Date(j.created_at).getTime() < cutoffMs)
      .map((j) => ({ job_id: j.job_id, s3_backup_key: j.s3_backup_key }));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("DELETE FROM PUBLIC.JOBS") && upper.includes("JOB_ID = ANY($2")) {
    const tenantId = String(params[0] ?? "default");
    const ids = new Set(asStringArray(params[1]));
    let removed = 0;
    for (const [k, j] of state.jobs.entries()) {
      if (j.tenant_id === tenantId && ids.has(j.job_id)) {
        state.jobs.delete(k);
        removed += 1;
      }
    }
    return makeResult([], removed);
  }

  if (upper.includes("FROM PUBLIC.JOBS")) {
    if (upper.includes("WHERE PARENT_JOB_ID = $1")) {
      const parentId = String(params[0] ?? "");
      const tenantId = String(params[1] ?? "default");
      const rows = Array.from(state.jobs.values())
        .filter((j) => j.parent_job_id === parentId && j.tenant_id === tenantId)
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return makeResult(rows as unknown as T[]);
    }
    if (upper.includes("WHERE TARGET_CLIENT_ID = $2") || upper.includes("AND TARGET_CLIENT_ID = $2")) {
      const tenantId = String(params[0] ?? "default");
      const target = String(params[1] ?? "");
      const rows = Array.from(state.jobs.values())
        .filter((j) => j.tenant_id === tenantId && j.target_client_id === target && j.state === "delegated")
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .slice(0, 25);
      return makeResult(rows as unknown as T[]);
    }
    if (upper.includes("AND CLIENT_ID = $2") && upper.includes("RUNTIME = 'CLIENT_SHIM'")) {
      const tenantId = String(params[0] ?? "default");
      const cid = String(params[1] ?? "");
      const dayMs = 24 * 60 * 60 * 1000;
      const rows = Array.from(state.jobs.values())
        .filter(
          (j) =>
            j.tenant_id === tenantId &&
            j.client_id === cid &&
            j.runtime === "client_shim" &&
            ["succeeded", "failed", "expired"].includes(j.state) &&
            withinInterval(j.updated_at, dayMs),
        )
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, 20);
      return makeResult(rows as unknown as T[]);
    }
    if (upper.includes("WHERE TENANT_ID = $1 AND JOB_ID = $2")) {
      const tenantId = String(params[0] ?? "default");
      const jobId = String(params[1] ?? "");
      const job = state.jobs.get(jobId);
      return makeResult(job && job.tenant_id === tenantId ? [job as unknown as T] : []);
    }
    if (upper.includes("WHERE JOB_ID = $1 AND TENANT_ID = $2")) {
      const jobId = String(params[0] ?? "");
      const tenantId = String(params[1] ?? "default");
      const job = state.jobs.get(jobId);
      return makeResult(job && job.tenant_id === tenantId ? [job as unknown as T] : []);
    }
    if (upper.includes("WHERE JOB_ID = $1")) {
      const jobId = String(params[0] ?? "");
      const job = state.jobs.get(jobId);
      return makeResult(job ? [job as unknown as T] : []);
    }
    return makeResult([]);
  }

  // ---- ARTIFACTS & BLOBS ----
  if (upper.startsWith("INSERT INTO PUBLIC.ARTIFACTS")) {
    const row: ArtifactRow = {
      artifact_id: String(params[0] ?? ""),
      tenant_id: String(params[1] ?? "default"),
      namespace: String(params[2] ?? "default"),
      sha256: String(params[3] ?? ""),
      s3_key: String(params[4] ?? ""),
      s3_backup_key: (params[5] as string | null) ?? null,
      mime_type: String(params[6] ?? "application/octet-stream"),
      byte_size: Number(params[7] ?? 0),
      retention_class: "keep",
      attestation: String(params[8] ?? "bridge_verified"),
      source_job_id: (params[9] as string | null) ?? null,
      derived_from: [],
      created_at: nowIso,
    };
    state.artifacts.set(row.artifact_id, row);
    return makeResult([], 1);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.ARTIFACT_BLOBS")) {
    const row: ArtifactBlobRow = {
      artifact_id: String(params[0] ?? ""),
      tenant_id: String(params[1] ?? "default"),
      content_type: String(params[2] ?? "application/octet-stream"),
      data_base64: String(params[3] ?? ""),
    };
    state.artifactBlobs.set(row.artifact_id, row);
    return makeResult([], 1);
  }

  if (upper.includes("FROM PUBLIC.ARTIFACTS A") && upper.includes("LEFT JOIN PUBLIC.ARTIFACT_BLOBS B")) {
    if (upper.includes("A.ARTIFACT_ID = ANY($1")) {
      const ids = asStringArray(params[0]);
      const tenantId = String(params[1] ?? "default");
      const maxBytes = params[2] !== undefined ? Number(params[2]) : Number.MAX_SAFE_INTEGER;
      const out: Array<Record<string, unknown>> = [];
      for (const id of ids) {
        const art = state.artifacts.get(id);
        if (!art || art.tenant_id !== tenantId) continue;
        const blob = state.artifactBlobs.get(id);
        out.push({
          ...art,
          byte_size: String(art.byte_size),
          content_type: blob?.content_type ?? art.mime_type,
          data_base64: art.byte_size <= maxBytes ? (blob?.data_base64 ?? null) : null,
        });
      }
      return makeResult(out as unknown as T[]);
    }
    const artifactId = String(params[0] ?? "");
    const tenantId = upper.includes("A.TENANT_ID = $2") ? String(params[1] ?? "default") : "default";
    const art = state.artifacts.get(artifactId);
    if (!art || art.tenant_id !== tenantId) return makeResult([]);
    const blob = state.artifactBlobs.get(artifactId);
    return makeResult([
      {
        ...art,
        content_type: blob?.content_type ?? art.mime_type,
        data_base64: blob?.data_base64 ?? null,
      } as unknown as T,
    ]);
  }

  if (upper.startsWith("UPDATE PUBLIC.ARTIFACTS") && upper.includes("SET SOURCE_JOB_ID = $3")) {
    const artifactId = String(params[0] ?? "");
    const tenantId = String(params[1] ?? "default");
    const jobId = String(params[2] ?? "");
    const art = state.artifacts.get(artifactId);
    if (!art || art.tenant_id !== tenantId) return makeResult([], 0);
    art.source_job_id = jobId;
    return makeResult([art as unknown as T], 1);
  }

  if (upper.includes("FROM PUBLIC.ARTIFACTS A") && upper.includes("LEFT JOIN PUBLIC.JOBS J")) {
    const tenantId = String(params[0] ?? "default");
    const limit = Number(params[1] ?? 80);
    const rows = Array.from(state.artifacts.values())
      .filter((a) => a.tenant_id === tenantId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit)
      .map((a) => {
        const job = a.source_job_id ? state.jobs.get(a.source_job_id) : undefined;
        return {
          artifact_id: a.artifact_id,
          mime_type: a.mime_type,
          byte_size: String(a.byte_size),
          retention_class: a.retention_class,
          s3_key: a.s3_key,
          s3_backup_key: a.s3_backup_key,
          created_at: a.created_at,
          shim_version_id: job?.shim_version_id ?? null,
          task_name: job?.task_name ?? null,
          client_id: job?.client_id ?? null,
          target_client_id: job?.target_client_id ?? null,
          result_json: job?.result_json ?? null,
        };
      });
    return makeResult(rows as unknown as T[]);
  }

  if (upper.includes("FROM PUBLIC.ARTIFACTS") && upper.includes("WHERE ARTIFACT_ID = $1 AND TENANT_ID = $2")) {
    const artifactId = String(params[0] ?? "");
    const tenantId = String(params[1] ?? "default");
    const art = state.artifacts.get(artifactId);
    if (!art || art.tenant_id !== tenantId) return makeResult([]);
    return makeResult([{ ...art, byte_size: String(art.byte_size) } as unknown as T]);
  }

  if (upper.includes("FROM PUBLIC.ARTIFACTS") && upper.includes("SOURCE_JOB_ID = ANY($2")) {
    const tenantId = String(params[0] ?? "default");
    const jobIds = new Set(asStringArray(params[1]));
    const rows = Array.from(state.artifacts.values())
      .filter((a) => a.tenant_id === tenantId && a.source_job_id && jobIds.has(a.source_job_id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((a) => ({
        ...a,
        byte_size: String(a.byte_size),
      }));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.includes("FROM PUBLIC.ARTIFACTS") && upper.includes("SOURCE_JOB_ID = $2")) {
    const tenantId = String(params[0] ?? "default");
    const jobId = String(params[1] ?? "");
    const rows = Array.from(state.artifacts.values())
      .filter((a) => a.tenant_id === tenantId && a.source_job_id === jobId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((a) => ({
        ...a,
        byte_size: String(a.byte_size),
      }));
    return makeResult(rows as unknown as T[]);
  }

  // ---- SCHEDULED RUN & ARTIFACT CLEANUP ----
  if (upper.startsWith("SELECT ARTIFACT_ID, S3_KEY, S3_BACKUP_KEY FROM PUBLIC.ARTIFACTS") && upper.includes("SOURCE_JOB_ID = ANY($2")) {
    const tenantId = String(params[0] ?? "default");
    const jobIds = new Set(asStringArray(params[1]));
    const cutoffMs = new Date(String(params[2] ?? "")).getTime();
    const rows = Array.from(state.artifacts.values())
      .filter(
        (a) =>
          a.tenant_id === tenantId &&
          ((a.source_job_id && jobIds.has(a.source_job_id)) || new Date(a.created_at).getTime() < cutoffMs),
      )
      .map((a) => ({ artifact_id: a.artifact_id, s3_key: a.s3_key, s3_backup_key: a.s3_backup_key }));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("DELETE FROM PUBLIC.ARTIFACT_BLOBS") && upper.includes("ARTIFACT_ID = ANY($2")) {
    const tenantId = String(params[0] ?? "default");
    const ids = new Set(asStringArray(params[1]));
    let removed = 0;
    for (const [k, b] of state.artifactBlobs.entries()) {
      if (b.tenant_id === tenantId && ids.has(b.artifact_id)) {
        state.artifactBlobs.delete(k);
        removed += 1;
      }
    }
    return makeResult([], removed);
  }

  if (upper.startsWith("DELETE FROM PUBLIC.ARTIFACTS") && upper.includes("ARTIFACT_ID = ANY($2")) {
    const tenantId = String(params[0] ?? "default");
    const ids = new Set(asStringArray(params[1]));
    let removed = 0;
    for (const [k, a] of state.artifacts.entries()) {
      if (a.tenant_id === tenantId && ids.has(a.artifact_id)) {
        state.artifacts.delete(k);
        removed += 1;
      }
    }
    return makeResult([], removed);
  }

  // ---- IDEMPOTENCY ----
  if (upper.startsWith("INSERT INTO PUBLIC.IDEMPOTENCY_RESPONSES")) {
    const tenantId = String(params[0] ?? "default");
    const key = String(params[1] ?? "");
    const k = `${tenantId}:${key}`;
    if (!state.idempotency.has(k)) {
      state.idempotency.set(k, {
        tenant_id: tenantId,
        idempotency_key: key,
        operation: String(params[2] ?? ""),
        request_hash: String(params[3] ?? ""),
        response_json: parseJsonParam(params[4]),
      });
    }
    return makeResult([], 1);
  }

  if (upper.includes("FROM PUBLIC.IDEMPOTENCY_RESPONSES")) {
    const tenantId = String(params[0] ?? "default");
    const key = String(params[1] ?? "");
    const hit = state.idempotency.get(`${tenantId}:${key}`);
    return makeResult(hit ? [{ response_json: hit.response_json } as unknown as T] : []);
  }

  // ---- PERMISSIONS & OAUTH ----
  if (upper.includes("FROM PUBLIC.SHIM_PERMISSIONS")) {
    const tenantId = String(params[0] ?? "default");
    const rows = Array.from(state.shimPermissions.values())
      .filter((r) => r.tenant_id === tenantId)
      .sort((a, b) => a.shim_name.localeCompare(b.shim_name));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.SHIM_PERMISSIONS")) {
    const tenantId = String(params[0] ?? "default");
    const shimName = String(params[1] ?? "");
    state.shimPermissions.set(`${tenantId}:${shimName}`, {
      tenant_id: tenantId,
      shim_name: shimName,
      access_class: String(params[2] ?? "protected"),
      min_role: String(params[3] ?? "member"),
      allow_anonymous: false,
      required_scopes: asStringArray(params[5]),
      notes: (params[6] as string | null) ?? null,
      updated_by: String(params[7] ?? "operator"),
      updated_at: nowIso,
    });
    return makeResult([], 1);
  }

  if (upper.includes("FROM PUBLIC.OAUTH_PRINCIPALS")) {
    const tenantId = String(params[0] ?? "default");
    const order: Record<string, number> = { sub: 1, email: 2, group: 3, default: 4 };
    const rows = Array.from(state.oauthPrincipals.values())
      .filter((r) => r.tenant_id === tenantId)
      .sort(
        (a, b) =>
          (order[a.match_type] ?? 9) - (order[b.match_type] ?? 9) ||
          a.match_value.localeCompare(b.match_value),
      );
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.OAUTH_PRINCIPALS")) {
    const principalId = String(params[0] ?? "");
    const tenantId = String(params[1] ?? "default");
    const matchType = String(params[2] ?? "group");
    const matchValue = String(params[3] ?? "*");
    const existing = Array.from(state.oauthPrincipals.values()).find(
      (p) => p.tenant_id === tenantId && p.match_type === matchType && p.match_value === matchValue,
    );
    const id = existing?.principal_id ?? principalId;
    state.oauthPrincipals.set(id, {
      principal_id: id,
      tenant_id: tenantId,
      match_type: matchType,
      match_value: matchValue,
      role: String(params[4] ?? "member"),
      can_upload: Boolean(params[5]),
      can_delegate: Boolean(params[6]),
      allowed_shims: asStringArray(params[7]),
      denied_shims: asStringArray(params[8]),
      allowed_scopes: asStringArray(params[9]),
      enabled: Boolean(params[10]),
      notes: (params[11] as string | null) ?? null,
      updated_by: String(params[12] ?? "operator"),
      updated_at: nowIso,
    });
    return makeResult([{ principal_id: id } as unknown as T], 1);
  }

  if (upper.startsWith("DELETE FROM PUBLIC.OAUTH_PRINCIPALS")) {
    const tenantId = String(params[0] ?? "default");
    const principalId = String(params[1] ?? "");
    const p = state.oauthPrincipals.get(principalId);
    if (p && p.tenant_id === tenantId) {
      state.oauthPrincipals.delete(principalId);
      return makeResult([], 1);
    }
    return makeResult([], 0);
  }

  if (upper.includes("FROM PUBLIC.OAUTH_CLIENTS")) {
    const tenantId = String(params[0] ?? "default");
    const rows = Array.from(state.oauthClients.values())
      .filter((c) => c.tenant_id === tenantId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.OAUTH_CLIENTS")) {
    const clientId = String(params[0] ?? "");
    const existing = state.oauthClients.get(clientId);
    const hasAlias = upper.includes("ALIAS");
    const aliasVal = hasAlias ? ((params[3] as string | null) ?? null) : null;
    const redirectParam = hasAlias ? params[4] : params[3];
    state.oauthClients.set(clientId, {
      client_id: clientId,
      tenant_id: String(params[1] ?? "default"),
      client_name: String(params[2] ?? "MCP Client"),
      alias: aliasVal ?? existing?.alias ?? null,
      redirect_uris: asStringArray(redirectParam),
      allowed_scopes: existing?.allowed_scopes ?? ["mcp:tools"],
      max_role: existing?.max_role ?? "admin",
      enabled: existing?.enabled ?? true,
      notes: existing?.notes ?? null,
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    });
    return makeResult([], 1);
  }

  if (upper.startsWith("UPDATE PUBLIC.OAUTH_CLIENTS")) {
    const tenantId = String(params[0] ?? "default");
    const clientId = String(params[1] ?? "");
    const c = state.oauthClients.get(clientId);
    if (c && c.tenant_id === tenantId) {
      c.enabled = Boolean(params[2]);
      c.max_role = String(params[3] ?? c.max_role);
      c.allowed_scopes = asStringArray(params[4]);
      c.notes = (params[5] as string | null) ?? null;
      c.updated_at = nowIso;
    }
    return makeResult([], c ? 1 : 0);
  }

  if (upper.startsWith("DELETE FROM PUBLIC.OAUTH_CLIENTS")) {
    const tenantId = String(params[0] ?? "default");
    const clientId = String(params[1] ?? "");
    const c = state.oauthClients.get(clientId);
    if (c && c.tenant_id === tenantId) {
      state.oauthClients.delete(clientId);
      return makeResult([], 1);
    }
    return makeResult([], 0);
  }

  if (upper.includes("FROM PUBLIC.OAUTH_SETTINGS")) {
    const tenantId = String(params[0] ?? "default");
    const row = state.oauthSettings.get(tenantId);
    return makeResult(row ? [row as unknown as T] : []);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.OAUTH_SETTINGS")) {
    const tenantId = String(params[0] ?? "default");
    state.oauthSettings.set(tenantId, {
      tenant_id: tenantId,
      allowed_redirect_origins: asStringArray(params[1]),
      scopes_supported: asStringArray(params[2]),
      access_token_ttl_sec: Number(params[3] ?? 86_400),
      refresh_token_ttl_sec: Number(params[4] ?? 2_592_000),
      updated_by: String(params[5] ?? "operator"),
      updated_at: nowIso,
    });
    return makeResult([], 1);
  }

  // ---- KB DOCUMENTS ----
  if (upper.startsWith("INSERT INTO PUBLIC.KB_DOCUMENTS")) {
    const docId = String(params[0] ?? "");
    const tenantId = String(params[1] ?? "default");
    const namespace = String(params[2] ?? "default");
    const slug = String(params[3] ?? "");
    const key = `${tenantId}:${namespace}:${slug}`;
    const existing = state.kbDocuments.get(key);
    const next: KbDocumentRow = {
      doc_id: existing?.doc_id ?? docId,
      tenant_id: tenantId,
      namespace,
      slug,
      title: String(params[4] ?? slug),
      content: String(params[5] ?? ""),
      tags: asStringArray(params[6]),
      metadata_json: parseJsonParam(params[7]),
      sha256: String(params[8] ?? ""),
      byte_size: Number(params[9] ?? 0),
      s3_backup_key: (params[10] as string | null) ?? null,
      version: existing ? existing.version + 1 : 1,
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    };
    state.kbDocuments.set(key, next);
    return makeResult([
      {
        doc_id: next.doc_id,
        version: next.version,
        created_at: next.created_at,
        updated_at: next.updated_at,
      } as unknown as T,
    ]);
  }

  if (upper.includes("FROM PUBLIC.KB_DOCUMENTS")) {
    const tenantId = String(params[0] ?? "default");
    if (upper.includes("AND SLUG = $3")) {
      const namespace = String(params[1] ?? "default");
      const slug = String(params[2] ?? "");
      const doc = state.kbDocuments.get(`${tenantId}:${namespace}:${slug}`);
      return makeResult(doc ? [doc as unknown as T] : []);
    }
    if (upper.includes("TS_RANK_CD")) {
      const q = String(params[1] ?? "").trim().toLowerCase();
      const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
      const nsMatch = upper.match(/AND NAMESPACE = \$(\d+)/);
      const nsFilter = nsMatch && nsMatch[1] ? String(params[Number(nsMatch[1]) - 1] ?? "") : null;
      const tagsMatch = upper.match(/AND TAGS && \$(\d+)/);
      const tagsFilter =
        tagsMatch && tagsMatch[1]
          ? new Set(asStringArray(params[Number(tagsMatch[1]) - 1]).map((t) => t.toLowerCase()))
          : null;
      const limit = Number(params[params.length - 1] ?? 5);

      const rows = Array.from(state.kbDocuments.values())
        .filter((d) => {
          if (d.tenant_id !== tenantId) return false;
          if (nsFilter !== null && d.namespace !== nsFilter) return false;
          if (tagsFilter && tagsFilter.size > 0 && !d.tags.some((t) => tagsFilter.has(t.toLowerCase()))) {
            return false;
          }
          const haystack = `${d.title} ${d.content}`.toLowerCase();
          if (q && haystack.includes(q)) return true;
          return tokens.length > 0 && tokens.every((tok) => haystack.includes(tok));
        })
        .map((d) => {
          const lowerTitle = d.title.toLowerCase();
          const lowerContent = d.content.toLowerCase();
          let score = 0.25;
          if (q && lowerTitle.includes(q)) score = 0.95;
          else if (q && lowerContent.includes(q)) score = 0.7;
          else if (tokens.length > 0) {
            const titleHits = tokens.filter((t) => lowerTitle.includes(t)).length;
            score = 0.4 + (titleHits / tokens.length) * 0.4;
          }
          return { ...d, score };
        })
        .sort((a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at))
        .slice(0, limit);
      return makeResult(rows as unknown as T[]);
    }
    const namespace = String(params[1] ?? "default");
    const tagMatch = upper.match(/AND \$(\d+) = ANY\(TAGS\)/);
    const tagFilter =
      tagMatch && tagMatch[1] ? String(params[Number(tagMatch[1]) - 1] ?? "").toLowerCase() : null;
    const limit = Number(params[params.length - 1] ?? 50);
    const rows = Array.from(state.kbDocuments.values())
      .filter(
        (d) =>
          d.tenant_id === tenantId &&
          d.namespace === namespace &&
          (!tagFilter || d.tags.some((t) => t.toLowerCase() === tagFilter)),
      )
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, limit);
    return makeResult(rows as unknown as T[]);
  }

  if (upper.startsWith("DELETE FROM PUBLIC.KB_DOCUMENTS")) {
    const tenantId = String(params[0] ?? "default");
    const namespace = String(params[1] ?? "default");
    const slug = String(params[2] ?? "");
    const key = `${tenantId}:${namespace}:${slug}`;
    const existing = state.kbDocuments.get(key);
    if (!existing) return makeResult([], 0);
    state.kbDocuments.delete(key);
    return makeResult([{ slug: existing.slug, s3_backup_key: existing.s3_backup_key } as unknown as T], 1);
  }

  if (upper.includes("SELECT COUNT(*)::TEXT AS CNT FROM PUBLIC.KB_DOCUMENTS")) {
    return makeResult([{ cnt: String(state.kbDocuments.size) } as unknown as T]);
  }


  // ---- WRITE-ONLY ENCRYPTED APP SECRETS ----
  if (upper.startsWith("INSERT INTO PUBLIC.APP_SECRETS")) {
    const tenantId = String(params[0] ?? "default");
    const secretName = String(params[1] ?? "");
    const key = `${tenantId}:${secretName}`;
    const existing = state.appSecrets.get(key);
    state.appSecrets.set(key, {
      tenant_id: tenantId,
      secret_name: secretName,
      ciphertext: String(params[2] ?? ""),
      iv: String(params[3] ?? ""),
      auth_tag: String(params[4] ?? ""),
      key_version: existing ? existing.key_version + 1 : 1,
      updated_by: String(params[5] ?? "operator"),
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    });
    return makeResult([], 1);
  }

  if (upper.includes("FROM PUBLIC.APP_SECRETS")) {
    const tenantId = String(params[0] ?? "default");
    if (upper.startsWith("DELETE FROM PUBLIC.APP_SECRETS")) {
      const secretName = String(params[1] ?? "");
      const existed = state.appSecrets.delete(`${tenantId}:${secretName}`);
      return makeResult([], existed ? 1 : 0);
    }
    const rows = Array.from(state.appSecrets.values())
      .filter((r) => r.tenant_id === tenantId)
      .sort((a, b) => a.secret_name.localeCompare(b.secret_name));
    return makeResult(rows as unknown as T[]);
  }

  // ---- DURABLE IoC RUNS ----
  if (upper.startsWith("INSERT INTO PUBLIC.IOC_RUNS")) {
    const runId = String(params[0] ?? "");
    const row: IocRunLocalRow = {
      run_id: runId,
      tenant_id: String(params[1] ?? "default"),
      client_id: String(params[2] ?? ""),
      job_id: String(params[3] ?? ""),
      shim_name: String(params[4] ?? ""),
      shim_version_id: String(params[5] ?? ""),
      task_name: String(params[6] ?? ""),
      namespace: String(params[7] ?? "demo"),
      ai_mode: params[8] === "api" ? "api" : "custom_ai",
      status: String(params[9] ?? "RUNNING") as IocRunLocalRow["status"],
      step_token: (params[10] as string | null) ?? null,
      resume_lease_until: null,
      input_json: parseJsonParam(params[11]),
      answers_json: [],
      ticket_json: parseNullableJsonParam(params[12]),
      response_json: parseNullableJsonParam(params[13]),
      processed_tokens: [],
      created_at: nowIso,
      updated_at: nowIso,
    };
    state.iocRuns.set(runId, row);
    return makeResult([], 1);
  }

  if (upper.includes("FROM PUBLIC.IOC_RUNS")) {
    const runId = String(params[0] ?? "");
    const tenantId = String(params[1] ?? "default");
    const row = state.iocRuns.get(runId);
    return makeResult(row && row.tenant_id === tenantId ? [{ ...row } as unknown as T] : []);
  }

  if (upper.startsWith("UPDATE PUBLIC.IOC_RUNS SET STATUS = $3")) {
    const row = state.iocRuns.get(String(params[0] ?? ""));
    if (!row || row.tenant_id !== String(params[1] ?? "default")) return makeResult([], 0);
    row.status = String(params[2] ?? row.status) as IocRunLocalRow["status"];
    row.step_token = (params[3] as string | null) ?? null;
    if (params[4] !== null && params[4] !== undefined) row.answers_json = parseStringArray(params[4]);
    row.ticket_json = parseNullableJsonParam(params[5]);
    row.response_json = parseNullableJsonParam(params[6]);
    if (params[7] !== null && params[7] !== undefined) row.processed_tokens = parseStringArray(params[7]);
    row.resume_lease_until = null;
    row.updated_at = nowIso;
    return makeResult([], 1);
  }

  if (upper.startsWith("UPDATE PUBLIC.IOC_RUNS SET ANSWERS_JSON = $3")) {
    const row = state.iocRuns.get(String(params[0] ?? ""));
    if (!row || row.tenant_id !== String(params[1] ?? "default")) return makeResult([], 0);
    row.answers_json = parseStringArray(params[2]);
    row.processed_tokens = parseStringArray(params[3]);
    row.status = "RUNNING";
    row.step_token = null;
    row.ticket_json = null;
    row.resume_lease_until = new Date(Date.now() + 55_000).toISOString();
    row.updated_at = nowIso;
    return makeResult([], 1);
  }

  if (upper.startsWith("UPDATE PUBLIC.IOC_RUNS SET RESUME_LEASE_UNTIL")) {
    const row = state.iocRuns.get(String(params[0] ?? ""));
    if (!row || row.tenant_id !== String(params[1] ?? "default")) return makeResult([], 0);
    row.resume_lease_until = new Date(Date.now() + 55_000).toISOString();
    row.updated_at = nowIso;
    return makeResult([], 1);
  }

  if (upper.startsWith("INSERT INTO PUBLIC.IOC_DELTAS")) {
    const runId = String(params[0] ?? "");
    const deltas = state.iocDeltas.get(runId) ?? [];
    const isParameterizedEvent = upper.includes("$3, $4::JSONB");
    const row = {
      run_id: runId,
      seq: deltas.length + 1,
      step_token: (params[1] as string | null) ?? null,
      event_type: isParameterizedEvent ? String(params[2]) : "ai_submit",
      payload: parseJsonParam(isParameterizedEvent ? params[3] : params[2]),
      created_at: nowIso,
    };
    deltas.push(row);
    state.iocDeltas.set(runId, deltas);
    return makeResult([], 1);
  }

  return makeResult([]);
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch { return []; }
  }
  return [];
}

function parseNullableJsonParam(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined || value === "null") return null;
  return parseJsonParam(value);
}

export function createMemoryPoolClient(): PoolClient {
  const client = {
    query: (sql: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      if (typeof sql === "string") {
        return executeMemoryQuery(sql, values ?? []);
      }
      return executeMemoryQuery(sql.text, sql.values ?? []);
    },
    release: () => undefined,
  };
  return client as unknown as PoolClient;
}

export const resetMemoryStoreForTests = resetMemoryStoreStateForTests;
