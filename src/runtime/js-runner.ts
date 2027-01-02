import { getResolvedSecretSync } from "@/core/secrets-store";
// lib/js-shim-runner.ts
// Sandboxed in-process JavaScript shim runner & policy validator for AWS Amplify Gen 3.
// Executes uploaded `.js`/`.mjs` shim bundles via node:vm with no process/fs/require
// access, strict secret allowlisting (manifest.secrets minus hard denylist), and
// network hostname allowlisting (manifest.network minus private/loopback/metadata IPs).
import crypto from "node:crypto";
import vm from "node:vm";
import { emitLog, logDebug, logError, logInfo, logWarn, sanitizeLogValue, type LogLevel } from "@/core/logger";
import { assertSafeRemoteUrl, isBlockedHostname, pinnedFetch } from "@/core/net-guard";
import { isShimAiTicketYield, normalizeRawShimOutput } from "@/runtime/types";

const MAX_JS_SHIM_SOURCE_BYTES = 512 * 1024;
const PRECOMPILED_CACHE_MAX = 64;
const precompiledScriptCache = new Map<string, vm.Script>();

const FORBIDDEN_SOURCE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "process.env", pattern: /\bprocess\.env\b/ },
  { label: "child_process", pattern: /\bchild_process\b/ },
  { label: "require(", pattern: /\brequire\s*\(/ },
  { label: "dynamic import(", pattern: /\bimport\s*\(/ },
  { label: "new Function", pattern: /\bnew\s+Function\b/ },
  { label: "eval(", pattern: /\beval\s*\(/ },
];

function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function getOrCompileScript(cacheKey: string, wrappedCode: string, filename: string): vm.Script {
  const cached = precompiledScriptCache.get(cacheKey);
  if (cached) {
    precompiledScriptCache.delete(cacheKey);
    precompiledScriptCache.set(cacheKey, cached);
    return cached;
  }
  const compiled = new vm.Script(wrappedCode, { filename });
  precompiledScriptCache.set(cacheKey, compiled);
  if (precompiledScriptCache.size > PRECOMPILED_CACHE_MAX) {
    const oldest = precompiledScriptCache.keys().next().value;
    if (oldest !== undefined) precompiledScriptCache.delete(oldest);
  }
  return compiled;
}

export function precheckJsShimSource(
  sourceCode: string,
  entrypoint = "index.mjs",
): { ok: boolean; errors: string[]; cacheKey?: string } {
  const errors: string[] = [];
  if (!sourceCode || !sourceCode.trim()) {
    return { ok: false, errors: ["JS shim source code is empty."] };
  }
  const byteLen = Buffer.byteLength(sourceCode, "utf-8");
  if (byteLen > MAX_JS_SHIM_SOURCE_BYTES) {
    errors.push(`JS shim source exceeds ${MAX_JS_SHIM_SOURCE_BYTES} bytes (${byteLen} bytes).`);
  }
  const stripped = stripJsComments(sourceCode);
  for (const rule of FORBIDDEN_SOURCE_PATTERNS) {
    if (rule.pattern.test(stripped)) {
      errors.push(
        `Forbidden sandbox pattern '${rule.label}' detected. Custom shims run inside node:vm without Node host APIs.`,
      );
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  try {
    const normalized = normalizeJsShimSource(sourceCode);
    const wrapped = `(async () => {\n${normalized}\n})()`;
    const cacheKey = crypto
      .createHash("sha256")
      .update(`${entrypoint}\0${sourceCode}`)
      .digest("hex");
    getOrCompileScript(`precheck:${cacheKey}`, wrapped, entrypoint);
    return { ok: true, errors: [], cacheKey };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`Syntax error in ${entrypoint}: ${msg}`] };
  }
}

const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const DENIED_EXACT_SECRETS = new Set([
  "AGENTCORE_BRIDGE_ACCESS_KEY_ID",
  "AGENTCORE_BRIDGE_SECRET_ACCESS_KEY",
  "CODEBUILD_BRIDGE_ACCESS_KEY_ID",
  "CODEBUILD_BRIDGE_SECRET_ACCESS_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DATABASE_URL",
  "DB_CONNECTION_STRING",
  "AMPLIFY_DATABASE_URL",
  "PGPASSWORD",
  "PGUSER",
  "PGHOST",
  "BUCKET_NAME",
  "S3_BUCKET",
  "GOOGLE_CLIENT_SECRET",
  "YOUTUBE_CLIENT_SECRET",
  "OPERATOR_AUTH_PASSWORD",
  "OPERATOR_SESSION_SECRET",
  "SESSION_SECRET",
  "NEXTAUTH_SECRET",
  "MCP_OAUTH_SECRET",
  "MCP_BEARER_TOKEN",
  "COGNITO_CLIENT_SECRET",
  "CRON_SECRET",
  "SECRET_ENCRYPTION_KEY",
]);
const DENIED_SECRET_PATTERNS = [
  /REFRESH_TOKEN/i,
  /^AWS_/,
  /^AMPLIFY_/,
  /^AGENTCORE_/,
  /^BEDROCK_/i,
  /^POLLY_BRIDGE_/,
  /^BEDROCK_BRIDGE_/,
  /WEBHOOK/i,
];

function isAllowedSecretName(name: string): boolean {
  if (!SECRET_NAME_PATTERN.test(name)) return false;
  if (DENIED_EXACT_SECRETS.has(name)) return false;
  return !DENIED_SECRET_PATTERNS.some((re) => re.test(name));
}

export function validateShimSecretsPolicy(declared: unknown): {
  valid: boolean;
  deniedSecrets: string[];
  invalidNames: string[];
} {
  const deniedSecrets: string[] = [];
  const invalidNames: string[] = [];
  if (!Array.isArray(declared)) {
    return { valid: true, deniedSecrets, invalidNames };
  }
  for (const raw of declared) {
    if (typeof raw !== "string" || !raw.trim()) {
      invalidNames.push(String(raw));
      continue;
    }
    const name = raw.trim();
    if (!SECRET_NAME_PATTERN.test(name)) {
      invalidNames.push(name);
    } else if (!isAllowedSecretName(name)) {
      deniedSecrets.push(name);
    }
  }
  return {
    valid: deniedSecrets.length === 0 && invalidNames.length === 0,
    deniedSecrets,
    invalidNames,
  };
}

export function validateShimNetworkPolicy(rawNetwork: unknown): {
  valid: boolean;
  blockedHosts: string[];
  invalidEntries: string[];
} {
  const blockedHosts: string[] = [];
  const invalidEntries: string[] = [];
  if (!Array.isArray(rawNetwork)) {
    return { valid: true, blockedHosts, invalidEntries };
  }
  for (const raw of rawNetwork) {
    if (typeof raw !== "string" || !raw.trim()) {
      invalidEntries.push(String(raw));
      continue;
    }
    const trimmed = raw.trim();
    try {
      const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        invalidEntries.push(trimmed);
      } else if (isBlockedHostname(url.hostname)) {
        blockedHosts.push(url.hostname.toLowerCase());
      }
    } catch {
      invalidEntries.push(trimmed);
    }
  }
  return {
    valid: blockedHosts.length === 0 && invalidEntries.length === 0,
    blockedHosts,
    invalidEntries,
  };
}

function extractAllowedHostnames(rawNetwork: unknown): Set<string> {
  const hosts = new Set<string>();
  if (!Array.isArray(rawNetwork)) return hosts;
  for (const entry of rawNetwork) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
      if (url.hostname) hosts.add(url.hostname.toLowerCase());
    } catch {
      hosts.add(trimmed.toLowerCase());
    }
  }
  return hosts;
}

function buildFilteredSecrets(declared: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(declared)) return out;
  for (const rawName of declared) {
    if (typeof rawName !== "string") continue;
    const name = rawName.trim();
    if (!isAllowedSecretName(name)) continue;
    const val = getResolvedSecretSync(name);
    if (typeof val === "string" && val.length > 0) {
      out[name] = val;
    }
  }
  return out;
}

const MAX_REDIRECT_HOPS = 3;
const MAX_OUTPUT_ITEMS = 20;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function wrapSandboxedResponse(resp: Response, url: string) {
  const headerEntries: Array<[string, string]> = [];
  resp.headers.forEach((value, key) => {
    headerEntries.push([key, value]);
  });
  const headerMap = new Map(headerEntries.map(([k, v]) => [k.toLowerCase(), v]));
  const headersFacade = Object.freeze(
    Object.assign(Object.create(null), {
      get: (name: string) => headerMap.get(String(name).toLowerCase()) ?? null,
      has: (name: string) => headerMap.has(String(name).toLowerCase()),
    }),
  );
  return Object.freeze(
    Object.assign(Object.create(null), {
      ok: resp.ok,
      status: resp.status,
      statusText: resp.statusText,
      url,
      headers: headersFacade,
      text: () => resp.text(),
      json: () => resp.json(),
      arrayBuffer: () => resp.arrayBuffer(),
    }),
  );
}

function buildSandboxedFetch(allowedHosts: Set<string>, timeoutMs: number) {
  return async (input: string | URL, init?: RequestInit) => {
    const reqTimeoutMs = Math.min(timeoutMs, 40_000);
    let currentUrl = await assertSafeRemoteUrl(
      typeof input === "string" ? input : input.toString(),
      { allowedHosts, checkDns: true },
    );
    let currentInit: RequestInit = {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      redirect: "manual",
      signal: init?.signal ?? AbortSignal.timeout(reqTimeoutMs),
    };

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const resp = await pinnedFetch(currentUrl.toString(), currentInit, {
        allowedHosts,
        timeoutMs: reqTimeoutMs,
      });
      if (!REDIRECT_STATUSES.has(resp.status)) {
        return wrapSandboxedResponse(resp, currentUrl.toString());
      }
      const location = resp.headers.get("location");
      if (!location) {
        return wrapSandboxedResponse(resp, currentUrl.toString());
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(`REDIRECT_LIMIT: Exceeded max ${MAX_REDIRECT_HOPS} redirect hops.`);
      }
      const nextUrl = await assertSafeRemoteUrl(
        new URL(location, currentUrl).toString(),
        { allowedHosts, checkDns: true },
      );
      currentUrl = nextUrl;
      if (resp.status === 303) {
        const nextHeaders = new Headers(currentInit.headers);
        nextHeaders.delete("content-length");
        nextHeaders.delete("content-type");
        currentInit = {
          ...currentInit,
          method: "GET",
          body: undefined,
          headers: nextHeaders,
        };
      }
    }

    throw new Error(`REDIRECT_LIMIT: Exceeded max ${MAX_REDIRECT_HOPS} redirect hops.`);
  };
}

function normalizeJsShimSource(sourceCode: string): string {
  return sourceCode
    .replace(/export\s+async\s+function\s+run\b/g, "async function run")
    .replace(/export\s+function\s+run\b/g, "function run")
    .replace(/export\s+async\s+function\s+ready\b/g, "async function ready")
    .replace(/export\s+function\s+ready\b/g, "function ready")
    .replace(/export\s+const\s+run\s*=/g, "const run =")
    .replace(/export\s+const\s+ready\s*=/g, "const ready =")
    .replace(/export\s+default\s+async\s+function\b/g, "const __defaultRun = async function")
    .replace(/export\s+default\s+function\b/g, "const __defaultRun = function")
    .replace(/export\s+default\s+/g, "const __defaultRun = ");
}

function createSandboxGlobals(args: {
  secrets: Record<string, string>;
  fetchImpl: (input: string | URL, init?: RequestInit) => Promise<unknown>;
  logs: string[];
  inputJson?: string;
  shimVersionId?: string;
  task?: string;
  phase?: "ready" | "run";
  aiRequest?: (request: unknown, apiCall: unknown) => Promise<string>;
  aiMode?: "api" | "custom_ai";
}): Record<string, unknown> {
  const secretValues = Object.values(args.secrets).filter(
    (v): v is string => typeof v === "string" && v.length >= 6,
  );
  const capture =
    (level: LogLevel) =>
    (...parts: unknown[]) => {
      const sanitizedParts = parts.map((p) => sanitizeLogValue(p, 0, secretValues));
      const rendered = sanitizedParts
        .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
        .join(" ")
        .slice(0, 500);
      if (args.logs.length < 100) {
        args.logs.push(`[${level}] ${rendered}`);
      }
      const first = sanitizedParts[0];
      const message =
        typeof first === "string"
          ? first.slice(0, 400)
          : rendered.slice(0, 400);
      const extra =
        sanitizedParts.length === 2 &&
        sanitizedParts[1] &&
        typeof sanitizedParts[1] === "object" &&
        !Array.isArray(sanitizedParts[1])
          ? (sanitizedParts[1] as Record<string, unknown>)
          : sanitizedParts.length > 1
            ? { args: sanitizedParts.slice(1) }
            : undefined;
      emitLog(
        level,
        "shim.js.log",
        {
          component: "shim.sandbox",
          ...(args.shimVersionId ? { shim: args.shimVersionId } : {}),
          ...(args.task ? { task: args.task } : {}),
          ...(args.phase ? { phase: args.phase } : {}),
          message,
          ...(extra ? { fields: extra } : {}),
        },
        { redactValues: secretValues },
      );
    };
  // Use null-prototype frozen objects & omit host-realm built-in constructors
  // (Object, Function, Array, JSON, Promise, etc.) so the VM uses its own realm
  // intrinsics and cannot traverse to host Function/process.
  const frozenSecrets = Object.freeze(Object.assign(Object.create(null), args.secrets));
  const frozenLogger = Object.freeze(
    Object.assign(Object.create(null), {
      trace: capture("trace"),
      debug: capture("debug"),
      info: capture("info"),
      warn: capture("warn"),
      error: capture("error"),
    }),
  );
  const frozenCtx = Object.freeze(
    Object.assign(Object.create(null), {
      shim_version_id: args.shimVersionId ?? null,
      secrets: frozenSecrets,
      fetch: args.fetchImpl,
      request_ai: args.aiRequest,
      ai_mode: args.aiMode ?? "api",
      log: capture("info"),
      logger: frozenLogger,
    }),
  );
  return {
    ...(args.inputJson !== undefined ? { __inputJson: args.inputJson } : {}),
    ctx: frozenCtx,
    secrets: frozenSecrets,
    fetch: args.fetchImpl,
    console: Object.freeze(
      Object.assign(Object.create(null), {
        trace: capture("trace"),
        debug: capture("debug"),
        log: capture("info"),
        info: capture("info"),
        warn: capture("warn"),
        error: capture("error"),
      }),
    ),
    URL,
    URLSearchParams,
    Headers,
    AbortController,
    AbortSignal,
    TextEncoder,
    TextDecoder,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
  };
}

export interface JsShimOutputItem {
  name: string;
  mime_type?: string;
  inline_value?: unknown;
  data_base64?: string;
}

export interface JsShimRunResult {
  status: "succeeded" | "failed";
  summary: string;
  outputs: JsShimOutputItem[];
  metrics: Record<string, unknown>;
  logs: string[];
  error?: string;
}

export interface JsShimReadyCheckResult {
  compiled: boolean;
  hasReadyHook: boolean;
  hasRunExport: boolean;
  readyHookPassed: boolean;
  readySummary?: string;
  readyChecks: Array<{ name: string; ok: boolean; detail?: string }>;
  logs: string[];
  error?: string;
}

export function isJsShimEntrypoint(entrypoint: string | null | undefined): boolean {
  const low = (entrypoint ?? "").trim().toLowerCase();
  return low.endsWith(".js") || low.endsWith(".mjs");
}

export async function runJsShimReadyCheck(args: {
  shimVersionId?: string;
  sourceCode: string;
  entrypoint: string;
  manifest: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<JsShimReadyCheckResult> {
  const timeoutMs = Math.min(Math.max(Math.round(args.timeoutMs ?? 5_000), 500), 10_000);
  const logs: string[] = [];
  const allowedHosts = extractAllowedHostnames(args.manifest.network);
  const secrets = buildFilteredSecrets(args.manifest.secrets);
  const sandboxedFetch = buildSandboxedFetch(allowedHosts, timeoutMs);
  const normalizedSource = normalizeJsShimSource(args.sourceCode);

  const contextObj = createSandboxGlobals({
    secrets,
    fetchImpl: sandboxedFetch,
    logs,
    shimVersionId: args.shimVersionId,
    phase: "ready",
  });

  const precheck = precheckJsShimSource(args.sourceCode, args.entrypoint || "index.mjs");
  if (!precheck.ok) {
    return {
      compiled: false,
      hasReadyHook: false,
      hasRunExport: false,
      readyHookPassed: false,
      readyChecks: [],
      logs,
      error: precheck.errors.join(" "),
    };
  }

  try {
    const context = vm.createContext(Object.assign(Object.create(null), contextObj), {
      codeGeneration: { strings: false, wasm: false },
    });
    const wrapped = `(async () => {
${normalizedSource}
const __runFn = (typeof run === "function") ? run : (typeof __defaultRun === "function" ? __defaultRun : null);
const __readyFn = (typeof ready === "function") ? ready : null;
if (!__runFn) {
  return { compiled: true, hasRunExport: false, hasReadyHook: Boolean(__readyFn), readyHookPassed: false, error: "JS shim must export async function run(input, ctx)." };
}
if (!__readyFn) {
  return { compiled: true, hasRunExport: true, hasReadyHook: false, readyHookPassed: true };
}
const __res = await __readyFn(ctx);
return { compiled: true, hasRunExport: true, hasReadyHook: true, hookResult: __res };
})()`;

    const script = getOrCompileScript(
      `ready:${precheck.cacheKey ?? args.entrypoint}`,
      wrapped,
      args.entrypoint || "index.mjs",
    );
    const execPromise = Promise.resolve(
      script.runInContext(context, {
        timeout: Math.min(timeoutMs, 5_000),
      }),
    );
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const timerPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(
        () => reject(new Error(`ready() check timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      timerId.unref?.();
    });

    const outcome = (await Promise.race([execPromise, timerPromise]).finally(() => {
      if (timerId) clearTimeout(timerId);
    })) as {
      compiled: boolean;
      hasRunExport: boolean;
      hasReadyHook: boolean;
      readyHookPassed?: boolean;
      error?: string;
      hookResult?: unknown;
    };

    if (!outcome.hasRunExport) {
      logWarn("shim.js.ready_check", {
        component: "shim.sandbox",
        shim: args.shimVersionId,
        ok: false,
        reason: "missing_run_export",
      });
      return {
        compiled: true,
        hasReadyHook: outcome.hasReadyHook,
        hasRunExport: false,
        readyHookPassed: false,
        readyChecks: [],
        logs,
        error: outcome.error ?? "Missing run(input, ctx) export.",
      };
    }

    if (!outcome.hasReadyHook) {
      logDebug("shim.js.ready_check", {
        component: "shim.sandbox",
        shim: args.shimVersionId,
        ok: true,
        has_ready_hook: false,
      });
      return {
        compiled: true,
        hasReadyHook: false,
        hasRunExport: true,
        readyHookPassed: true,
        readySummary: "Compiled cleanly (no ready(ctx) hook declared).",
        readyChecks: [],
        logs,
      };
    }

    const hr = outcome.hookResult;
    if (hr === true || hr === undefined) {
      logDebug("shim.js.ready_check", {
        component: "shim.sandbox",
        shim: args.shimVersionId,
        ok: true,
        has_ready_hook: true,
      });
      return {
        compiled: true,
        hasReadyHook: true,
        hasRunExport: true,
        readyHookPassed: true,
        readySummary: "ready(ctx) passed.",
        readyChecks: [],
        logs,
      };
    }
    if (hr === false) {
      logWarn("shim.js.ready_check", {
        component: "shim.sandbox",
        shim: args.shimVersionId,
        ok: false,
        has_ready_hook: true,
      });
      return {
        compiled: true,
        hasReadyHook: true,
        hasRunExport: true,
        readyHookPassed: false,
        readySummary: "ready(ctx) returned false.",
        readyChecks: [],
        logs,
        error: "ready(ctx) returned false.",
      };
    }
    if (hr && typeof hr === "object" && !Array.isArray(hr)) {
      const rec = hr as Record<string, unknown>;
      const passed = rec.ready !== false;
      const checks = Array.isArray(rec.checks)
        ? rec.checks
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
            .map((c) => ({
              name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : "check",
              ok: Boolean(c.ok),
              ...(typeof c.detail === "string" ? { detail: c.detail.slice(0, 240) } : {}),
            }))
        : [];
      const summary =
        typeof rec.summary === "string" && rec.summary.trim()
          ? rec.summary.trim().slice(0, 240)
          : passed
            ? "ready(ctx) passed."
            : "ready(ctx) reported not ready.";
      if (passed) {
        logDebug("shim.js.ready_check", {
          component: "shim.sandbox",
          shim: args.shimVersionId,
          ok: true,
          has_ready_hook: true,
          checks: checks.length,
        });
      } else {
        logWarn("shim.js.ready_check", {
          component: "shim.sandbox",
          shim: args.shimVersionId,
          ok: false,
          has_ready_hook: true,
          summary,
        });
      }
      return {
        compiled: true,
        hasReadyHook: true,
        hasRunExport: true,
        readyHookPassed: passed,
        readySummary: summary,
        readyChecks: checks,
        logs,
        ...(passed ? {} : { error: summary }),
      };
    }

    logDebug("shim.js.ready_check", {
      component: "shim.sandbox",
      shim: args.shimVersionId,
      ok: true,
      has_ready_hook: true,
    });
    return {
      compiled: true,
      hasReadyHook: true,
      hasRunExport: true,
      readyHookPassed: true,
      readySummary: "ready(ctx) passed.",
      readyChecks: [],
      logs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logWarn("shim.js.ready_check", {
      component: "shim.sandbox",
      shim: args.shimVersionId,
      ok: false,
      error: msg,
    });
    return {
      compiled: false,
      hasReadyHook: false,
      hasRunExport: false,
      readyHookPassed: false,
      readyChecks: [],
      logs,
      error: msg,
    };
  }
}

export async function runJsShimInAmplify(args: {
  shimVersionId?: string;
  sourceCode: string;
  entrypoint: string;
  manifest: Record<string, unknown>;
  task: string;
  params: Record<string, unknown>;
  aiRequest?: (request: unknown, apiCall: unknown) => Promise<string>;
  aiMode?: "api" | "custom_ai";
  timeoutMs?: number;
}): Promise<JsShimRunResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.min(Math.max(Math.round(args.timeoutMs ?? 45_000), 1_000), 45_000);
  const logs: string[] = [];
  const allowedHosts = extractAllowedHostnames(args.manifest.network);
  const secrets = buildFilteredSecrets(args.manifest.secrets);
  const sandboxedFetch = buildSandboxedFetch(allowedHosts, timeoutMs);
  const normalizedSource = normalizeJsShimSource(args.sourceCode);

  const contextObj = createSandboxGlobals({
    secrets,
    fetchImpl: sandboxedFetch,
    logs,
    inputJson: JSON.stringify({ task: args.task, params: args.params }),
    shimVersionId: args.shimVersionId,
    task: args.task,
    phase: "run",
    aiRequest: args.aiRequest,
    aiMode: args.aiMode,
  });

  logDebug("shim.js.exec.start", {
    component: "shim.sandbox",
    shim: args.shimVersionId,
    task: args.task,
    entrypoint: args.entrypoint,
    timeout_ms: timeoutMs,
  });

  const precheck = precheckJsShimSource(args.sourceCode, args.entrypoint || "shim.js");
  if (!precheck.ok) {
    logWarn("shim.js.exec.precheck_failed", {
      component: "shim.sandbox",
      shim: args.shimVersionId,
      task: args.task,
      errors: precheck.errors,
    });
    return {
      status: "failed",
      summary: precheck.errors[0] ?? "JS shim precheck failed.",
      outputs: [],
      metrics: {},
      logs,
      error: precheck.errors.join(" "),
    };
  }

  try {
    const context = vm.createContext(Object.assign(Object.create(null), contextObj), {
      codeGeneration: { strings: false, wasm: false },
    });
    const wrapped = `(async () => {\nconst input = JSON.parse(__inputJson);\n${normalizedSource}\nconst __fn = (typeof run === "function") ? run : (typeof __defaultRun === "function" ? __defaultRun : null);\nif (!__fn) { throw new Error("JS shim must define async function run(input, ctx)."); }\nreturn await __fn(input, ctx);\n})()`;
    const script = getOrCompileScript(
      `run:${precheck.cacheKey ?? args.entrypoint}`,
      wrapped,
      args.entrypoint || "shim.js",
    );
    const execPromise = Promise.resolve(
      script.runInContext(context, {
        timeout: Math.min(timeoutMs, 15_000),
      }),
    );

    let timerId: ReturnType<typeof setTimeout> | undefined;
    const timerPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(() => reject(new Error(`JS shim timed out after ${timeoutMs}ms`)), timeoutMs);
      timerId.unref?.();
    });

    const raw = (await Promise.race([execPromise, timerPromise]).finally(() => {
      if (timerId) clearTimeout(timerId);
    })) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") {
      return {
        status: "succeeded",
        summary: `JS shim '${args.task}' completed`,
        outputs: raw === undefined ? [] : [{ name: "result.json", mime_type: "application/json", inline_value: raw }],
        metrics: {},
        logs,
      };
    }

    const status = raw.status === "failed" ? "failed" : "succeeded";
    const summary =
      typeof raw.summary === "string" && raw.summary.trim()
        ? raw.summary.trim().slice(0, 240)
        : `JS shim '${args.task}' ${status}`;
    const rawOutputs = Array.isArray(raw.outputs)
      ? raw.outputs.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
      : [];
    if (rawOutputs.length > MAX_OUTPUT_ITEMS) {
      return {
        status: "failed",
        summary: `JS shim exceeded max ${MAX_OUTPUT_ITEMS} outputs (got ${rawOutputs.length}).`,
        outputs: [],
        metrics: {},
        logs,
        error: `OUTPUT_LIMIT: ${rawOutputs.length} outputs exceeds max ${MAX_OUTPUT_ITEMS}.`,
      };
    }
    const outputs: JsShimOutputItem[] = [];
    for (let idx = 0; idx < rawOutputs.length; idx++) {
      const o = rawOutputs[idx];
      if (!o) continue;
      const normalized = normalizeRawShimOutput(o, idx);
      const name = normalized.name;
      if (normalized.data_base64 !== undefined) {
        const estBytes = Math.floor((normalized.data_base64.length * 3) / 4);
        if (estBytes > MAX_OUTPUT_BYTES) {
          return {
            status: "failed",
            summary: `Output '${name}' exceeds max ${MAX_OUTPUT_BYTES} bytes.`,
            outputs: [],
            metrics: {},
            logs,
            error: `OUTPUT_TOO_LARGE: '${name}' decoded size (~${estBytes} bytes) exceeds 10 MB limit.`,
          };
        }
      } else if (normalized.inline_value !== undefined) {
        const serialized =
          typeof normalized.inline_value === "string"
            ? normalized.inline_value
            : JSON.stringify(normalized.inline_value ?? null);
        const byteLen = Buffer.byteLength(serialized, "utf-8");
        if (byteLen > MAX_OUTPUT_BYTES) {
          return {
            status: "failed",
            summary: `Output '${name}' exceeds max ${MAX_OUTPUT_BYTES} bytes.`,
            outputs: [],
            metrics: {},
            logs,
            error: `OUTPUT_TOO_LARGE: '${name}' serialized size (${byteLen} bytes) exceeds 10 MB limit.`,
          };
        }
      }
      outputs.push({
        name: normalized.name,
        mime_type: typeof o.mime_type === "string" && o.mime_type.trim() ? normalized.mime_type : normalized.data_base64 !== undefined ? normalized.mime_type : undefined,
        inline_value: normalized.inline_value,
        data_base64: normalized.data_base64,
      });
    }
    const metrics =
      raw.metrics && typeof raw.metrics === "object" && !Array.isArray(raw.metrics)
        ? (raw.metrics as Record<string, unknown>)
        : {};

    logInfo("shim.js.exec.complete", {
      component: "shim.sandbox",
      shim: args.shimVersionId,
      task: args.task,
      status,
      output_count: outputs.length,
      log_count: logs.length,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return { status, summary, outputs, metrics, logs };
  } catch (err) {
    if (isShimAiTicketYield(err)) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    logError("shim.js.exec.failed", err, {
      component: "shim.sandbox",
      shim: args.shimVersionId,
      task: args.task,
      log_count: logs.length,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return {
      status: "failed",
      summary: `JS shim error: ${msg}`.slice(0, 240),
      outputs: [],
      metrics: {},
      logs,
      error: msg,
    };
  }
}
