// src/runtime/engines/agentcore-python.ts
// Server-side Amazon Bedrock AgentCore Code Interpreter engine for `python_venv` shims.
// Runs Python inside an isolated remote microVM (compatible with Strands Agents'
// AgentCoreCodeInterpreter backend) while keeping Shim IoC working via the embedded
// localhost OpenAI proxy inside `_shim_harness.py` and executing external rollouts
// on Amplify using encrypted `app_secrets` (provider keys never enter the microVM).
import crypto from "node:crypto";
import path from "node:path";
import {
  BedrockAgentCoreClient,
  InvokeCodeInterpreterCommand,
  StartCodeInterpreterSessionCommand,
  type CodeInterpreterResult,
} from "@aws-sdk/client-bedrock-agentcore";
import { getAppRegion } from "@/core/app-config";
import { createLogger, logDebug, logWarn } from "@/core/logger";
import { withSmartRetry } from "@/core/retry";
import { getResolvedSecretSync } from "@/core/secrets-store";
import {
  executeExternalRollout,
  type IocRoutingConfig,
} from "@/runtime/ioc-mailbox-proxy";
import {
  PYTHON_BOOTSTRAP_HARNESS,
  parsePythonHarnessOutput,
  resolveAllowedPythonSecrets,
  validatePythonPackages,
  type PythonShimRunResult,
} from "@/runtime/python-runner";
import { ShimAiTicketYield, type ShimAiTicket } from "@/runtime/types";

const DEFAULT_SESSION_TIMEOUT_SEC = 900;
const MIN_SESSION_TIMEOUT_SEC = 60;
const MAX_SESSION_TIMEOUT_SEC = 28_800;
const SESSION_CACHE_TTL_MS = 12 * 60 * 1000;
const SESSION_CACHE_MAX = 16;
const MAX_ROLLOUT_ROUNDS = 8;

interface CachedSession {
  sessionId: string;
  interpreterId: string;
  createdAtMs: number;
  lastUsedAtMs: number;
}

const g = globalThis as typeof globalThis & {
  __shimshimmaAgentCoreSessions?: Map<string, CachedSession>;
};

function getSessionCache(): Map<string, CachedSession> {
  if (!g.__shimshimmaAgentCoreSessions) {
    g.__shimshimmaAgentCoreSessions = new Map();
  }
  return g.__shimshimmaAgentCoreSessions;
}

export function resetAgentCoreSessionCacheForTests(): void {
  getSessionCache().clear();
}

export function getAgentCoreInterpreterId(): string {
  return process.env.AGENTCORE_CODE_INTERPRETER_ID?.trim() || "";
}

export function getAgentCoreRegion(): string {
  return process.env.AGENTCORE_REGION?.trim() || getAppRegion();
}

export function getAgentCoreSessionTimeoutSec(): number {
  const raw = Number(process.env.AGENTCORE_SESSION_TIMEOUT_SEC ?? String(DEFAULT_SESSION_TIMEOUT_SEC));
  if (!Number.isFinite(raw)) return DEFAULT_SESSION_TIMEOUT_SEC;
  return Math.min(Math.max(Math.round(raw), MIN_SESSION_TIMEOUT_SEC), MAX_SESSION_TIMEOUT_SEC);
}

function agentCoreCreds() {
  const accessKeyId = getResolvedSecretSync("AGENTCORE_BRIDGE_ACCESS_KEY_ID");
  const secretAccessKey = getResolvedSecretSync("AGENTCORE_BRIDGE_SECRET_ACCESS_KEY");
  return accessKeyId && secretAccessKey
    ? { credentials: { accessKeyId, secretAccessKey } }
    : {};
}

export function isAgentCorePythonConfigured(): boolean {
  if (!getAgentCoreInterpreterId()) return false;
  if (process.env.MOCK_AWS_BRIDGE === "true") return true;
  if (process.env.AGENTCORE_USE_IAM_ROLE === "true") return true;
  const hasKeys = Boolean(
    getResolvedSecretSync("AGENTCORE_BRIDGE_ACCESS_KEY_ID") &&
      getResolvedSecretSync("AGENTCORE_BRIDGE_SECRET_ACCESS_KEY"),
  );
  return hasKeys || Boolean(process.env.AWS_EXECUTION_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

export function getMissingAgentCoreVars(): string[] {
  const missing: string[] = [];
  if (!getAgentCoreInterpreterId()) missing.push("AGENTCORE_CODE_INTERPRETER_ID");
  if (
    process.env.MOCK_AWS_BRIDGE !== "true" &&
    process.env.AGENTCORE_USE_IAM_ROLE !== "true" &&
    !process.env.AWS_EXECUTION_ENV &&
    !process.env.AWS_LAMBDA_FUNCTION_NAME
  ) {
    if (!getResolvedSecretSync("AGENTCORE_BRIDGE_ACCESS_KEY_ID")) {
      missing.push("AGENTCORE_BRIDGE_ACCESS_KEY_ID");
    }
    if (!getResolvedSecretSync("AGENTCORE_BRIDGE_SECRET_ACCESS_KEY")) {
      missing.push("AGENTCORE_BRIDGE_SECRET_ACCESS_KEY");
    }
  }
  return missing;
}

export type AgentCoreClientLike = Pick<BedrockAgentCoreClient, "send">;

function createClient(): AgentCoreClientLike {
  return new BedrockAgentCoreClient({
    region: getAgentCoreRegion(),
    ...agentCoreCreds(),
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function computePackagesHash(shimVersionId: string, sortedPackages: string[]): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ shim: shimVersionId, packages: sortedPackages }))
    .digest("hex")
    .slice(0, 20);
}

function isSessionExpiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = String((err as { name?: unknown }).name ?? "");
  const message = String((err as { message?: unknown }).message ?? "");
  return (
    name === "ResourceNotFoundException" ||
    /session.*(not found|expired|stopped|invalid)/i.test(message)
  );
}

function evictCacheEntry(key: string): void {
  getSessionCache().delete(key);
}

function touchCacheEntry(key: string, entry: CachedSession): void {
  const cache = getSessionCache();
  cache.delete(key);
  entry.lastUsedAtMs = Date.now();
  cache.set(key, entry);
  while (cache.size > SESSION_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function getOrStartSession(args: {
  client: AgentCoreClientLike;
  interpreterId: string;
  cacheKey: string;
  shimVersionId: string;
  forceNew?: boolean;
}): Promise<{ sessionId: string; reused: boolean }> {
  const cache = getSessionCache();
  const now = Date.now();
  if (!args.forceNew) {
    const existing = cache.get(args.cacheKey);
    if (
      existing &&
      existing.interpreterId === args.interpreterId &&
      now - existing.createdAtMs < SESSION_CACHE_TTL_MS
    ) {
      touchCacheEntry(args.cacheKey, existing);
      return { sessionId: existing.sessionId, reused: true };
    }
    if (existing) {
      cache.delete(args.cacheKey);
    }
  } else {
    cache.delete(args.cacheKey);
  }

  const safeSlug = args.shimVersionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "shim";
  const res = await args.client.send(
    new StartCodeInterpreterSessionCommand({
      codeInterpreterIdentifier: args.interpreterId,
      name: `shim_${safeSlug}_${crypto.randomBytes(4).toString("hex")}`,
      sessionTimeoutSeconds: getAgentCoreSessionTimeoutSec(),
    }),
  );
  const sessionId = res.sessionId?.trim();
  if (!sessionId) {
    throw new Error("AgentCore StartCodeInterpreterSession returned no sessionId.");
  }
  touchCacheEntry(args.cacheKey, {
    sessionId,
    interpreterId: args.interpreterId,
    createdAtMs: now,
    lastUsedAtMs: now,
  });
  return { sessionId, reused: false };
}

async function collectToolResult(
  client: AgentCoreClientLike,
  input: ConstructorParameters<typeof InvokeCodeInterpreterCommand>[0],
): Promise<{ stdout: string; stderr: string; exitCode: number; isError: boolean }> {
  const res = await client.send(new InvokeCodeInterpreterCommand(input));
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  let isError = false;

  if (res.stream) {
    for await (const event of res.stream) {
      if (event.resourceNotFoundException) {
        const err = new Error(event.resourceNotFoundException.message || "AgentCore session not found");
        err.name = "ResourceNotFoundException";
        throw err;
      }
      if (event.accessDeniedException) {
        throw new Error(event.accessDeniedException.message || "AgentCore access denied");
      }
      if (event.conflictException) {
        throw new Error(event.conflictException.message || "AgentCore session conflict");
      }
      if (event.internalServerException) {
        throw new Error(event.internalServerException.message || "AgentCore internal error");
      }
      if (event.serviceQuotaExceededException) {
        throw new Error(event.serviceQuotaExceededException.message || "AgentCore quota exceeded");
      }
      if (event.throttlingException) {
        throw new Error(event.throttlingException.message || "AgentCore throttled");
      }
      if (event.validationException) {
        throw new Error(event.validationException.message || "AgentCore validation error");
      }
      if (event.result) {
        const r: CodeInterpreterResult = event.result;
        if (r.isError) isError = true;
        if (r.structuredContent) {
          if (typeof r.structuredContent.stdout === "string") stdout += r.structuredContent.stdout;
          if (typeof r.structuredContent.stderr === "string") stderr += r.structuredContent.stderr;
          if (typeof r.structuredContent.exitCode === "number") exitCode = r.structuredContent.exitCode;
        } else if (Array.isArray(r.content)) {
          for (const block of r.content) {
            if (typeof block.text === "string") {
              if (r.isError) stderr += block.text;
              else stdout += block.text;
            }
          }
        }
      }
    }
  }

  if (isError && exitCode === 0) exitCode = 1;
  return { stdout, stderr, exitCode, isError };
}

function buildEnsureVenvCommand(packagesHash: string, sortedPackages: string[]): string {
  const venvDir = `/tmp/shim-venvs/venv_${packagesHash}`;
  const pyBin = `${venvDir}/bin/python`;
  const readyMarker = `${venvDir}/.shimshimma_ready`;
  const lines = [
    "set -euo pipefail",
    `VENV=${shellQuote(venvDir)}`,
    `PY=${shellQuote(pyBin)}`,
    `MARKER=${shellQuote(readyMarker)}`,
    'if [ -f "$MARKER" ] && [ -x "$PY" ]; then exit 0; fi',
    'mkdir -p /tmp/shim-venvs',
    'if command -v uv >/dev/null 2>&1; then',
    '  uv venv --clear "$VENV"',
    "else",
    '  python3 -m venv "$VENV"',
    "fi",
  ];
  if (sortedPackages.length > 0) {
    const quotedPkgs = sortedPackages.map(shellQuote).join(" ");
    lines.push(
      'if command -v uv >/dev/null 2>&1; then',
      `  uv pip install --python "$PY" --no-input ${quotedPkgs}`,
      "else",
      `  "$PY" -m pip install --disable-pip-version-check --no-input ${quotedPkgs}`,
      "fi",
    );
  }
  lines.push('touch "$MARKER"');
  return lines.join("\n");
}

function buildRunHarnessCommand(args: {
  packagesHash: string;
  runDir: string;
  harnessPath: string;
  payloadPath: string;
}): string {
  const venvDir = `/tmp/shim-venvs/venv_${args.packagesHash}`;
  const pyBin = `${venvDir}/bin/python`;
  return [
    `RUN_DIR=${shellQuote(args.runDir)}`,
    `PY=${shellQuote(pyBin)}`,
    `trap 'rm -rf "$RUN_DIR"' EXIT`,
    `env -i PATH=${shellQuote(`${venvDir}/bin:/usr/local/bin:/usr/bin:/bin`)} HOME="$RUN_DIR" TMPDIR="$RUN_DIR" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 "$PY" ${shellQuote(args.harnessPath)} < ${shellQuote(args.payloadPath)}`,
  ].join("\n");
}

async function executeHarnessAttempt(args: {
  client: AgentCoreClientLike;
  interpreterId: string;
  cacheKey: string;
  shimVersionId: string;
  packagesHash: string;
  sortedPackages: string[];
  sourceCode: string;
  entrypoint: string;
  payloadObj: Record<string, unknown>;
  forceNewSession?: boolean;
}): Promise<{
  sessionId: string;
  reusedSession: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  const { sessionId, reused } = await getOrStartSession({
    client: args.client,
    interpreterId: args.interpreterId,
    cacheKey: args.cacheKey,
    shimVersionId: args.shimVersionId,
    forceNew: args.forceNewSession,
  });

  // 1. Ensure cached virtualenv + validated PyPI packages exist inside the session
  const venvRes = await collectToolResult(args.client, {
    codeInterpreterIdentifier: args.interpreterId,
    sessionId,
    name: "executeCommand",
    arguments: {
      command: buildEnsureVenvCommand(args.packagesHash, args.sortedPackages),
    },
  });
  if (venvRes.exitCode !== 0) {
    throw new Error(
      `Failed to prepare Python virtualenv in AgentCore: ${(venvRes.stderr || venvRes.stdout).trim().slice(0, 600)}`,
    );
  }

  // 2. Stage harness, shim module, and JSON payload in a unique per-turn workspace dir
  const safeEntry = path.basename(args.entrypoint);
  const runKey = crypto.randomBytes(6).toString("hex");
  const runDir = `shim_runs/${runKey}`;
  const harnessPath = `${runDir}/_shim_harness.py`;
  const modulePath = `${runDir}/${safeEntry}`;
  const payloadPath = `${runDir}/_shim_payload.json`;

  const payloadWithPath = { ...args.payloadObj, module_path: modulePath };
  const writeRes = await collectToolResult(args.client, {
    codeInterpreterIdentifier: args.interpreterId,
    sessionId,
    name: "writeFiles",
    arguments: {
      content: [
        { path: harnessPath, text: PYTHON_BOOTSTRAP_HARNESS },
        { path: modulePath, text: args.sourceCode },
        { path: payloadPath, text: JSON.stringify(payloadWithPath) },
      ],
    },
  });
  if (writeRes.exitCode !== 0) {
    throw new Error(
      `Failed to write shim files into AgentCore session: ${(writeRes.stderr || writeRes.stdout).trim().slice(0, 400)}`,
    );
  }

  // 3. Execute harness with scrubbed env inside the cached venv
  const runRes = await collectToolResult(args.client, {
    codeInterpreterIdentifier: args.interpreterId,
    sessionId,
    name: "executeCommand",
    arguments: {
      command: buildRunHarnessCommand({
        packagesHash: args.packagesHash,
        runDir,
        harnessPath,
        payloadPath,
      }),
    },
  });

  return {
    sessionId,
    reusedSession: reused,
    stdout: runRes.stdout,
    stderr: runRes.stderr,
    exitCode: runRes.exitCode,
  };
}

async function invokeWithSessionRecovery(
  args: Omit<Parameters<typeof executeHarnessAttempt>[0], "forceNewSession">,
) {
  try {
    return await executeHarnessAttempt(args);
  } catch (err) {
    if (!isSessionExpiredError(err)) throw err;
    logWarn("shim.agentcore.session_expired_retry", {
      component: "shim.agentcore",
      shim: args.shimVersionId,
    });
    evictCacheEntry(args.cacheKey);
    return executeHarnessAttempt({ ...args, forceNewSession: true });
  }
}

export interface AgentCoreRunOverrides {
  client?: AgentCoreClientLike;
  interpreterId?: string;
  rolloutExecutor?: (
    model: string,
    messages: ShimAiTicket["messages"],
  ) => Promise<string>;
}

export async function runPythonShimReadyInAgentCore(
  args: {
    shimVersionId: string;
    sourceCode: string;
    entrypoint: string;
    manifest: Record<string, unknown>;
    timeoutMs?: number;
  },
  overrides?: AgentCoreRunOverrides,
): Promise<{
  ready: boolean;
  summary: string;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  logs: string[];
}> {
  const interpreterId = overrides?.interpreterId ?? getAgentCoreInterpreterId();
  if (!interpreterId) {
    return {
      ready: false,
      summary: "AGENTCORE_CODE_INTERPRETER_ID is not configured.",
      checks: [{ name: "agentcore_config", ok: false, detail: "Run ./setup.sh agentcore to provision a PUBLIC Code Interpreter." }],
      logs: [],
    };
  }

  const pkgCheck = validatePythonPackages(args.manifest.packages);
  if (!pkgCheck.valid) {
    return {
      ready: false,
      summary: `Disallowed Python package specifier(s): ${pkgCheck.invalid.join(", ")}`,
      checks: [{ name: "python_packages", ok: false, detail: pkgCheck.invalid.join(", ") }],
      logs: [],
    };
  }

  const sortedPackages = [...pkgCheck.packages].sort();
  const packagesHash = computePackagesHash(args.shimVersionId, sortedPackages);
  const cacheKey = `${interpreterId}:${args.shimVersionId}:${packagesHash}`;
  const secrets = resolveAllowedPythonSecrets(args.manifest.secrets);
  const secretValues = Object.values(secrets);
  const client = overrides?.client ?? createClient();

  const res = await invokeWithSessionRecovery({
    client,
    interpreterId,
    cacheKey,
    shimVersionId: args.shimVersionId,
    packagesHash,
    sortedPackages,
    sourceCode: args.sourceCode,
    entrypoint: args.entrypoint,
    payloadObj: {
      mode: "ready",
      shim_version_id: args.shimVersionId,
      secrets,
      ai_mode: "api",
    },
  });

  const parsedOut = parsePythonHarnessOutput(res.stdout, res.stderr, secretValues);
  const raw = parsedOut.parsed ?? {};
  const ready = Boolean(raw.ready ?? res.exitCode === 0);
  const summary =
    typeof raw.summary === "string"
      ? raw.summary
      : ready
        ? `Python shim ready in AgentCore (${interpreterId})`
        : "Python ready() failed in AgentCore";
  const checks = Array.isArray(raw.checks)
    ? (raw.checks as Array<{ name: string; ok: boolean; detail?: string }>)
    : [
        {
          name: "agentcore_code_interpreter",
          ok: ready,
          detail: `${interpreterId}${res.reusedSession ? " (warm session)" : " (new session)"}`,
        },
      ];
  return { ready, summary, checks, logs: parsedOut.logs };
}

export async function runPythonShimInAgentCore(
  args: {
    shimVersionId: string;
    sourceCode: string;
    entrypoint: string;
    manifest: Record<string, unknown>;
    task: string;
    params: Record<string, unknown>;
    aiMode?: "api" | "custom_ai";
    aiAnswers?: string[];
    aiRunId?: string;
    routing?: IocRoutingConfig;
    timeoutMs?: number;
  },
  overrides?: AgentCoreRunOverrides,
): Promise<PythonShimRunResult> {
  const startedAt = Date.now();
  const log = createLogger("shim.agentcore", { shim: args.shimVersionId, task: args.task });
  const interpreterId = overrides?.interpreterId ?? getAgentCoreInterpreterId();
  if (!interpreterId) {
    throw new Error("AGENTCORE_CODE_INTERPRETER_ID is not configured. Run './setup.sh agentcore'.");
  }

  const pkgCheck = validatePythonPackages(args.manifest.packages);
  if (!pkgCheck.valid) {
    throw new Error(`Disallowed Python package specifier(s): ${pkgCheck.invalid.join(", ")}`);
  }

  const sortedPackages = [...pkgCheck.packages].sort();
  const packagesHash = computePackagesHash(args.shimVersionId, sortedPackages);
  const cacheKey = `${interpreterId}:${args.shimVersionId}:${packagesHash}`;
  const secrets = resolveAllowedPythonSecrets(args.manifest.secrets);
  const secretValues = Object.values(secrets);
  const client = overrides?.client ?? createClient();
  const rolloutExec = overrides?.rolloutExecutor ?? executeExternalRollout;

  const rolloutAnswers: string[] = [];
  let lastLogs: string[] = [];
  const deadlineMs = startedAt + (args.timeoutMs ?? 45_000);

  for (let round = 0; round <= MAX_ROLLOUT_ROUNDS; round += 1) {
    if (round > 0 && Date.now() >= deadlineMs) {
      return {
        status: "failed",
        summary: "AgentCore Python execution timed out during external rollout loop.",
        outputs: [],
        metrics: { duration_ms: Math.max(0, Date.now() - startedAt), backend: "agentcore", rollout_rounds: round },
        logs: lastLogs,
        duration_ms: Math.max(0, Date.now() - startedAt),
      };
    }

    const res = await invokeWithSessionRecovery({
      client,
      interpreterId,
      cacheKey,
      shimVersionId: args.shimVersionId,
      packagesHash,
      sortedPackages,
      sourceCode: args.sourceCode,
      entrypoint: args.entrypoint,
      payloadObj: {
        mode: "run",
        shim_version_id: args.shimVersionId,
        task: args.task,
        params: args.params,
        secrets,
        ai_mode: args.aiMode ?? "api",
        embedded_ioc_proxy: true,
        run_id: args.aiRunId ?? `py_${crypto.randomBytes(8).toString("hex")}`,
        answers: args.aiAnswers ?? [],
        rollout_answers: rolloutAnswers,
        routing: args.routing,
      },
    });

    const parsedOut = parsePythonHarnessOutput(res.stdout, res.stderr, secretValues);
    lastLogs = parsedOut.logs;

    if (parsedOut.rollout) {
      if (round >= MAX_ROLLOUT_ROUNDS) {
        return {
          status: "failed",
          summary: `Exceeded max external rollout rounds (${MAX_ROLLOUT_ROUNDS}) in AgentCore.`,
          outputs: [],
          metrics: { duration_ms: Math.max(0, Date.now() - startedAt), backend: "agentcore", rollout_rounds: round },
          logs: lastLogs,
          duration_ms: Math.max(0, Date.now() - startedAt),
        };
      }
      logDebug("shim.agentcore.external_rollout", {
        component: "shim.agentcore",
        shim: args.shimVersionId,
        model: parsedOut.rollout.model,
        round: round + 1,
      });
      const reply = await withSmartRetry(
        () => rolloutExec(parsedOut.rollout!.model, parsedOut.rollout!.messages),
        {
          maxAttempts: 3,
          baseDelayMs: 350,
          maxDelayMs: 5_000,
          label: `agentcore.rollout.${parsedOut.rollout.model}`,
        },
      );
      rolloutAnswers.push(reply);
      continue;
    }

    if (parsedOut.ticket) {
      throw new ShimAiTicketYield(parsedOut.ticket);
    }

    const duration_ms = Math.max(0, Date.now() - startedAt);
    const raw = parsedOut.parsed ?? {};
    const status: "succeeded" | "failed" =
      raw.status === "failed" || res.exitCode !== 0 ? "failed" : "succeeded";
    const summary =
      typeof raw.summary === "string" && raw.summary.trim()
        ? raw.summary
        : status === "succeeded"
          ? `Python shim '${args.task}' completed in AgentCore`
          : `Python shim '${args.task}' failed in AgentCore (exit ${res.exitCode})`;
    const outputs = Array.isArray(raw.outputs)
      ? (raw.outputs as PythonShimRunResult["outputs"])
      : [];

    log.info("shim.agentcore.exec.complete", {
      status,
      duration_ms,
      outputs: outputs.length,
      reused_session: res.reusedSession,
      rollout_rounds: round,
    });

    return {
      status,
      summary,
      outputs,
      metrics:
        raw.metrics && typeof raw.metrics === "object" && !Array.isArray(raw.metrics)
          ? { ...(raw.metrics as Record<string, unknown>), backend: "agentcore" }
          : { duration_ms, backend: "agentcore" },
      logs: lastLogs,
      duration_ms,
    };
  }

  const duration_ms = Math.max(0, Date.now() - startedAt);
  return {
    status: "failed",
    summary: "AgentCore Python execution exited unexpectedly.",
    outputs: [],
    metrics: { duration_ms, backend: "agentcore" },
    logs: lastLogs,
    duration_ms,
  };
}
