import { getResolvedSecretSync } from "@/core/secrets-store";
// lib/shim-hash.ts
// Pure canonical hashing, diffing, and Amplify secret-audit helpers for shims.
// Kept dependency-free (only Node crypto) so lifecycle and runtime modules can
// import it with zero circular dependencies.
import crypto from "node:crypto";

export interface ShimTaskShape {
  name: string;
  description?: string;
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
}

export interface ShimManifestLike {
  name?: string;
  version?: string;
  runtime?: string;
  ai_policy?: string;
  cost_class?: string;
  approval_rule?: string;
  description?: string;
  network?: string[];
  secrets?: string[];
  client_protocol?: Record<string, unknown>;
  tasks?: ShimTaskShape[];
}

export interface ShimDiff {
  manifest_changed: boolean;
  code_changed: boolean;
  entrypoint_changed: boolean;
  tasks_added: string[];
  tasks_removed: string[];
  tasks_modified: string[];
  secrets_added: string[];
  secrets_removed: string[];
  network_added: string[];
  network_removed: string[];
  dependencies_changed: boolean;
  summary: string;
}

export interface SecretsAudit {
  declared: string[];
  configured_in_amplify: string[];
  missing_in_amplify: string[];
  setup_commands: string[];
  note?: string;
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function computeShimContentSha256(args: {
  manifest: Record<string, unknown> | ShimManifestLike;
  entrypoint?: string | null;
  sourceCode?: string | null;
}): string {
  const payload = canonicalJson({
    manifest: args.manifest ?? {},
    entrypoint: args.entrypoint ?? null,
    sourceCode: args.sourceCode ?? null,
  });
  return `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`;
}

export function computeShimDiff(
  prev: { manifest: ShimManifestLike; entrypoint?: string | null; sourceCode?: string | null } | null,
  next: { manifest: ShimManifestLike; entrypoint?: string | null; sourceCode?: string | null },
): ShimDiff {
  const nextTasks = Array.isArray(next.manifest?.tasks) ? next.manifest.tasks : [];
  const nextSecrets = Array.isArray(next.manifest?.secrets) ? next.manifest.secrets : [];
  const nextNetwork = Array.isArray(next.manifest?.network) ? next.manifest.network : [];

  if (!prev) {
    return {
      manifest_changed: true,
      code_changed: Boolean(next.sourceCode),
      entrypoint_changed: Boolean(next.entrypoint),
      tasks_added: nextTasks.map((t) => t.name),
      tasks_removed: [],
      tasks_modified: [],
      secrets_added: [...nextSecrets],
      secrets_removed: [],
      network_added: [...nextNetwork],
      network_removed: [],
      dependencies_changed: false,
      summary: `Initial publish (${nextTasks.length} task${nextTasks.length === 1 ? "" : "s"})`,
    };
  }

  const prevTasks = Array.isArray(prev.manifest?.tasks) ? prev.manifest.tasks : [];
  const prevTaskMap = new Map(prevTasks.map((t) => [t.name, canonicalJson(t)]));
  const nextTaskMap = new Map(nextTasks.map((t) => [t.name, canonicalJson(t)]));

  const tasks_added = Array.from(nextTaskMap.keys()).filter((k) => !prevTaskMap.has(k));
  const tasks_removed = Array.from(prevTaskMap.keys()).filter((k) => !nextTaskMap.has(k));
  const tasks_modified = Array.from(nextTaskMap.keys()).filter(
    (k) => prevTaskMap.has(k) && prevTaskMap.get(k) !== nextTaskMap.get(k),
  );

  const prevSecrets = new Set(Array.isArray(prev.manifest?.secrets) ? prev.manifest.secrets : []);
  const nextSecretsSet = new Set(nextSecrets);
  const secrets_added = Array.from(nextSecretsSet).filter((s) => !prevSecrets.has(s));
  const secrets_removed = Array.from(prevSecrets).filter((s) => !nextSecretsSet.has(s));

  const prevNetwork = new Set(Array.isArray(prev.manifest?.network) ? prev.manifest.network : []);
  const nextNetworkSet = new Set(nextNetwork);
  const network_added = Array.from(nextNetworkSet).filter((n) => !prevNetwork.has(n));
  const network_removed = Array.from(prevNetwork).filter((n) => !nextNetworkSet.has(n));

  const manifest_changed = canonicalJson(prev.manifest ?? {}) !== canonicalJson(next.manifest ?? {});
  const code_changed = (prev.sourceCode ?? null) !== (next.sourceCode ?? null);
  const entrypoint_changed = (prev.entrypoint ?? null) !== (next.entrypoint ?? null);

  const prevPackages = Array.isArray((prev.manifest as Record<string, unknown>)?.packages)
    ? [...((prev.manifest as Record<string, unknown>).packages as string[])].sort()
    : [];
  const nextPackages = Array.isArray((next.manifest as Record<string, unknown>)?.packages)
    ? [...((next.manifest as Record<string, unknown>).packages as string[])].sort()
    : [];
  const dependencies_changed = canonicalJson(prevPackages) !== canonicalJson(nextPackages);
  const prevVersion = String(prev.manifest?.version ?? "").trim();
  const nextVersion = String(next.manifest?.version ?? "").trim();
  const version_changed = Boolean(prevVersion && nextVersion && prevVersion !== nextVersion);

  const parts: string[] = [];
  if (version_changed) parts.push(`version(${prevVersion}->${nextVersion})`);
  if (code_changed) parts.push("code updated");
  if (entrypoint_changed) parts.push("entrypoint changed");
  if (tasks_added.length) parts.push(`+${tasks_added.length} task(s)`);
  if (tasks_removed.length) parts.push(`-${tasks_removed.length} task(s)`);
  if (tasks_modified.length) parts.push(`~${tasks_modified.length} task(s)`);
  if (secrets_added.length) parts.push(`+secret(${secrets_added.join(",")})`);
  if (secrets_removed.length) parts.push(`-secret(${secrets_removed.join(",")})`);
  if (network_added.length) parts.push(`+network(${network_added.length})`);
  if (network_removed.length) parts.push(`-network(${network_removed.length})`);
  if (dependencies_changed) parts.push("deps changed");
  if (manifest_changed && parts.length === 0) parts.push("manifest metadata updated");

  return {
    manifest_changed,
    code_changed,
    entrypoint_changed,
    tasks_added,
    tasks_removed,
    tasks_modified,
    secrets_added,
    secrets_removed,
    network_added,
    network_removed,
    dependencies_changed,
    summary: parts.length > 0 ? parts.join(", ") : "No changes detected",
  };
}

export function buildSecretsAudit(manifest: ShimManifestLike): SecretsAudit {
  const declared = Array.isArray(manifest?.secrets) ? manifest.secrets : [];
  const configured = declared.filter((name) => Boolean(getResolvedSecretSync(name)));
  const missing = declared.filter((name) => !getResolvedSecretSync(name));
  const setupCommands = missing.flatMap((name) => [
    `aws amplifygen3 var set ${name} --secret -e preview`,
    `aws amplifygen3 var set ${name} --secret -e production`,
  ]);
  return {
    declared,
    configured_in_amplify: configured,
    missing_in_amplify: missing,
    setup_commands: setupCommands,
    ...(missing.length > 0
      ? {
          note: "Set missing secrets in Amplify Gen 3 via stdin/prompt (never commit them), then redeploy the environment.",
        }
      : {}),
  };
}
