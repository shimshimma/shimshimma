// src/runtime/engines/cloudflare.ts
// Server-side Cloudflare Workers AI bridge using Amplify Gen 3 secrets
// (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, optional CLOUDFLARE_API_BASE_URL /
// CLOUDFLARE_DEFAULT_MODEL). Never exposes raw API tokens or full account IDs.
import crypto from "node:crypto";
import { createLogger } from "@/core/logger";
import { pinnedFetch } from "@/core/net-guard";
import { fetchWithSmartRetry } from "@/core/retry";
import { getResolvedSecretSync } from "@/core/secrets-store";

const DEFAULT_API_BASE_URL = "https://api.cloudflare.com/client/v4";
const DEFAULT_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const REQUEST_TIMEOUT_MS = 60_000;
const CONCURRENCY_BATCH_SIZE = 5;
const MODEL_ID_PATTERN = /^@(?:cf|hf)\/[a-z0-9._-]+\/[a-z0-9._-]+$/i;
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{16,64}$/i;

export const MAX_CLOUDFLARE_COMPARE_MODELS = 10;

const log = createLogger("engine.cloudflare");

export const CURATED_CLOUDFLARE_MODELS = [
  {
    id: "@cf/meta/llama-3.1-8b-instruct-fast",
    name: "Llama 3.1 8B Instruct (Fast)",
    task: "Text Generation",
    description: "Fast, low-cost 8B instruction model for testing and quick replies.",
  },
  {
    id: "@cf/meta/llama-3.2-3b-instruct",
    name: "Llama 3.2 3B Instruct",
    task: "Text Generation",
    description: "Compact, fast 3B instruction model.",
  },
  {
    id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    name: "Llama 3.3 70B Instruct (FP8 Fast)",
    task: "Text Generation",
    description: "Fast 70B general-purpose instruction model on Cloudflare Workers AI.",
  },
  {
    id: "@cf/meta/llama-4-scout-17b-16e-instruct",
    name: "Llama 4 Scout 17B 16E Instruct",
    task: "Text Generation",
    description: "Multimodal Mixture-of-Experts Llama 4 Scout instruction model.",
  },
  {
    id: "@cf/openai/gpt-oss-120b",
    name: "GPT-OSS 120B",
    task: "Text Generation",
    description: "Open-weights 120B reasoning and chat model.",
  },
  {
    id: "@cf/openai/gpt-oss-20b",
    name: "GPT-OSS 20B",
    task: "Text Generation",
    description: "Compact open-weights 20B model for low-latency tasks.",
  },
  {
    id: "@cf/google/gemma-4-26b-a4b-it",
    name: "Gemma 4 26B A4B IT",
    task: "Text Generation",
    description: "Google Gemma 4 instruction-tuned model on Workers AI.",
  },
  {
    id: "@cf/qwen/qwen2.5-coder-32b-instruct",
    name: "Qwen2.5 Coder 32B Instruct",
    task: "Text Generation",
    description: "Strong code generation and debugging model.",
  },
  {
    id: "@cf/qwen/qwen3.8-27b",
    name: "Qwen3.8 27B",
    task: "Text Generation",
    description: "Dense general-purpose Qwen instruction model.",
  },
  {
    id: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash",
    task: "Text Generation",
    description: "Fast DeepSeek instruction and reasoning model.",
  },
  {
    id: "@cf/mistralai/mistral-small-3.1-24b-instruct",
    name: "Mistral Small 3.1 24B Instruct",
    task: "Text Generation",
    description: "Balanced 24B Mistral instruction model.",
  },
  {
    id: "@cf/zai-org/glm-4.7-flash",
    name: "GLM 4.7 Flash",
    task: "Text Generation",
    description: "Low-latency GLM instruction model.",
  },
] as const;

export interface CloudflareModelSummary {
  id: string;
  name: string;
  task: string | null;
  description: string | null;
  source: "live" | "curated";
}

export interface CloudflareChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CloudflareChatResult {
  model_requested: string;
  model_used: string;
  ok: boolean;
  reply: string;
  latency_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  finish_reason: string;
  error?: string;
}

export interface CloudflareKeyStatus {
  configured: boolean;
  valid: boolean;
  account_configured: boolean;
  default_model: string;
  token_status?: string;
  token_id?: string;
  error?: string;
}

const isMock = () => process.env.MOCK_AWS_BRIDGE === "true";

function apiToken(): string {
  return getResolvedSecretSync("CLOUDFLARE_API_TOKEN");
}

function accountId(): string {
  return getResolvedSecretSync("CLOUDFLARE_ACCOUNT_ID");
}

export function getCloudflareApiBaseUrl(): string {
  const raw = (process.env.CLOUDFLARE_API_BASE_URL ?? DEFAULT_API_BASE_URL).trim();
  return raw.replace(/\/+$/, "") || DEFAULT_API_BASE_URL;
}

export function getCloudflareDefaultModel(): string {
  const raw = (process.env.CLOUDFLARE_DEFAULT_MODEL ?? DEFAULT_MODEL).trim();
  return isValidCloudflareModelId(raw) ? raw : DEFAULT_MODEL;
}

export function isValidCloudflareModelId(modelId: string): boolean {
  const clean = modelId.trim();
  if (!clean || clean.length > 160 || clean.includes("..")) return false;
  return MODEL_ID_PATTERN.test(clean);
}

export function isValidCloudflareAccountId(id: string): boolean {
  return ACCOUNT_ID_PATTERN.test(id.trim());
}

export function getMissingCloudflareEnvVars(): string[] {
  const missing: string[] = [];
  if (!apiToken()) missing.push("CLOUDFLARE_API_TOKEN");
  if (!accountId()) missing.push("CLOUDFLARE_ACCOUNT_ID");
  return missing;
}

export function isCloudflareConfigured(): boolean {
  return isMock() || getMissingCloudflareEnvVars().length === 0;
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${apiToken()}`,
    ...extra,
  };
}

function allowedHostForBase(baseUrl: string): Set<string> {
  try {
    return new Set([new URL(baseUrl).hostname.toLowerCase()]);
  } catch {
    return new Set(["api.cloudflare.com"]);
  }
}

function encodeModelPath(modelId: string): string {
  return modelId
    .trim()
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function extractCfError(parsed: Record<string, unknown> | null, fallback: string): string {
  if (!parsed) return fallback;
  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  if (errors.length > 0 && errors[0] && typeof errors[0] === "object") {
    const first = errors[0] as { message?: unknown; code?: unknown };
    if (typeof first.message === "string" && first.message.trim()) {
      return typeof first.code === "number"
        ? `[${first.code}] ${first.message.trim()}`
        : first.message.trim();
    }
  }
  const errObj = parsed.error;
  if (errObj && typeof errObj === "object" && "message" in errObj) {
    const msg = (errObj as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  if (typeof errObj === "string" && errObj.trim()) return errObj.trim();
  return fallback;
}

export async function listCloudflareModels(opts?: {
  live?: boolean;
  task?: string;
  search?: string;
  limit?: number;
}): Promise<{
  source: "live" | "curated" | "mock";
  total_available: number;
  models: CloudflareModelSummary[];
  live_error?: string;
}> {
  const limit = Math.min(Math.max(Math.round(opts?.limit ?? 100), 1), 500);
  const taskFilter = opts?.task?.trim() ?? "";
  const search = opts?.search?.trim().toLowerCase() ?? "";

  const applyFilters = (items: CloudflareModelSummary[]) =>
    items.filter((m) => {
      if (taskFilter && !(m.task ?? "").toLowerCase().includes(taskFilter.toLowerCase())) {
        return false;
      }
      if (search) {
        const hay = `${m.id} ${m.name} ${m.task ?? ""} ${m.description ?? ""}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

  const curated: CloudflareModelSummary[] = CURATED_CLOUDFLARE_MODELS.map((m) => ({
    id: m.id,
    name: m.name,
    task: m.task,
    description: m.description,
    source: "curated",
  }));

  if (isMock()) {
    const filtered = applyFilters(curated);
    return { source: "mock", total_available: filtered.length, models: filtered.slice(0, limit) };
  }

  if (opts?.live === false) {
    const filtered = applyFilters(curated);
    return { source: "curated", total_available: filtered.length, models: filtered.slice(0, limit) };
  }

  if (getMissingCloudflareEnvVars().length > 0) {
    const filtered = applyFilters(curated);
    return {
      source: "curated",
      total_available: filtered.length,
      models: filtered.slice(0, limit),
      live_error: "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not configured.",
    };
  }

  const base = getCloudflareApiBaseUrl();
  const acct = accountId();
  if (!isValidCloudflareAccountId(acct)) {
    const filtered = applyFilters(curated);
    return {
      source: "curated",
      total_available: filtered.length,
      models: filtered.slice(0, limit),
      live_error: "CLOUDFLARE_ACCOUNT_ID format is invalid (expected hex string).",
    };
  }

  const startedAt = Date.now();
  const params = new URLSearchParams({ per_page: String(Math.min(limit, 100)) });
  if (taskFilter) params.set("task", taskFilter);
  if (search) params.set("search", opts?.search?.trim() ?? "");
  const url = `${base}/accounts/${encodeURIComponent(acct)}/ai/models/search?${params.toString()}`;

  log.debug("cloudflare.list_models.start", { task: taskFilter || undefined, limit });

  try {
    const resp = await fetchWithSmartRetry(() => pinnedFetch(
      url,
      { method: "GET", headers: authHeaders({ Accept: "application/json" }) },
      { allowedHosts: allowedHostForBase(base), timeoutMs: 20_000 },
    ), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 8_000, label: "cloudflare.1" });
    const parsed = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!resp.ok || parsed?.success === false) {
      const errMsg = extractCfError(parsed, `HTTP ${resp.status}`);
      log.warn("cloudflare.list_models.fallback", {
        status: resp.status,
        error: errMsg,
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
      const filtered = applyFilters(curated);
      return {
        source: "curated",
        total_available: filtered.length,
        models: filtered.slice(0, limit),
        live_error: `Cloudflare models search failed: ${errMsg}`,
      };
    }

    const rawList = Array.isArray(parsed?.result) ? (parsed.result as Array<Record<string, unknown>>) : [];
    const liveModels: CloudflareModelSummary[] = [];
    for (const item of rawList) {
      const id = typeof item.name === "string" ? item.name.trim() : "";
      if (!id) continue;
      const taskObj =
        item.task && typeof item.task === "object"
          ? (item.task as { name?: unknown })
          : null;
      const taskName =
        typeof taskObj?.name === "string"
          ? taskObj.name.trim()
          : typeof item.task === "string"
            ? item.task.trim()
            : null;
      const desc = typeof item.description === "string" ? item.description.trim() : null;
      liveModels.push({
        id,
        name: id,
        task: taskName,
        description: desc,
        source: "live",
      });
    }

    const filtered = applyFilters(liveModels);
    log.info("cloudflare.list_models.complete", {
      count: filtered.length,
      total: liveModels.length,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return {
      source: "live",
      total_available: filtered.length,
      models: filtered.slice(0, limit),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log.warn("cloudflare.list_models.fallback", {
      error: errMsg,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    const filtered = applyFilters(curated);
    return {
      source: "curated",
      total_available: filtered.length,
      models: filtered.slice(0, limit),
      live_error: errMsg,
    };
  }
}

export async function callCloudflareChat(args: {
  model?: string;
  prompt?: string;
  messages?: CloudflareChatMessage[];
  system?: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  responseFormat?: Record<string, unknown>;
}): Promise<CloudflareChatResult> {
  const started = Date.now();
  const modelRequested = (args.model ?? getCloudflareDefaultModel()).trim();

  if (!isValidCloudflareModelId(modelRequested)) {
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: false,
      reply: "",
      latency_ms: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      finish_reason: "validation_error",
      error: `Invalid Cloudflare Workers AI model ID '${modelRequested}'. Expected '@cf/org/model' or '@hf/org/model'.`,
    };
  }

  const messages: CloudflareChatMessage[] = [];
  if (args.system?.trim()) {
    messages.push({ role: "system", content: args.system.trim() });
  }
  if (Array.isArray(args.messages) && args.messages.length > 0) {
    for (const msg of args.messages) {
      if (
        msg &&
        (msg.role === "system" || msg.role === "user" || msg.role === "assistant") &&
        typeof msg.content === "string"
      ) {
        messages.push({ role: msg.role, content: msg.content });
      }
    }
  } else if (args.prompt?.trim()) {
    messages.push({ role: "user", content: args.prompt.trim() });
  }

  if (messages.length === 0) {
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: false,
      reply: "",
      latency_ms: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      finish_reason: "validation_error",
      error: "Either 'prompt' or non-empty 'messages' is required.",
    };
  }

  if (isMock()) {
    const joined = messages.map((m) => m.content).join(" ");
    const hash = crypto
      .createHash("sha256")
      .update(`${modelRequested}:${joined}`)
      .digest("hex")
      .slice(0, 8);
    const reply = `[mock:${modelRequested}#${hash}] ${joined.slice(0, 140)}`;
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: true,
      reply,
      latency_ms: Math.max(1, Date.now() - started),
      prompt_tokens: Math.max(1, joined.split(/\s+/).length),
      completion_tokens: Math.max(1, reply.split(/\s+/).length),
      total_tokens: Math.max(2, joined.split(/\s+/).length + reply.split(/\s+/).length),
      finish_reason: "stop",
    };
  }

  const missing = getMissingCloudflareEnvVars();
  if (missing.length > 0) {
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: false,
      reply: "",
      latency_ms: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      finish_reason: "config_error",
      error: `Missing Cloudflare secret(s): ${missing.join(", ")}.`,
    };
  }

  const acct = accountId();
  if (!isValidCloudflareAccountId(acct)) {
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: false,
      reply: "",
      latency_ms: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      finish_reason: "config_error",
      error: "CLOUDFLARE_ACCOUNT_ID format is invalid (expected hex string).",
    };
  }

  const base = getCloudflareApiBaseUrl();
  const url = `${base}/accounts/${encodeURIComponent(acct)}/ai/v1/chat/completions`;
  const maxTokens = Math.min(Math.max(Math.round(args.maxTokens ?? 512), 1), 16384);
  const body: Record<string, unknown> = {
    model: modelRequested,
    messages,
    max_tokens: maxTokens,
    ...(typeof args.temperature === "number" && Number.isFinite(args.temperature)
      ? { temperature: Math.min(Math.max(args.temperature, 0), 2) }
      : {}),
    ...(typeof args.topP === "number" && Number.isFinite(args.topP)
      ? { top_p: Math.min(Math.max(args.topP, 0), 1) }
      : {}),
    ...(args.responseFormat ? { response_format: args.responseFormat } : {}),
  };

  log.debug("cloudflare.chat.start", { model: modelRequested, max_tokens: maxTokens });

  try {
    const resp = await fetchWithSmartRetry(() => pinnedFetch(
      url,
      {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json", Accept: "application/json" }),
        body: JSON.stringify(body),
      },
      { allowedHosts: allowedHostForBase(base), timeoutMs: REQUEST_TIMEOUT_MS },
    ), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 8_000, label: "cloudflare.2" });

    const parsed = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!resp.ok) {
      const errMsg = extractCfError(parsed, `HTTP ${resp.status}`);
      const latency_ms = Date.now() - started;
      log.error("cloudflare.chat.failed", errMsg, {
        model: modelRequested,
        status: resp.status,
        duration_ms: latency_ms,
      });
      return {
        model_requested: modelRequested,
        model_used: modelRequested,
        ok: false,
        reply: "",
        latency_ms,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        finish_reason: "error",
        error: `Cloudflare HTTP ${resp.status}: ${errMsg}`,
      };
    }

    const choices = Array.isArray(parsed?.choices)
      ? (parsed.choices as Array<Record<string, unknown>>)
      : [];
    const first = choices[0] ?? {};
    const msgObj =
      first.message && typeof first.message === "object"
        ? (first.message as Record<string, unknown>)
        : {};
    const content = msgObj.content;
    const reply =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                part && typeof part === "object" && "text" in part && typeof (part as { text: unknown }).text === "string"
                  ? (part as { text: string }).text
                  : "",
              )
              .filter(Boolean)
              .join("\n")
          : "";
    const usage =
      parsed?.usage && typeof parsed.usage === "object"
        ? (parsed.usage as Record<string, unknown>)
        : {};
    const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
    const completionTokens =
      typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
    const totalTokens =
      typeof usage.total_tokens === "number"
        ? usage.total_tokens
        : promptTokens + completionTokens;
    const modelUsed =
      typeof parsed?.model === "string" && parsed.model.trim()
        ? parsed.model.trim()
        : modelRequested;
    const finishReason =
      typeof first.finish_reason === "string" && first.finish_reason.trim()
        ? first.finish_reason.trim()
        : "stop";
    const latency_ms = Date.now() - started;

    log.info("cloudflare.chat.complete", {
      model: modelUsed,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      finish_reason: finishReason,
      duration_ms: latency_ms,
    });

    return {
      model_requested: modelRequested,
      model_used: modelUsed,
      ok: true,
      reply,
      latency_ms,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      finish_reason: finishReason,
    };
  } catch (err) {
    const errName = err instanceof Error ? err.name : "CloudflareError";
    const errMsg = err instanceof Error ? err.message : String(err);
    const latency_ms = Date.now() - started;
    log.error("cloudflare.chat.failed", err, {
      model: modelRequested,
      duration_ms: latency_ms,
    });
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: false,
      reply: "",
      latency_ms,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      finish_reason: "error",
      error: `${errName}: ${errMsg}`,
    };
  }
}

export async function compareCloudflareModels(args: {
  models: string[];
  prompt: string;
  system?: string;
  temperature?: number;
  maxTokens?: number;
}): Promise<{
  base_url: string;
  results: CloudflareChatResult[];
  succeeded_count: number;
  failed_count: number;
}> {
  const uniqueModels = Array.from(
    new Set(args.models.map((m) => m.trim()).filter(Boolean)),
  ).slice(0, MAX_CLOUDFLARE_COMPARE_MODELS);

  const results: CloudflareChatResult[] = [];
  for (let i = 0; i < uniqueModels.length; i += CONCURRENCY_BATCH_SIZE) {
    const batch = uniqueModels.slice(i, i + CONCURRENCY_BATCH_SIZE);
    const settled = await Promise.all(
      batch.map((model) =>
        callCloudflareChat({
          model,
          prompt: args.prompt,
          system: args.system,
          temperature: args.temperature,
          maxTokens: args.maxTokens,
        }),
      ),
    );
    results.push(...settled);
  }

  return {
    base_url: getCloudflareApiBaseUrl(),
    results,
    succeeded_count: results.filter((r) => r.ok).length,
    failed_count: results.filter((r) => !r.ok).length,
  };
}

export async function runCloudflareAiModel(args: {
  model: string;
  payload: Record<string, unknown>;
}): Promise<
  | {
      ok: true;
      model: string;
      is_binary: true;
      content_type: string;
      bytes: Buffer;
      latency_ms: number;
    }
  | {
      ok: true;
      model: string;
      is_binary: false;
      content_type: string;
      result: unknown;
      latency_ms: number;
    }
  | {
      ok: false;
      model: string;
      error: string;
      http_status?: number;
      latency_ms: number;
    }
> {
  const started = Date.now();
  const model = args.model.trim();
  if (!isValidCloudflareModelId(model)) {
    return {
      ok: false,
      model,
      error: `Invalid Cloudflare Workers AI model ID '${model}'. Expected '@cf/org/model' or '@hf/org/model'.`,
      http_status: 400,
      latency_ms: 0,
    };
  }

  if (isMock()) {
    return {
      ok: true,
      model,
      is_binary: false,
      content_type: "application/json",
      result: { mock: true, model, echoed_keys: Object.keys(args.payload) },
      latency_ms: Math.max(1, Date.now() - started),
    };
  }

  const missing = getMissingCloudflareEnvVars();
  if (missing.length > 0) {
    return {
      ok: false,
      model,
      error: `Missing Cloudflare secret(s): ${missing.join(", ")}.`,
      http_status: 500,
      latency_ms: 0,
    };
  }

  const acct = accountId();
  if (!isValidCloudflareAccountId(acct)) {
    return {
      ok: false,
      model,
      error: "CLOUDFLARE_ACCOUNT_ID format is invalid (expected hex string).",
      http_status: 500,
      latency_ms: 0,
    };
  }

  const base = getCloudflareApiBaseUrl();
  const url = `${base}/accounts/${encodeURIComponent(acct)}/ai/run/${encodeModelPath(model)}`;
  log.debug("cloudflare.run_model.start", { model });

  try {
    const resp = await fetchWithSmartRetry(() => pinnedFetch(
      url,
      {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(args.payload),
      },
      { allowedHosts: allowedHostForBase(base), timeoutMs: REQUEST_TIMEOUT_MS },
    ), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 8_000, label: "cloudflare.3" });

    const contentType = (resp.headers.get("content-type") ?? "application/json").toLowerCase();
    const latency_ms = Date.now() - started;

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      const errMsg = extractCfError(parsed, text.slice(0, 300) || `HTTP ${resp.status}`);
      log.error("cloudflare.run_model.failed", errMsg, {
        model,
        status: resp.status,
        duration_ms: latency_ms,
      });
      return {
        ok: false,
        model,
        error: `Cloudflare HTTP ${resp.status}: ${errMsg}`,
        http_status: resp.status,
        latency_ms,
      };
    }

    if (
      contentType.startsWith("image/") ||
      contentType.startsWith("audio/") ||
      contentType.startsWith("video/") ||
      contentType.includes("octet-stream")
    ) {
      const arr = new Uint8Array(await resp.arrayBuffer());
      const bytes = Buffer.from(arr);
      log.info("cloudflare.run_model.complete", {
        model,
        is_binary: true,
        content_type: contentType,
        bytes: bytes.length,
        duration_ms: latency_ms,
      });
      return { ok: true, model, is_binary: true, content_type: contentType, bytes, latency_ms };
    }

    const parsed = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (parsed?.success === false) {
      const errMsg = extractCfError(parsed, "Workers AI model invocation failed.");
      return { ok: false, model, error: errMsg, http_status: 502, latency_ms };
    }
    log.info("cloudflare.run_model.complete", {
      model,
      is_binary: false,
      content_type: contentType,
      duration_ms: latency_ms,
    });
    return {
      ok: true,
      model,
      is_binary: false,
      content_type: "application/json",
      result: parsed && "result" in parsed ? parsed.result : parsed,
      latency_ms,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const latency_ms = Date.now() - started;
    log.error("cloudflare.run_model.failed", err, { model, duration_ms: latency_ms });
    return { ok: false, model, error: errMsg, latency_ms };
  }
}

export async function getCloudflareKeyStatus(): Promise<CloudflareKeyStatus> {
  const defaultModel = getCloudflareDefaultModel();
  const hasToken = Boolean(apiToken());
  const hasAccount = Boolean(accountId());

  if (isMock()) {
    return {
      configured: true,
      valid: true,
      account_configured: true,
      default_model: defaultModel,
      token_status: "mock",
    };
  }

  if (!hasToken || !hasAccount) {
    const missing = getMissingCloudflareEnvVars();
    return {
      configured: false,
      valid: false,
      account_configured: hasAccount,
      default_model: defaultModel,
      error: `Missing Cloudflare secret(s): ${missing.join(", ")}.`,
    };
  }

  if (!isValidCloudflareAccountId(accountId())) {
    return {
      configured: true,
      valid: false,
      account_configured: true,
      default_model: defaultModel,
      error: "CLOUDFLARE_ACCOUNT_ID format is invalid (expected hex string).",
    };
  }

  const base = getCloudflareApiBaseUrl();
  const url = `${base}/user/tokens/verify`;
  const started = Date.now();
  try {
    const resp = await fetchWithSmartRetry(() => pinnedFetch(
      url,
      { method: "GET", headers: authHeaders({ Accept: "application/json" }) },
      { allowedHosts: allowedHostForBase(base), timeoutMs: 15_000 },
    ), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 8_000, label: "cloudflare.4" });
    const parsed = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!resp.ok || parsed?.success === false) {
      const errMsg = extractCfError(parsed, `HTTP ${resp.status}`);
      log.warn("cloudflare.key_status.invalid", {
        status: resp.status,
        error: errMsg,
        duration_ms: Math.max(0, Date.now() - started),
      });
      return {
        configured: true,
        valid: false,
        account_configured: true,
        default_model: defaultModel,
        error: errMsg,
      };
    }
    const result =
      parsed?.result && typeof parsed.result === "object"
        ? (parsed.result as { status?: unknown; id?: unknown })
        : {};
    const status = typeof result.status === "string" ? result.status : "active";
    const id = typeof result.id === "string" ? result.id : undefined;
    log.info("cloudflare.key_status.complete", {
      valid: status === "active",
      token_status: status,
      duration_ms: Math.max(0, Date.now() - started),
    });
    return {
      configured: true,
      valid: status === "active",
      account_configured: true,
      default_model: defaultModel,
      token_status: status,
      ...(id ? { token_id: id } : {}),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log.error("cloudflare.key_status.failed", err, { duration_ms: Math.max(0, Date.now() - started) });
    return {
      configured: true,
      valid: false,
      account_configured: true,
      default_model: defaultModel,
      error: errMsg,
    };
  }
}
