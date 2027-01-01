// src/runtime/python-runner.ts
// Isolated Python virtualenv (`uv` or `python3 -m venv`) runner for `python_venv` shims.
// Supports per-shim content-hashed venv caching, requirements installation, structured logging,
// secret scrubbing, and automatic localhost OpenAI-compatible IoC Mailbox Proxy wiring.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createLogger } from "@/core/logger";
import { getResolvedSecretSync } from "@/core/secrets-store";
import { validateShimSecretsPolicy } from "@/runtime/js-runner";
import { startIocMailboxProxy, type IocRoutingConfig } from "@/runtime/ioc-mailbox-proxy";
import { ShimAiTicketYield } from "@/runtime/types";

const execFileAsync = promisify(execFile);

export const PYTHON_ENTRYPOINT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.py$/;
export const PACKAGE_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._\-\[\],>=<!~ ]{0,120}$/;

const DEFAULT_PYTHON_TIMEOUT_MS = 40_000;
const DEFAULT_VENV_INSTALL_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export function isPythonShimEntrypoint(entrypoint: string | null | undefined): boolean {
  if (!entrypoint) return false;
  const trimmed = entrypoint.trim();
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return false;
  return PYTHON_ENTRYPOINT_RE.test(trimmed);
}

export function validatePythonPackages(packages: unknown): {
  valid: boolean;
  packages: string[];
  invalid: string[];
} {
  if (!Array.isArray(packages)) return { valid: true, packages: [], invalid: [] };
  const clean: string[] = [];
  const invalid: string[] = [];
  for (const raw of packages.slice(0, 32)) {
    if (typeof raw !== "string") {
      invalid.push(String(raw));
      continue;
    }
    const spec = raw.trim();
    if (!spec) continue;
    // Block flags, URLs, VCS refs, or path traversal in package specs
    if (
      spec.startsWith("-") ||
      spec.includes("://") ||
      spec.includes("..") ||
      spec.includes(";") ||
      spec.includes("&") ||
      spec.includes("|") ||
      !PACKAGE_SPEC_RE.test(spec)
    ) {
      invalid.push(spec);
      continue;
    }
    clean.push(spec);
  }
  return { valid: invalid.length === 0, packages: clean, invalid };
}

export interface PythonEnvironmentInfo {
  available: boolean;
  pythonBin: string | null;
  pythonVersion: string | null;
  uvBin: string | null;
}

export async function detectPythonEnvironment(): Promise<PythonEnvironmentInfo> {
  const candidates = [
    process.env.SHIM_PYTHON_BIN?.trim(),
    "python3",
    "python",
  ].filter((v): v is string => Boolean(v));

  let pythonBin: string | null = null;
  let pythonVersion: string | null = null;
  for (const bin of candidates) {
    try {
      const { stdout, stderr } = await execFileAsync(bin, ["--version"], { timeout: 5_000 });
      const ver = (stdout || stderr).trim();
      if (ver.toLowerCase().includes("python 3")) {
        pythonBin = bin;
        pythonVersion = ver;
        break;
      }
    } catch {
      // try next candidate
    }
  }

  let uvBin: string | null = null;
  for (const bin of [process.env.SHIM_UV_BIN?.trim(), "uv"].filter((v): v is string => Boolean(v))) {
    try {
      await execFileAsync(bin, ["--version"], { timeout: 5_000 });
      uvBin = bin;
      break;
    } catch {
      // optional
    }
  }

  return {
    available: Boolean(pythonBin),
    pythonBin,
    pythonVersion,
    uvBin,
  };
}

function venvRootDir(): string {
  return process.env.SHIM_VENV_DIR?.trim() || path.join(os.tmpdir(), "shimshimma-venvs");
}

function venvPythonPath(venvDir: string): string {
  return process.platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
}

export async function ensurePythonVenv(args: {
  shimId?: string;
  packages: string[];
  envInfo?: PythonEnvironmentInfo;
}): Promise<{ venvDir: string; pythonPath: string; created: boolean }> {
  const envInfo = args.envInfo ?? (await detectPythonEnvironment());
  if (!envInfo.available || !envInfo.pythonBin) {
    throw new Error(
      "Python 3 runtime is not available on this host. Set SHIM_PYTHON_BIN or install python3 / uv.",
    );
  }

  const pkgCheck = validatePythonPackages(args.packages);
  if (!pkgCheck.valid) {
    throw new Error(`Disallowed Python package specifier(s): ${pkgCheck.invalid.join(", ")}`);
  }

  const sortedPkgs = [...pkgCheck.packages].sort();
  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify({ shim: args.shimId ?? "default", python: envInfo.pythonVersion, packages: sortedPkgs }))
    .digest("hex")
    .slice(0, 20);

  const rootDir = venvRootDir();
  fs.mkdirSync(rootDir, { recursive: true });
  const venvDir = path.join(rootDir, `venv_${hash}`);
  const pyBin = venvPythonPath(venvDir);
  const readyMarker = path.join(venvDir, ".shimshimma_ready");

  if (fs.existsSync(readyMarker) && fs.existsSync(pyBin)) {
    return { venvDir, pythonPath: pyBin, created: false };
  }

  // Create isolated venv (prefer uv for fast cold creation, fallback to python3 -m venv)
  if (envInfo.uvBin) {
    await execFileAsync(envInfo.uvBin, ["venv", "--python", envInfo.pythonBin, venvDir], {
      timeout: DEFAULT_VENV_INSTALL_TIMEOUT_MS,
    });
  } else {
    await execFileAsync(envInfo.pythonBin, ["-m", "venv", venvDir], {
      timeout: DEFAULT_VENV_INSTALL_TIMEOUT_MS,
    });
  }

  if (sortedPkgs.length > 0) {
    if (envInfo.uvBin) {
      await execFileAsync(
        envInfo.uvBin,
        ["pip", "install", "--python", pyBin, "--no-input", ...sortedPkgs],
        { timeout: DEFAULT_VENV_INSTALL_TIMEOUT_MS },
      );
    } else {
      await execFileAsync(
        pyBin,
        ["-m", "pip", "install", "--disable-pip-version-check", "--no-input", ...sortedPkgs],
        { timeout: DEFAULT_VENV_INSTALL_TIMEOUT_MS },
      );
    }
  }

  fs.writeFileSync(readyMarker, JSON.stringify({ packages: sortedPkgs, created_at: new Date().toISOString() }));
  return { venvDir, pythonPath: pyBin, created: true };
}

const PYTHON_BOOTSTRAP_HARNESS = String.raw`
import importlib.util
import inspect
import json
import os
import sys
import traceback

RESULT_SENTINEL = "__SHIMSHIMMA_RESULT__:"
LOG_SENTINEL = "__SHIMSHIMMA_LOG__:"

class _Logger:
    def _emit(self, level, msg, fields=None):
        rec = {"level": level, "message": str(msg), "fields": fields if isinstance(fields, dict) else {}}
        sys.stderr.write(LOG_SENTINEL + json.dumps(rec, default=str) + "\n")
        sys.stderr.flush()
    def trace(self, msg, fields=None): self._emit("trace", msg, fields)
    def debug(self, msg, fields=None): self._emit("debug", msg, fields)
    def info(self, msg, fields=None): self._emit("info", msg, fields)
    def warn(self, msg, fields=None): self._emit("warn", msg, fields)
    def error(self, msg, fields=None): self._emit("error", msg, fields)



def _main():
    payload = json.loads(sys.stdin.read() or "{}")
    module_path = payload["module_path"]
    mode = payload["mode"]
    spec = importlib.util.spec_from_file_location("shim_module", module_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    logger = _Logger()
    ctx = {
        "shim_version_id": payload.get("shim_version_id"),
        "secrets": payload.get("secrets", {}),
        "ai_mode": payload.get("ai_mode", "api"),
        "openai_base_url": os.environ.get("OPENAI_BASE_URL"),
        "logger": logger,
        "log": lambda msg, fields=None: logger.info(msg, fields),
    }

    if mode == "ready":
        fn = getattr(mod, "ready", None)
        if fn is None:
            out = {"ready": True, "summary": "Python shim ready (default check)", "checks": [{"name": "python", "ok": True}]}
        else:
            out = fn(ctx)
            if inspect.isawaitable(out):
                import asyncio
                out = asyncio.run(out)
    else:
        fn = getattr(mod, "run", None)
        if fn is None:
            raise RuntimeError("Python shim must define run(input_data, ctx)")
        out = fn({"task": payload.get("task"), "params": payload.get("params", {})}, ctx)
        if inspect.isawaitable(out):
            import asyncio
            out = asyncio.run(out)

    sys.stdout.write("\n" + RESULT_SENTINEL + json.dumps(out, default=str) + "\n")
    sys.stdout.flush()

if __name__ == "__main__":
    try:
        _main()
    except Exception as exc:
        err_payload = {"status": "failed", "summary": str(exc), "outputs": [], "_traceback": traceback.format_exc()[-2000:]}
        sys.stdout.write("\n" + RESULT_SENTINEL + json.dumps(err_payload, default=str) + "\n")
        sys.stdout.flush()
        sys.exit(1)
`;

function scrubSecrets(text: string, secretValues: string[]): string {
  let out = text;
  for (const val of secretValues) {
    if (val.length >= 4) {
      out = out.split(val).join("[redacted]");
    }
  }
  return out;
}

function resolveAllowedSecrets(declared: unknown): Record<string, string> {
  const policy = validateShimSecretsPolicy(declared);
  if (!policy.valid || !Array.isArray(declared)) return {};
  const result: Record<string, string> = {};
  for (const item of declared) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    const val = getResolvedSecretSync(name);
    if (val) result[name] = val;
  }
  return result;
}

export interface PythonShimRunResult {
  status: "succeeded" | "failed";
  summary: string;
  outputs: Array<{
    name: string;
    mime_type: string;
    inline_value?: unknown;
    data_base64?: string;
  }>;
  metrics?: Record<string, unknown>;
  logs: string[];
  duration_ms: number;
}

export async function runPythonShimReadyHook(args: {
  shimVersionId: string;
  sourceCode: string;
  entrypoint: string;
  manifest: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<{
  ready: boolean;
  summary: string;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  logs: string[];
}> {
  const packages = Array.isArray(args.manifest.packages)
    ? (args.manifest.packages as string[])
    : [];
  const envInfo = await detectPythonEnvironment();
  if (!envInfo.available) {
    return {
      ready: false,
      summary: "Python 3 runtime not detected on this host.",
      checks: [{ name: "python_runtime", ok: false, detail: "python3 binary not found in PATH or SHIM_PYTHON_BIN." }],
      logs: [],
    };
  }

  const { pythonPath } = await ensurePythonVenv({ shimId: args.shimVersionId, packages, envInfo });
  const execResult = await invokePythonHarness({
    mode: "ready",
    pythonPath,
    shimVersionId: args.shimVersionId,
    sourceCode: args.sourceCode,
    entrypoint: args.entrypoint,
    secrets: resolveAllowedSecrets(args.manifest.secrets),
    timeoutMs: args.timeoutMs ?? 20_000,
  });

  const raw = execResult.parsed ?? {};
  const ready = Boolean(raw.ready ?? execResult.exitCode === 0);
  const summary = typeof raw.summary === "string" ? raw.summary : ready ? "Python shim ready" : "Python ready() failed";
  const checks = Array.isArray(raw.checks)
    ? (raw.checks as Array<{ name: string; ok: boolean; detail?: string }>)
    : [{ name: "python_venv", ok: ready, detail: envInfo.pythonVersion ?? "python3" }];
  return { ready, summary, checks, logs: execResult.logs };
}

export async function runPythonShimInVenv(args: {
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
}): Promise<PythonShimRunResult> {
  const startedAt = Date.now();
  const log = createLogger("shim.python", { shim: args.shimVersionId, task: args.task });
  const packages = Array.isArray(args.manifest.packages)
    ? (args.manifest.packages as string[])
    : [];
  const secrets = resolveAllowedSecrets(args.manifest.secrets);
  const { pythonPath } = await ensurePythonVenv({ shimId: args.shimVersionId, packages });

  // Start per-run localhost OpenAI-compatible IoC Mailbox Proxy so unmodified Python libraries
  // (google-adk, strands, dspy, openai, instructor) route calls through Shim IoC automatically.
  const proxy = await startIocMailboxProxy({
    runId: args.aiRunId ?? `py_${crypto.randomBytes(8).toString("hex")}`,
    aiMode: args.aiMode ?? "api",
    answers: args.aiAnswers,
    routing: args.routing,
  });

  try {
    const execResult = await invokePythonHarness({
      mode: "run",
      pythonPath,
      shimVersionId: args.shimVersionId,
      sourceCode: args.sourceCode,
      entrypoint: args.entrypoint,
      task: args.task,
      params: args.params,
      secrets,
      aiMode: args.aiMode ?? "api",
      extraEnv: {
        OPENAI_BASE_URL: proxy.baseUrl,
        OPENAI_API_BASE: proxy.baseUrl,
        OPENAI_API_KEY: proxy.apiKey,
      },
      timeoutMs: args.timeoutMs ?? DEFAULT_PYTHON_TIMEOUT_MS,
    });

    // If the Python library hit the Mailbox Proxy and parked a chat_bot ticket, yield it to IoC!
    const pendingTicket = proxy.getPendingTicket();
    if (pendingTicket) {
      throw new ShimAiTicketYield(pendingTicket);
    }

    const duration_ms = Math.max(0, Date.now() - startedAt);
    const raw = execResult.parsed ?? {};
    const status: "succeeded" | "failed" =
      raw.status === "failed" || execResult.exitCode !== 0 ? "failed" : "succeeded";
    const summary =
      typeof raw.summary === "string" && raw.summary.trim()
        ? raw.summary
        : status === "succeeded"
          ? `Python shim '${args.task}' completed`
          : `Python shim '${args.task}' failed (exit ${execResult.exitCode})`;

    const outputs = Array.isArray(raw.outputs)
      ? (raw.outputs as PythonShimRunResult["outputs"])
      : [];

    log.info("shim.python.exec.complete", { status, duration_ms, outputs: outputs.length });

    return {
      status,
      summary,
      outputs,
      metrics:
        raw.metrics && typeof raw.metrics === "object" && !Array.isArray(raw.metrics)
          ? (raw.metrics as Record<string, unknown>)
          : { duration_ms },
      logs: execResult.logs,
      duration_ms,
    };
  } finally {
    await proxy.close();
  }
}

async function invokePythonHarness(args: {
  mode: "ready" | "run";
  pythonPath: string;
  shimVersionId: string;
  sourceCode: string;
  entrypoint: string;
  task?: string;
  params?: Record<string, unknown>;
  secrets: Record<string, string>;
  aiMode?: "api" | "custom_ai";
  extraEnv?: Record<string, string>;
  timeoutMs: number;
}): Promise<{ exitCode: number; parsed: Record<string, unknown> | null; logs: string[] }> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shim-py-run-"));
  const safeEntry = path.basename(args.entrypoint);
  const modulePath = path.join(workDir, safeEntry);
  const harnessPath = path.join(workDir, "_shim_harness.py");
  const secretValues = Object.values(args.secrets);

  try {
    fs.writeFileSync(modulePath, args.sourceCode, "utf-8");
    fs.writeFileSync(harnessPath, PYTHON_BOOTSTRAP_HARNESS, "utf-8");

    // Minimal clean environment for the Python subprocess (never leak host DB/OAuth secrets)
    const childEnv: NodeJS.ProcessEnv = {
      NODE_ENV: process.env.NODE_ENV ?? "production",
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: workDir,
      TMPDIR: workDir,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONUNBUFFERED: "1",
      ...(args.extraEnv ?? {}),
    };

    const stdinPayload = JSON.stringify({
      mode: args.mode,
      module_path: modulePath,
      shim_version_id: args.shimVersionId,
      task: args.task,
      params: args.params ?? {},
      secrets: args.secrets,
      ai_mode: args.aiMode ?? "api",
    });

    const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(args.pythonPath, [harnessPath], {
        cwd: workDir,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let killedForTimeout = false;

      const timer = setTimeout(() => {
        killedForTimeout = true;
        child.kill("SIGKILL");
      }, args.timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf-8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString("utf-8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (killedForTimeout) {
          resolve({
            exitCode: 124,
            stdout,
            stderr: stderr + `\nPython shim timed out after ${args.timeoutMs}ms`,
          });
          return;
        }
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });

      child.stdin.write(stdinPayload);
      child.stdin.end();
    });

    const logs: string[] = [];
    for (const line of result.stderr.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("__SHIMSHIMMA_LOG__:")) {
        try {
          const rec = JSON.parse(trimmed.slice("__SHIMSHIMMA_LOG__:".length)) as {
            level?: string;
            message?: string;
          };
          logs.push(scrubSecrets(`[${rec.level ?? "info"}] ${rec.message ?? ""}`, secretValues));
        } catch {
          logs.push(scrubSecrets(trimmed, secretValues));
        }
      } else {
        logs.push(scrubSecrets(trimmed, secretValues));
      }
      if (logs.length >= 100) break;
    }

    let parsed: Record<string, unknown> | null = null;
    const marker = "__SHIMSHIMMA_RESULT__:";
    const markerIdx = result.stdout.lastIndexOf(marker);
    if (markerIdx >= 0) {
      const jsonLine = result.stdout.slice(markerIdx + marker.length).trim().split(/\r?\n/)[0] ?? "";
      try {
        parsed = JSON.parse(scrubSecrets(jsonLine, secretValues)) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    return { exitCode: result.exitCode, parsed, logs };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
