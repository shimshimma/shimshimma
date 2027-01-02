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
import {
  getAgentCoreInterpreterId,
  isAgentCorePythonConfigured,
  runPythonShimInAgentCore,
  runPythonShimReadyInAgentCore,
} from "@/runtime/engines/agentcore-python";
import { startIocMailboxProxy, type IocRoutingConfig } from "@/runtime/ioc-mailbox-proxy";
import { ShimAiTicketYield, type ShimAiTicket } from "@/runtime/types";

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
  backend: "agentcore" | "local" | "none";
  pythonBin: string | null;
  pythonVersion: string | null;
  uvBin: string | null;
  agentCoreId?: string | null;
}

export function shouldUseAgentCorePython(): boolean {
  if (process.env.SHIM_PYTHON_BACKEND?.trim().toLowerCase() === "local") return false;
  return isAgentCorePythonConfigured();
}

export async function detectPythonEnvironment(): Promise<PythonEnvironmentInfo> {
  if (shouldUseAgentCorePython()) {
    return {
      available: true,
      backend: "agentcore",
      pythonBin: "agentcore",
      pythonVersion: "Bedrock AgentCore Code Interpreter",
      uvBin: null,
      agentCoreId: getAgentCoreInterpreterId() || null,
    };
  }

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
    backend: pythonBin ? "local" : "none",
    pythonBin,
    pythonVersion,
    uvBin,
    agentCoreId: null,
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
    await execFileAsync(envInfo.uvBin, ["venv", "--clear", "--python", envInfo.pythonBin, venvDir], {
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

export const PYTHON_BOOTSTRAP_HARNESS = String.raw`
import http.server
import importlib.util
import inspect
import json
import os
import re
import secrets
import sys
import threading
import time
import traceback

RESULT_SENTINEL = "__SHIMSHIMMA_RESULT__:"
LOG_SENTINEL = "__SHIMSHIMMA_LOG__:"
TICKET_SENTINEL = "__SHIMSHIMMA_TICKET__:"
ROLLOUT_SENTINEL = "__SHIMSHIMMA_ROLLOUT__:"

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

def _should_route_externally(requested_model, routing):
    ext = (routing or {}).get("external_rollout_model")
    if not isinstance(ext, str) or not ext.strip():
        return None
    ext = ext.strip()
    norm = str(requested_model or "").strip().lower()
    if not norm or norm in ("chat_bot", "chat-bot", "custom_ai"):
        return None
    if norm == ext.lower() or norm.startswith("@cf/") or norm.startswith("@hf/"):
        return str(requested_model).strip()
    if norm in ("rollout", "external", "fast"):
        return ext
    return None

def _openai_completion_payload(model, content):
    text = content if isinstance(content, str) else json.dumps(content)
    est = max(1, (len(text) + 3) // 4)
    return {
        "id": "chatcmpl_" + secrets.token_hex(12),
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": text},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": 0,
            "completion_tokens": est,
            "total_tokens": est,
        },
    }

def _start_embedded_ioc_proxy(payload):
    token = "shim_ioc_" + secrets.token_hex(16)
    run_id = str(payload.get("run_id") or ("py_" + secrets.token_hex(8)))
    ai_mode = str(payload.get("ai_mode") or "api")
    answers = payload.get("answers") if isinstance(payload.get("answers"), list) else []
    rollout_answers = payload.get("rollout_answers") if isinstance(payload.get("rollout_answers"), list) else []
    routing = payload.get("routing") if isinstance(payload.get("routing"), dict) else None
    max_body = 2 * 1024 * 1024
    lock = threading.Lock()
    state = {
        "answer_idx": 0,
        "rollout_idx": 0,
        "pending_ticket": None,
        "pending_rollout": None,
    }

    class _IocHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_json(self, code, data, extra_headers=None):
            raw = json.dumps(data, default=str).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            path_only = self.path.split("?", 1)[0]
            if path_only == "/health":
                self._send_json(200, {"ok": True, "run_id": run_id, "ai_mode": ai_mode})
                return
            self._send_json(404, {"error": {"message": f"Unsupported route GET {path_only}"}})

        def do_POST(self):
            path_only = self.path.split("?", 1)[0]
            if path_only not in ("/v1/chat/completions", "/chat/completions"):
                self._send_json(404, {"error": {"message": f"Unsupported route POST {path_only}"}})
                return

            auth = str(self.headers.get("Authorization") or "")
            supplied_tok = auth[7:].strip() if auth.startswith("Bearer ") else ""
            if supplied_tok != token:
                self._send_json(401, {"error": {"message": "Invalid IoC mailbox token."}})
                return

            try:
                content_len = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                self._send_json(400, {"error": {"message": "Invalid Content-Length."}})
                return
            if content_len < 0 or content_len > max_body:
                self._send_json(413, {"error": {"message": "Request body exceeds IoC mailbox limit."}})
                return
            raw_body = self.rfile.read(content_len) if content_len > 0 else b"{}"
            try:
                body = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self._send_json(400, {"error": {"message": "Invalid JSON payload."}})
                return
            if not isinstance(body, dict):
                self._send_json(400, {"error": {"message": "JSON object body required."}})
                return

            requested_model = body.get("model") if isinstance(body.get("model"), str) else "chat_bot"
            raw_messages = body.get("messages") if isinstance(body.get("messages"), list) else []
            messages = []
            for m in raw_messages[:32]:
                if not isinstance(m, dict):
                    continue
                role = str(m.get("role") or "user")
                if role not in ("system", "user", "assistant"):
                    continue
                content = m.get("content")
                if isinstance(content, str):
                    content = content[:24000]
                messages.append({"role": role, "content": content})
            if not messages:
                self._send_json(400, {"error": {"message": "messages array is required."}})
                return

            ext_model = _should_route_externally(requested_model, routing)
            if ext_model or ai_mode == "api":
                target_model = ext_model or requested_model
                with lock:
                    ridx = state["rollout_idx"]
                    state["rollout_idx"] = ridx + 1
                    if ridx < len(rollout_answers) and isinstance(rollout_answers[ridx], str):
                        reply = rollout_answers[ridx]
                        self._send_json(200, _openai_completion_payload(target_model, reply))
                        return
                    state["pending_rollout"] = {
                        "model": target_model,
                        "messages": messages,
                        "rollout_index": ridx,
                    }
                self._send_json(
                    202,
                    {
                        "error": {
                            "type": "ioc_rollout_parked",
                            "code": "NEEDS_ROLLOUT",
                            "message": "External rollout deferred to host.",
                        }
                    },
                    {"X-Shim-IoC-Rollout": "1"},
                )
                return

            response_fmt = body.get("response_format") if isinstance(body.get("response_format"), dict) else {}
            req_fmt = "json" if response_fmt.get("type") in ("json_object", "json_schema") else "text"
            with lock:
                idx = state["answer_idx"]
                state["answer_idx"] = idx + 1
                if idx < len(answers) and isinstance(answers[idx], str):
                    supplied = answers[idx]
                    self._send_json(200, _openai_completion_payload(requested_model, supplied))
                    return
                safe_run = re.sub(r"[^a-zA-Z0-9_-]", "", run_id)[-24:] or "run"
                ticket = {
                    "ticket_id": f"tkt_{safe_run}_{idx + 1}",
                    "model_hint": requested_model[:120],
                    "required_format": req_fmt,
                    "messages": messages,
                    "step_index": idx + 1,
                }
                state["pending_ticket"] = ticket
            self._send_json(
                202,
                {
                    "error": {
                        "type": "ioc_ticket_parked",
                        "code": "NEEDS_AI",
                        "message": "IoC ticket parked for connected chat client.",
                        "ticket_id": ticket["ticket_id"],
                    }
                },
                {"X-Shim-IoC-Parked": "1"},
            )

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _IocHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{port}/v1"
    return server, base_url, token, state

def _emit_sentinel(prefix, data):
    sys.stdout.write("\n" + prefix + json.dumps(data, default=str) + "\n")
    sys.stdout.flush()

def _main():
    payload = json.loads(sys.stdin.read() or "{}")
    module_path = payload["module_path"]
    mode = payload["mode"]
    server = None
    proxy_state = None
    base_url = os.environ.get("OPENAI_BASE_URL")
    api_key = os.environ.get("OPENAI_API_KEY")

    try:
        if payload.get("embedded_ioc_proxy") and mode == "run":
            server, base_url, api_key, proxy_state = _start_embedded_ioc_proxy(payload)
            os.environ["OPENAI_BASE_URL"] = base_url
            os.environ["OPENAI_API_BASE"] = base_url
            os.environ["OPENAI_API_KEY"] = api_key

        spec = importlib.util.spec_from_file_location("shim_module", module_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        logger = _Logger()
        ctx = {
            "shim_version_id": payload.get("shim_version_id"),
            "secrets": payload.get("secrets", {}),
            "ai_mode": payload.get("ai_mode", "api"),
            "openai_base_url": base_url,
            "openai_api_key": api_key,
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

        if proxy_state and proxy_state.get("pending_rollout") is not None:
            _emit_sentinel(ROLLOUT_SENTINEL, proxy_state["pending_rollout"])
            return 0
        if proxy_state and proxy_state.get("pending_ticket") is not None:
            _emit_sentinel(TICKET_SENTINEL, proxy_state["pending_ticket"])
            return 0

        _emit_sentinel(RESULT_SENTINEL, out)
        return 0
    except Exception as exc:
        if proxy_state and proxy_state.get("pending_rollout") is not None:
            _emit_sentinel(ROLLOUT_SENTINEL, proxy_state["pending_rollout"])
            return 0
        if proxy_state and proxy_state.get("pending_ticket") is not None:
            _emit_sentinel(TICKET_SENTINEL, proxy_state["pending_ticket"])
            return 0
        err_payload = {"status": "failed", "summary": str(exc), "outputs": [], "_traceback": traceback.format_exc()[-2000:]}
        _emit_sentinel(RESULT_SENTINEL, err_payload)
        return 1
    finally:
        if server is not None:
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass

if __name__ == "__main__":
    sys.exit(_main())
`;

export interface PythonRolloutRequest {
  model: string;
  messages: ShimAiTicket["messages"];
  rollout_index: number;
}

export interface ParsedPythonHarnessOutput {
  parsed: Record<string, unknown> | null;
  ticket: ShimAiTicket | null;
  rollout: PythonRolloutRequest | null;
  logs: string[];
}

function scrubSecrets(text: string, secretValues: string[]): string {
  let out = text;
  for (const val of secretValues) {
    if (val.length >= 4) {
      out = out.split(val).join("[redacted]");
    }
  }
  return out;
}

function extractSentinelJson(stdout: string, marker: string, secretValues: string[]): Record<string, unknown> | null {
  const markerIdx = stdout.lastIndexOf(marker);
  if (markerIdx < 0) return null;
  const jsonLine = stdout.slice(markerIdx + marker.length).trim().split(/\r?\n/)[0] ?? "";
  if (!jsonLine) return null;
  try {
    return JSON.parse(scrubSecrets(jsonLine, secretValues)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parsePythonHarnessOutput(
  stdout: string,
  stderr: string,
  secretValues: string[] = [],
): ParsedPythonHarnessOutput {
  const logs: string[] = [];
  for (const line of stderr.split(/\r?\n/)) {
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

  const rolloutRaw = extractSentinelJson(stdout, "__SHIMSHIMMA_ROLLOUT__:", secretValues);
  const ticketRaw = extractSentinelJson(stdout, "__SHIMSHIMMA_TICKET__:", secretValues);
  const parsed = extractSentinelJson(stdout, "__SHIMSHIMMA_RESULT__:", secretValues);

  const rollout: PythonRolloutRequest | null =
    rolloutRaw &&
    typeof rolloutRaw.model === "string" &&
    Array.isArray(rolloutRaw.messages)
      ? {
          model: rolloutRaw.model,
          messages: rolloutRaw.messages as ShimAiTicket["messages"],
          rollout_index:
            typeof rolloutRaw.rollout_index === "number" ? rolloutRaw.rollout_index : 0,
        }
      : null;

  const ticket: ShimAiTicket | null =
    ticketRaw &&
    typeof ticketRaw.ticket_id === "string" &&
    Array.isArray(ticketRaw.messages)
      ? {
          ticket_id: ticketRaw.ticket_id,
          model_hint:
            typeof ticketRaw.model_hint === "string" ? ticketRaw.model_hint : "chat_bot",
          required_format: ticketRaw.required_format === "json" ? "json" : "text",
          messages: ticketRaw.messages as ShimAiTicket["messages"],
          step_index: typeof ticketRaw.step_index === "number" ? ticketRaw.step_index : 1,
        }
      : null;

  return { parsed, ticket, rollout, logs };
}

export function resolveAllowedPythonSecrets(declared: unknown): Record<string, string> {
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
  if (shouldUseAgentCorePython()) {
    return runPythonShimReadyInAgentCore({
      shimVersionId: args.shimVersionId,
      sourceCode: args.sourceCode,
      entrypoint: args.entrypoint,
      manifest: args.manifest,
      timeoutMs: args.timeoutMs,
    });
  }
  const envInfo = await detectPythonEnvironment();
  if (!envInfo.available) {
    return {
      ready: false,
      summary:
        "Python 3 runtime not detected on this host. Run './setup.sh agentcore' (set AGENTCORE_CODE_INTERPRETER_ID) for AWS Amplify Gen 3, or install python3 locally.",
      checks: [
        {
          name: "python_runtime",
          ok: false,
          detail: "Neither AGENTCORE_CODE_INTERPRETER_ID nor a local python3 binary is available.",
        },
      ],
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
    secrets: resolveAllowedPythonSecrets(args.manifest.secrets),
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
  if (shouldUseAgentCorePython()) {
    return runPythonShimInAgentCore({
      shimVersionId: args.shimVersionId,
      sourceCode: args.sourceCode,
      entrypoint: args.entrypoint,
      manifest: args.manifest,
      task: args.task,
      params: args.params,
      aiMode: args.aiMode,
      aiAnswers: args.aiAnswers,
      aiRunId: args.aiRunId,
      routing: args.routing,
      timeoutMs: args.timeoutMs,
    });
  }
  const secrets = resolveAllowedPythonSecrets(args.manifest.secrets);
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
  embeddedIocProxy?: boolean;
  aiAnswers?: string[];
  rolloutAnswers?: string[];
  aiRunId?: string;
  routing?: IocRoutingConfig;
}): Promise<{
  exitCode: number;
  parsed: Record<string, unknown> | null;
  ticket: ShimAiTicket | null;
  rollout: PythonRolloutRequest | null;
  logs: string[];
}> {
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
      ...(args.embeddedIocProxy
        ? {
            embedded_ioc_proxy: true,
            run_id: args.aiRunId,
            answers: args.aiAnswers ?? [],
            rollout_answers: args.rolloutAnswers ?? [],
            routing: args.routing,
          }
        : {}),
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

    const out = parsePythonHarnessOutput(result.stdout, result.stderr, secretValues);
    return {
      exitCode: result.exitCode,
      parsed: out.parsed,
      ticket: out.ticket,
      rollout: out.rollout,
      logs: out.logs,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export { invokePythonHarness as invokeLocalPythonHarnessForTests };
