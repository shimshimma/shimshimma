// lib/shim-readiness.ts
// First-run readiness verification engine for all ShimShimma shims (built-in
// aws_bridge registry shims, delegate client_shim, and dynamic JS/MJS shims).
import { buildAmplifyVarCommand } from "@/core/app-config";
import { logInfo, logWarn } from "@/core/logger";
import { pool } from "@/aws/db";
import {
  isJsShimEntrypoint,
  runJsShimInAmplify,
  runJsShimReadyCheck,
  validateShimNetworkPolicy,
  validateShimSecretsPolicy,
} from "@/runtime/js-runner";
import { hydrateAppSecretsCache } from "@/core/secrets-store";
import { buildSecretsAudit, type ShimManifestLike } from "@/runtime/hash";
import { isPythonShimEntrypoint, runPythonShimReadyHook, validatePythonPackages } from "@/runtime/python-runner";
import { getBuiltInShim, listBuiltInShimNames } from "@/runtime/registry";
import type { ShimQuarantineInfo } from "@/runtime/types";

export type ShimReadinessState =
  | "ready"
  | "needs_secrets"
  | "quarantined"
  | "failed"
  | "unsupported_runtime"
  | "unverified";

export interface ShimReadinessCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ShimReadinessReport {
  shim_version_id: string;
  ready: boolean;
  state: ShimReadinessState;
  summary: string;
  checked_at: string;
  duration_ms: number;
  checks: ShimReadinessCheck[];
  missing_secrets: string[];
  setup_commands: string[];
  quarantine?: ShimQuarantineInfo;
}

interface ReadinessManifest extends ShimManifestLike {
  readiness?: {
    strategy?: string;
    smoke_task?: string;
    smoke_params?: Record<string, unknown>;
    notes?: string;
  };
}

export async function evaluateShimReadiness(args: {
  await hydrateAppSecretsCache(args.tenantId ?? 'default');
  shimVersionId: string;
  shimName: string;
  manifest: Record<string, unknown> & ReadinessManifest;
  entrypoint?: string | null;
  sourceCode?: string | null;
  tenantId?: string;
  liveQuotaCheck?: boolean;
}): Promise<ShimReadinessReport> {
  const started = Date.now();
  const checkedAt = new Date().toISOString();
  const tenantId = args.tenantId ?? "default";
  const runtime = String(args.manifest.runtime ?? "amplify_js");
  const checks: ShimReadinessCheck[] = [];
  const audit = buildSecretsAudit(args.manifest);

  const finalize = (
    state: ShimReadinessState,
    summary: string,
    extraMissing: string[] = [],
  ): ShimReadinessReport => {
    const missing = Array.from(new Set([...audit.missing_in_amplify, ...extraMissing]));
    const setupCommands = missing.flatMap((name) => [
      buildAmplifyVarCommand(name, { secret: true, env: "preview" }),
      buildAmplifyVarCommand(name, { secret: true, env: "production" }),
    ]);
    const duration_ms = Math.max(0, Date.now() - started);
    if (state === "ready") {
      logInfo("shim.readiness.evaluated", {
        component: "shim.readiness",
        shim: args.shimVersionId,
        runtime,
        status: state,
        duration_ms,
        checks: checks.length,
      });
    } else {
      logWarn("shim.readiness.evaluated", {
        component: "shim.readiness",
        shim: args.shimVersionId,
        runtime,
        status: state,
        duration_ms,
        missing_secrets: missing,
        summary: summary.slice(0, 160),
      });
    }
    return {
      shim_version_id: args.shimVersionId,
      ready: state === "ready",
      state,
      summary: summary.slice(0, 280),
      checked_at: checkedAt,
      duration_ms,
      checks,
      missing_secrets: missing,
      setup_commands: setupCommands,
    };
  };

  // 1. Built-in aws_bridge shims (dispatched via authoritative registry)
  if (runtime === "aws_bridge") {
    const builtin = getBuiltInShim(args.shimName);
    if (!builtin) {
      const supported = listBuiltInShimNames().join(", ");
      checks.push({
        name: "aws_bridge_dispatch",
        ok: false,
        detail: `No built-in handler registered for '${args.shimName}'. Active built-ins: ${supported}.`,
      });
      return finalize(
        "unsupported_runtime",
        `Built-in shim '${args.shimName}' is not registered (removed or unsupported).`,
      );
    }
    try {
      const probe = await builtin.probeReadiness({
        tenantId,
        manifest: args.manifest,
        liveQuotaCheck: args.liveQuotaCheck,
      });
      checks.push(...probe.checks);
      return finalize(probe.state, probe.summary, probe.extraMissingSecrets ?? []);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      checks.push({ name: "aws_bridge_probe", ok: false, detail: msg });
      return finalize("failed", `Readiness probe failed for '${args.shimName}': ${msg}`);
    }
  }

  // 2. Client delegation shim
  if (runtime === "client_shim") {
    const hasProtocol = Boolean(
      args.manifest.client_protocol &&
        typeof args.manifest.client_protocol === "object" &&
        !Array.isArray(args.manifest.client_protocol),
    );
    checks.push({
      name: "client_protocol",
      ok: hasProtocol,
      detail: hasProtocol
        ? "Self-describing client_protocol present."
        : "Missing manifest.client_protocol descriptor.",
    });
    let clientCount = 0;
    try {
      const res = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.client_profiles WHERE tenant_id = $1`,
        [tenantId],
      );
      clientCount = Number(res.rows[0]?.cnt ?? "0");
      checks.push({
        name: "registered_clients",
        ok: true,
        detail: `${clientCount} registered client(s).`,
      });
    } catch (err) {
      checks.push({
        name: "registered_clients",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    return hasProtocol
      ? finalize("ready", `Delegation shim ready (${clientCount} registered client(s)).`)
      : finalize("failed", "Missing client_protocol metadata on client_shim.");
  }

  // 3. Dynamic Python virtualenv shims (python_venv / .py)
  if (runtime === "python_venv" || isPythonShimEntrypoint(args.entrypoint)) {
    if (!isPythonShimEntrypoint(args.entrypoint)) {
      checks.push({
        name: "runtime_entrypoint",
        ok: false,
        detail: `Python shim entrypoint '${args.entrypoint ?? "unknown"}' must be a plain .py filename.`,
      });
      return finalize("failed", `Invalid Python entrypoint '${args.entrypoint ?? "none"}'.`);
    }
    checks.push({
      name: "runtime_entrypoint",
      ok: true,
      detail: `Valid Python entrypoint '${args.entrypoint}'.`,
    });
    if (!args.sourceCode || !args.sourceCode.trim()) {
      checks.push({ name: "source_code", ok: false, detail: "Bundle source_code is empty." });
      return finalize("failed", "Python shim bundle has empty source_code.");
    }
    const pkgCheck = validatePythonPackages((args.manifest as Record<string, unknown>).packages);
    checks.push({
      name: "python_packages",
      ok: pkgCheck.valid,
      detail: pkgCheck.valid
        ? `${pkgCheck.packages.length} package(s) validated.`
        : `Disallowed package specifier(s): ${pkgCheck.invalid.join(", ")}`,
    });
    if (!pkgCheck.valid) {
      return finalize("failed", "Python shim declares disallowed package specifiers.");
    }
    const secPolicyPy = validateShimSecretsPolicy(args.manifest.secrets);
    if (!secPolicyPy.valid) {
      return finalize("failed", "Shim manifest declares disallowed or invalid secret names.");
    }
    if (audit.missing_in_amplify.length > 0) {
      checks.push({
        name: "secrets",
        ok: false,
        detail: `Missing secret(s): ${audit.missing_in_amplify.join(", ")}`,
      });
      return finalize("needs_secrets", `Missing secret(s): ${audit.missing_in_amplify.join(", ")}`);
    }
    try {
      const pyReady = await runPythonShimReadyHook({
        shimVersionId: args.shimVersionId,
        sourceCode: args.sourceCode,
        entrypoint: args.entrypoint ?? "main.py",
        manifest: args.manifest as Record<string, unknown>,
      });
      for (const c of pyReady.checks) checks.push(c);
      return finalize(pyReady.ready ? "ready" : "failed", pyReady.summary);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      checks.push({ name: "python_ready_hook", ok: false, detail: msg });
      return finalize("failed", `Python ready() failed: ${msg}`);
    }
  }

  // 4. Dynamic JS shims (amplify_js)
  if (!isJsShimEntrypoint(args.entrypoint)) {
    checks.push({
      name: "runtime_entrypoint",
      ok: false,
      detail: `Entrypoint '${args.entrypoint ?? "unknown"}' must be .js, .mjs, or .py.`,
    });
    return finalize(
      "unsupported_runtime",
      `Unsupported entrypoint '${args.entrypoint ?? "none"}' — use .js/.mjs for amplify_js or .py for python_venv.`,
    );
  }
  checks.push({
    name: "runtime_entrypoint",
    ok: true,
    detail: `Valid JS entrypoint '${args.entrypoint}'.`,
  });

  if (!args.sourceCode || !args.sourceCode.trim()) {
    checks.push({ name: "source_code", ok: false, detail: "Bundle source_code is empty." });
    return finalize("failed", "Dynamic JS shim bundle has empty source_code.");
  }

  // Policy checks
  const secPolicy = validateShimSecretsPolicy(args.manifest.secrets);
  checks.push({
    name: "secrets_policy",
    ok: secPolicy.valid,
    detail: secPolicy.valid
      ? `${audit.declared.length} declared secret(s) allowed.`
      : `Disallowed/invalid secret(s): ${[...secPolicy.deniedSecrets, ...secPolicy.invalidNames].join(", ")}`,
  });
  if (!secPolicy.valid) {
    return finalize("failed", "Shim manifest declares disallowed or invalid secret names.");
  }

  const netPolicy = validateShimNetworkPolicy(args.manifest.network);
  checks.push({
    name: "network_policy",
    ok: netPolicy.valid,
    detail: netPolicy.valid
      ? `${Array.isArray(args.manifest.network) ? args.manifest.network.length : 0} network host(s) allowed.`
      : `Blocked/invalid network host(s): ${[...netPolicy.blockedHosts, ...netPolicy.invalidEntries].join(", ")}`,
  });
  if (!netPolicy.valid) {
    return finalize("failed", "Shim manifest declares blocked or invalid network hosts.");
  }

  // Non-blocking observability hint encouraging structured ctx.logger usage.
  const hasStructuredLogger = /\bctx\s*\?\.\s*logger\b|\bctx\.logger\./.test(args.sourceCode);
  const hasBasicLogging =
    /\bctx\s*\?\.\s*log\b|\bctx\.log\b|\bconsole\.(log|info|warn|error|debug|trace)\b/.test(
      args.sourceCode,
    );
  checks.push({
    name: "logging_observability",
    ok: true,
    detail: hasStructuredLogger
      ? "Uses structured multi-level ctx.logger.* (forwarded to run logs & CloudWatch)."
      : hasBasicLogging
        ? "Uses basic logging. Tip: upgrade to ctx.logger.debug/info/warn/error(msg, fields) for structured CloudWatch log levels."
        : "No logging calls detected. Tip: add ctx.logger.info/warn/error(msg, { ... }) in ready(ctx) and run(input, ctx) for run logs and CloudWatch observability.",
  });

  // Compile + execute optional ready(ctx) hook inside node:vm
  const readyRes = await runJsShimReadyCheck({
    shimVersionId: args.shimVersionId,
    sourceCode: args.sourceCode,
    entrypoint: args.entrypoint!,
    manifest: args.manifest,
    timeoutMs: 5_000,
  });

  checks.push({
    name: "js_compile",
    ok: readyRes.compiled && readyRes.hasRunExport,
    detail:
      readyRes.compiled && readyRes.hasRunExport
        ? "Compiled in node:vm with run(input, ctx) export."
        : readyRes.error ?? "Failed to compile JS shim.",
  });
  if (!readyRes.compiled || !readyRes.hasRunExport) {
    return finalize("failed", readyRes.error ?? "JS shim failed compile check.");
  }

  if (readyRes.hasReadyHook) {
    checks.push({
      name: "ready_hook",
      ok: readyRes.readyHookPassed,
      detail: readyRes.readySummary ?? (readyRes.readyHookPassed ? "Passed." : "Failed."),
    });
    for (const c of readyRes.readyChecks) {
      checks.push({ name: `ready:${c.name}`, ok: c.ok, detail: c.detail });
    }
    if (!readyRes.readyHookPassed) {
      return audit.missing_in_amplify.length > 0
        ? finalize(
            "needs_secrets",
            `ready(ctx) failed (missing Amplify secrets: ${audit.missing_in_amplify.join(", ")}).`,
          )
        : finalize("failed", readyRes.error ?? readyRes.readySummary ?? "ready(ctx) returned not ready.");
    }
  } else {
    checks.push({
      name: "ready_hook",
      ok: true,
      detail: "No ready(ctx) hook declared (recommended for first-run checks).",
    });
  }

  if (audit.missing_in_amplify.length > 0) {
    checks.push({
      name: "amplify_secrets",
      ok: false,
      detail: `Missing in Amplify: ${audit.missing_in_amplify.join(", ")}`,
    });
    return finalize(
      "needs_secrets",
      `Missing Amplify secret(s): ${audit.missing_in_amplify.join(", ")}`,
    );
  }

  // Optional smoke task check when explicitly declared in manifest.readiness
  const smokeTask = args.manifest.readiness?.smoke_task?.trim();
  if (smokeTask) {
    const smokeParams =
      args.manifest.readiness?.smoke_params &&
      typeof args.manifest.readiness.smoke_params === "object" &&
      !Array.isArray(args.manifest.readiness.smoke_params)
        ? args.manifest.readiness.smoke_params
        : {};
    const smokeRes = await runJsShimInAmplify({
      shimVersionId: args.shimVersionId,
      sourceCode: args.sourceCode,
      entrypoint: args.entrypoint!,
      manifest: args.manifest,
      task: smokeTask,
      params: smokeParams,
      timeoutMs: 5_000,
    });
    const ok = smokeRes.status === "succeeded";
    checks.push({
      name: `smoke_task:${smokeTask}`,
      ok,
      detail: smokeRes.summary,
    });
    if (!ok) {
      return finalize("failed", `Smoke task '${smokeTask}' failed: ${smokeRes.summary}`);
    }
  }

  return finalize(
    "ready",
    readyRes.hasReadyHook
      ? readyRes.readySummary ?? "Compiled and ready(ctx) passed."
      : "Compiled and ready to execute in Amplify.",
  );
}

export async function persistShimReadiness(
  tenantId: string,
  shimVersionId: string,
  report: ShimReadinessReport,
  opts?: { clearExpiredTiers?: boolean; clearAllQuarantines?: boolean },
): Promise<void> {
  let finalReport: ShimReadinessReport = report;
  if (opts?.clearAllQuarantines && finalReport.quarantine) {
    finalReport = { ...finalReport, quarantine: undefined };
  }

  await pool.query(
    `UPDATE public.shim_versions
     SET readiness_status = $3,
         readiness_report_json = $4::jsonb,
         readiness_checked_at = now()
     WHERE tenant_id = $1 AND shim_version_id = $2`,
    [tenantId, shimVersionId, finalReport.state, JSON.stringify(finalReport)],
  );

  const bundleProvisionStatus =
    finalReport.state === "unsupported_runtime"
      ? "unsupported_runtime"
      : finalReport.state === "ready"
        ? "ready"
        : finalReport.state;
  await pool
    .query(
      `UPDATE public.shim_bundles
       SET provisioning_status = $3,
           updated_at = now()
       WHERE tenant_id = $1 AND shim_version_id = $2`,
      [tenantId, shimVersionId, bundleProvisionStatus],
    )
    .catch(() => {});
}

export async function verifyAndPersistShimReadiness(
  tenantId: string,
  shimVersionId: string,
  opts?: { clearExpiredTiers?: boolean; clearAllQuarantines?: boolean; liveQuotaCheck?: boolean },
): Promise<ShimReadinessReport> {
  const { rows } = await pool.query<{
    shim_version_id: string;
    shim_name: string;
    manifest_json: Record<string, unknown> & ReadinessManifest;
    entrypoint: string | null;
    source_code: string | null;
  }>(
    `SELECT sv.shim_version_id, sv.shim_name, sv.manifest_json, sb.entrypoint, sb.source_code
     FROM public.shim_versions sv
     LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
     WHERE sv.tenant_id = $1 AND sv.shim_version_id = $2
     LIMIT 1`,
    [tenantId, shimVersionId],
  );
  const row = rows[0];
  if (!row) {
    throw new Error(`Shim not found: ${shimVersionId}`);
  }
  const report = await evaluateShimReadiness({
    shimVersionId: row.shim_version_id,
    shimName: row.shim_name,
    manifest: row.manifest_json ?? {},
    entrypoint: row.entrypoint,
    sourceCode: row.source_code,
    tenantId,
    liveQuotaCheck: opts?.liveQuotaCheck,
  });
  await persistShimReadiness(tenantId, shimVersionId, report, {
    clearExpiredTiers: opts?.clearExpiredTiers,
    clearAllQuarantines: opts?.clearAllQuarantines ?? !opts?.clearExpiredTiers,
  });
  return report;
}
