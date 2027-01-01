// src/core/secrets-store.ts
// Write-only, admin-managed encrypted secrets stored in Postgres (public.app_secrets)
// using AES-256-GCM. Plaintext values are NEVER returned to UI, clients, or logs.
import crypto from "node:crypto";
import { pool } from "@/aws/db";
import { logInfo, logWarn } from "@/core/logger";

export const APP_SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

// Platform-internal secrets that must NEVER be overwritten via the DB UI store.
const PROTECTED_PLATFORM_SECRETS = new Set([
  "DATABASE_URL",
  "AMPLIFY_DATABASE_URL",
  "DB_CONNECTION_STRING",
  "PGPASSWORD",
  "SECRET_ENCRYPTION_KEY",
  "MCP_OAUTH_SECRET",
  "MCP_BEARER_TOKEN",
  "OPERATOR_AUTH_PASSWORD",
  "OPERATOR_SESSION_SECRET",
  "SESSION_SECRET",
  "NEXTAUTH_SECRET",
  "COGNITO_CLIENT_SECRET",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
]);

import {
  MANAGED_SECRET_DEFINITIONS,
  type AppSecretStatus,
  type ManagedSecretDefinition,
} from "@/core/secrets-catalog";
export { MANAGED_SECRET_DEFINITIONS, type AppSecretStatus, type ManagedSecretDefinition };

interface EncryptedSecretBlob {
  ciphertext: string;
  iv: string;
  auth_tag: string;
}

interface AppSecretRow {
  secret_name: string;
  ciphertext: string;
  iv: string;
  auth_tag: string;
  updated_by: string | null;
  updated_at: string | Date | null;
}

const CACHE_TTL_MS = 30_000;
const secretCache = new Map<string, { values: Map<string, string>; loadedAt: number }>();
const inflightHydrations = new Map<string, Promise<void>>();

function deriveMasterKey(): Buffer {
  const raw =
    process.env.SECRET_ENCRYPTION_KEY?.trim() ||
    process.env.MCP_OAUTH_SECRET?.trim() ||
    process.env.OPERATOR_SESSION_SECRET?.trim() ||
    process.env.OPERATOR_AUTH_PASSWORD?.trim();
  if (!raw) {
    throw new Error(
      "Secret encryption key unavailable. Configure SECRET_ENCRYPTION_KEY or MCP_OAUTH_SECRET on the server.",
    );
  }
  return crypto
    .createHash("sha256")
    .update(`shimshimma:app_secrets:v1:${raw}`, "utf-8")
    .digest();
}

export function isManageableSecretName(name: string): { ok: boolean; reason?: string } {
  const clean = name.trim();
  if (!APP_SECRET_NAME_RE.test(clean)) {
    return {
      ok: false,
      reason: "Secret name must be UPPER_SNAKE_CASE (2–64 chars, starting with A–Z).",
    };
  }
  if (PROTECTED_PLATFORM_SECRETS.has(clean)) {
    return {
      ok: false,
      reason: `'${clean}' is a platform-internal secret and can only be managed via server environment variables.`,
    };
  }
  return { ok: true };
}

export function encryptSecretValue(plaintext: string, aad?: string): EncryptedSecretBlob {
  const key = deriveMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) {
    cipher.setAAD(Buffer.from(aad, "utf-8"));
  }
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    auth_tag: authTag.toString("base64"),
  };
}

export function decryptSecretValue(blob: EncryptedSecretBlob, aad?: string): string {
  const key = deriveMasterKey();
  const iv = Buffer.from(blob.iv, "base64");
  const authTag = Buffer.from(blob.auth_tag, "base64");
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("Invalid encrypted secret envelope.");
  }
  const ciphertext = Buffer.from(blob.ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  if (aad) {
    decipher.setAAD(Buffer.from(aad, "utf-8"));
  }
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf-8");
}

export function invalidateAppSecretsCache(tenantId = "default"): void {
  secretCache.delete(tenantId);
}

export async function hydrateAppSecretsCache(
  tenantId = "default",
  opts?: { force?: boolean },
): Promise<void> {
  const existing = secretCache.get(tenantId);
  if (!opts?.force && existing && Date.now() - existing.loadedAt < CACHE_TTL_MS) {
    return;
  }
  const inflight = inflightHydrations.get(tenantId);
  if (!opts?.force && inflight) {
    return inflight;
  }
  const task = (async () => {
    try {
      const res = await pool.query<AppSecretRow>(
        `SELECT secret_name, ciphertext, iv, auth_tag, updated_by, updated_at
         FROM public.app_secrets
         WHERE tenant_id = $1`,
        [tenantId],
      );
      const values = new Map<string, string>();
      for (const row of res.rows) {
        const blob = { ciphertext: row.ciphertext, iv: row.iv, auth_tag: row.auth_tag };
        try {
          const aad = `${tenantId}:${row.secret_name}`;
          let plain: string;
          try {
            plain = decryptSecretValue(blob, aad);
          } catch {
            plain = decryptSecretValue(blob);
          }
          if (plain.trim()) {
            values.set(row.secret_name, plain.trim());
          }
        } catch (err) {
          logWarn("secrets.decrypt_failed", {
            component: "secrets-store",
            secret_name: row.secret_name,
            error: err instanceof Error ? err.message : "decrypt_error",
          });
        }
      }
      secretCache.set(tenantId, { values, loadedAt: Date.now() });
    } catch {
      // Table may not exist yet prior to migration or during static build.
    } finally {
      inflightHydrations.delete(tenantId);
    }
  })();
  inflightHydrations.set(tenantId, task);
  return task;
}

/**
 * Synchronous lookup for server runtime engines (checks hydrated DB cache first,
 * then falls back to process.env). Never expose return value to UI or logs.
 */
export function getResolvedSecretSync(name: string, tenantId = "default"): string {
  const clean = name.trim();
  if (!clean) return "";
  const cached = secretCache.get(tenantId)?.values.get(clean);
  if (cached && cached.trim()) return cached.trim();
  return process.env[clean]?.trim() ?? "";
}

export async function resolveSecretValue(name: string, tenantId = "default"): Promise<string> {
  await hydrateAppSecretsCache(tenantId);
  return getResolvedSecretSync(name, tenantId);
}

export async function setAppSecret(args: {
  name: string;
  value: string;
  updatedBy?: string;
  tenantId?: string;
}): Promise<AppSecretStatus> {
  const tenantId = args.tenantId ?? "default";
  const cleanName = args.name.trim().toUpperCase();
  const check = isManageableSecretName(cleanName);
  if (!check.ok) {
    throw new Error(check.reason ?? "Invalid secret name.");
  }
  const cleanValue = args.value.trim();
  if (!cleanValue) {
    throw new Error("Secret value cannot be empty.");
  }
  if (cleanValue.length > 16_384) {
    throw new Error("Secret value exceeds 16 KB limit.");
  }
  const blob = encryptSecretValue(cleanValue, `${tenantId}:${cleanName}`);
  const updatedBy = (args.updatedBy ?? "operator").trim().slice(0, 120) || "operator";
  const nowIso = new Date().toISOString();

  await pool.query(
    `INSERT INTO public.app_secrets
       (tenant_id, secret_name, ciphertext, iv, auth_tag, key_version, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, 1, $6, now())
     ON CONFLICT (tenant_id, secret_name)
     DO UPDATE SET
       ciphertext = EXCLUDED.ciphertext,
       iv = EXCLUDED.iv,
       auth_tag = EXCLUDED.auth_tag,
       key_version = public.app_secrets.key_version + 1,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [tenantId, cleanName, blob.ciphertext, blob.iv, blob.auth_tag, updatedBy],
  );

  // Immediately update in-memory cache
  const entry = secretCache.get(tenantId) ?? { values: new Map<string, string>(), loadedAt: Date.now() };
  entry.values.set(cleanName, cleanValue);
  entry.loadedAt = Date.now();
  secretCache.set(tenantId, entry);

  logInfo("admin.secret.saved", {
    component: "secrets-store",
    secret_name: cleanName,
    updated_by: updatedBy,
  });

  return {
    name: cleanName,
    configured: true,
    source: "database",
    updated_at: nowIso,
    updated_by: updatedBy,
  };
}

export async function deleteAppSecret(args: {
  name: string;
  updatedBy?: string;
  tenantId?: string;
}): Promise<AppSecretStatus> {
  const tenantId = args.tenantId ?? "default";
  const cleanName = args.name.trim().toUpperCase();
  const check = isManageableSecretName(cleanName);
  if (!check.ok) {
    throw new Error(check.reason ?? "Invalid secret name.");
  }

  await pool.query(
    `DELETE FROM public.app_secrets WHERE tenant_id = $1 AND secret_name = $2`,
    [tenantId, cleanName],
  );
  secretCache.get(tenantId)?.values.delete(cleanName);

  logInfo("admin.secret.deleted", {
    component: "secrets-store",
    secret_name: cleanName,
    updated_by: args.updatedBy ?? "operator",
  });

  const envPresent = Boolean(process.env[cleanName]?.trim());
  return {
    name: cleanName,
    configured: envPresent,
    source: envPresent ? "env" : "missing",
    updated_at: null,
    updated_by: null,
  };
}

/**
 * Write-only status listing: returns ONLY whether each secret is configured,
 * where it comes from ('database' | 'env' | 'missing'), and audit timestamps.
 * Plaintext values are NEVER queried or returned.
 */
export async function listAppSecretStatuses(args?: {
  extraNames?: string[];
  tenantId?: string;
}): Promise<AppSecretStatus[]> {
  const tenantId = args?.tenantId ?? "default";
  const dbRows = new Map<string, { updated_at: string | null; updated_by: string | null }>();
  try {
    const res = await pool.query<{
      secret_name: string;
      updated_by: string | null;
      updated_at: string | Date | null;
    }>(
      `SELECT secret_name, updated_by, updated_at
       FROM public.app_secrets
       WHERE tenant_id = $1
       ORDER BY secret_name ASC`,
      [tenantId],
    );
    for (const row of res.rows) {
      const updatedAt =
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : typeof row.updated_at === "string"
            ? row.updated_at
            : null;
      dbRows.set(row.secret_name, {
        updated_at: updatedAt,
        updated_by: row.updated_by ?? null,
      });
    }
  } catch {
    // Graceful fallback before migration is applied
  }

  const orderedNames = new Set<string>();
  for (const def of MANAGED_SECRET_DEFINITIONS) orderedNames.add(def.name);
  for (const extra of args?.extraNames ?? []) {
    const clean = extra.trim().toUpperCase();
    if (clean && isManageableSecretName(clean).ok) orderedNames.add(clean);
  }
  for (const dbName of dbRows.keys()) orderedNames.add(dbName);

  const statuses: AppSecretStatus[] = [];
  for (const name of orderedNames) {
    const dbMeta = dbRows.get(name);
    if (dbMeta) {
      statuses.push({
        name,
        configured: true,
        source: "database",
        updated_at: dbMeta.updated_at,
        updated_by: dbMeta.updated_by,
      });
    } else if (process.env[name]?.trim()) {
      statuses.push({
        name,
        configured: true,
        source: "env",
        updated_at: null,
        updated_by: null,
      });
    } else {
      statuses.push({
        name,
        configured: false,
        source: "missing",
        updated_at: null,
        updated_by: null,
      });
    }
  }
  return statuses;
}
