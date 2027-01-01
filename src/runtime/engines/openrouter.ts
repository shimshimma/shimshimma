import { fetchWithSmartRetry } from "@/core/retry";
import { getResolvedSecretSync } from "@/core/secrets-store";
// lib/openrouter.ts
// Server-side OpenRouter API bridge using Amplify Gen 3 secrets
// (OPENROUTER_API_KEY, optional OPENROUTER_BASE_URL / OPENROUTER_DEFAULT_MODEL /
// OPENROUTER_SITE_URL / OPENROUTER_APP_NAME). Never exposes raw API keys.
import crypto from "node:crypto";
import { getAppBrandName, getConfiguredAppOrigin } from "@/core/app-config";
import { logError, logInfo } from "@/core/logger";
import { pinnedFetch } from "@/core/net-guard";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_MODEL = "google/gemma-3-27b-it:free";
const REQUEST_TIMEOUT_MS = 60_000;
const CONCURRENCY_BATCH_SIZE = 6;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._:/-]{1,199}$/i;

export const MAX_OPENROUTER_COMPARE_MODELS = 25;

export const CURATED_OPENROUTER_MODELS = [
  { id: "openrouter/auto", name: "OpenRouter Auto Router", provider: "openrouter", context_length: 200000, pricing: { prompt: "0", completion: "0" }, is_free: false },
  { id: "deepseek/deepseek-chat-v3-0324", name: "DeepSeek V3 0324", provider: "deepseek", context_length: 163840, pricing: { prompt: "0.00000027", completion: "0.0000011" }, is_free: false },
  { id: "deepseek/deepseek-r1", name: "DeepSeek R1", provider: "deepseek", context_length: 163840, pricing: { prompt: "0.00000055", completion: "0.00000219" }, is_free: false },
  { id: "deepseek/deepseek-chat-v3-0324:free", name: "DeepSeek V3 0324 (free)", provider: "deepseek", context_length: 163840, pricing: { prompt: "0", completion: "0" }, is_free: true },
  { id: "qwen/qwen3-235b-a22b", name: "Qwen3 235B A22B", provider: "qwen", context_length: 131072, pricing: { prompt: "0.00000014", completion: "0.0000006" }, is_free: false },
  { id: "google/gemma-3-27b-it", name: "Google Gemma 3 27B IT", provider: "google", context_length: 131072, pricing: { prompt: "0.0000001", completion: "0.0000002" }, is_free: false },
  { id: "google/gemma-3-27b-it:free", name: "Google Gemma 3 27B IT (free)", provider: "google", context_length: 96000, pricing: { prompt: "0", completion: "0" }, is_free: true },
  { id: "meta-llama/llama-3.3-70b-instruct", name: "Llama 3.3 70B Instruct", provider: "meta-llama", context_length: 131072, pricing: { prompt: "0.0000001", completion: "0.0000003" }, is_free: false },
  { id: "meta-llama/llama-3.3-70b-instruct:free", name: "Llama 3.3 70B Instruct (free)", provider: "meta-llama", context_length: 131072, pricing: { prompt: "0", completion: "0" }, is_free: true },
  { id: "mistralai/mistral-large-2411", name: "Mistral Large 2411", provider: "mistralai", context_length: 131072, pricing: { prompt: "0.000002", completion: "0.000006" }, is_free: false },
  { id: "openai/gpt-4o-mini", name: "OpenAI GPT-4o Mini", provider: "openai", context_length: 128000, pricing: { prompt: "0.00000015", completion: "0.0000006" }, is_free: false },
  { id: "anthropic/claude-sonnet-4", name: "Anthropic Claude Sonnet 4", provider: "anthropic", context_length: 200000, pricing: { prompt: "0.000003", completion: "0.000015" }, is_free: false },
] as const;

export interface OpenRouterModelSummary {
  id: string;
  name: string;
  provider: string;
  context_length: number | null;
  pricing: {
    prompt: string;
    completion: string;
  };
  is_free: boolean;
}

export interface OpenRouterChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface OpenRouterChatResult {
  model_requested: string;
  model_used: string;
  ok: boolean;
  reply: string;
  latency_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  finish_reason: string;
  generation_id: string | null;
  cost_usd: number | null;
  error?: string;
}

export interface OpenRouterKeyStatus {
  configured: boolean;
  mock?: boolean;
  label: string | null;
  usage?: number | null;
  limit?: number | null;
  limit_remaining?: number | null;
  is_free_tier?: boolean | null;
  rate_limit?: Record<string, unknown> | null;
  error?: string;
}

const isMock = () => process.env.MOCK_AWS_BRIDGE === "true";

function getApiKey(): string {
  return getResolvedSecretSync("OPENROUTER_API_KEY");
}

export function getOpenRouterBaseUrl(): string {
  const raw = (process.env.OPENROUTER_BASE_URL ?? DEFAULT_BASE_URL).trim();
  return (raw || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function getOpenRouterDefaultModel(): string {
  const raw = (process.env.OPENROUTER_DEFAULT_MODEL ?? DEFAULT_MODEL).trim();
  return raw || DEFAULT_MODEL;
}

export function isOpenRouterConfigured(): boolean {
  return Boolean(isMock() || getApiKey());
}

function openRouterHeaders(apiKey?: string): Record<string, string> {
  const siteUrl =
    process.env.OPENROUTER_SITE_URL?.trim() ||
    getConfiguredAppOrigin() ||
    "https://shimshimma.github.io";
  const appName = process.env.OPENROUTER_APP_NAME?.trim() || getAppBrandName();
  const headers: Record<string, string> = {
    "HTTP-Referer": siteUrl,
    "X-Title": appName,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function inferProvider(modelId: string): string {
  const slash = modelId.indexOf("/");
  return slash > 0 ? modelId.slice(0, slash).toLowerCase() : "openrouter";
}

function isZeroPrice(value: string | number | undefined): boolean {
  if (value === undefined || value === null || value === "") return false;
  const num = Number(value);
  return Number.isFinite(num) && num === 0;
}

function applyModelFilters(
  models: OpenRouterModelSummary[],
  opts: { freeOnly?: boolean; provider?: string; search?: string; limit?: number },
): OpenRouterModelSummary[] {
  const providerFilter = opts.provider?.trim().toLowerCase() ?? "";
  const searchFilter = opts.search?.trim().toLowerCase() ?? "";
  const rawLimit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.round(opts.limit) : 100;
  const limit = Math.min(Math.max(rawLimit, 1), 500);

  return models
    .filter((m) => {
      if (opts.freeOnly && !m.is_free) return false;
      if (providerFilter && !m.provider.toLowerCase().includes(providerFilter) && !m.id.toLowerCase().startsWith(providerFilter)) {
        return false;
      }
      if (
        searchFilter &&
        !m.id.toLowerCase().includes(searchFilter) &&
        !m.name.toLowerCase().includes(searchFilter) &&
        !m.provider.toLowerCase().includes(searchFilter)
      ) {
        return false;
      }
      return true;
    })
    .slice(0, limit);
}

export async function listOpenRouterModels(opts?: {
  live?: boolean;
  freeOnly?: boolean;
  provider?: string;
  search?: string;
  limit?: number;
}): Promise<{
  models: OpenRouterModelSummary[];
  source: "live" | "curated";
  total_available: number;
  live_error?: string;
}> {
  const live = Boolean(opts?.live);
  const filterOpts = {
    freeOnly: Boolean(opts?.freeOnly),
    provider: opts?.provider,
    search: opts?.search,
    limit: opts?.limit,
  };

  const curated: OpenRouterModelSummary[] = CURATED_OPENROUTER_MODELS.map((m) => ({
    id: m.id,
    name: m.name,
    provider: m.provider,
    context_length: m.context_length,
    pricing: { prompt: m.pricing.prompt, completion: m.pricing.completion },
    is_free: m.is_free,
  }));

  if (!live || isMock()) {
    const filtered = applyModelFilters(curated, filterOpts);
    return { models: filtered, source: "curated", total_available: curated.length };
  }

  try {
    const apiKey = getApiKey();
    const resp = await fetchWithSmartRetry(() => pinnedFetch(
      `${getOpenRouterBaseUrl()}/models`,
      {
        method: "GET",
        headers: openRouterHeaders(apiKey || undefined),
      },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    ), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 8_000, label: "openrouter.1" });

    if (!resp.ok) {
      throw new Error(`OpenRouter GET /models failed (${resp.status}): ${(await resp.text()).slice(0, 300)}`);
    }

    const body = (await resp.json()) as {
      data?: Array<{
        id?: string;
        name?: string;
        context_length?: number | null;
        pricing?: { prompt?: string | number; completion?: string | number };
      }>;
    };

    const normalized: OpenRouterModelSummary[] = [];
    for (const item of body.data ?? []) {
      if (!item.id || typeof item.id !== "string") continue;
      const promptPrice = item.pricing?.prompt !== undefined ? String(item.pricing.prompt) : "";
      const completionPrice = item.pricing?.completion !== undefined ? String(item.pricing.completion) : "";
      const isFree =
        item.id.endsWith(":free") ||
        (promptPrice !== "" && completionPrice !== "" && isZeroPrice(promptPrice) && isZeroPrice(completionPrice));
      normalized.push({
        id: item.id,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id,
        provider: inferProvider(item.id),
        context_length: typeof item.context_length === "number" ? item.context_length : null,
        pricing: { prompt: promptPrice, completion: completionPrice },
        is_free: isFree,
      });
    }

    normalized.sort((a, b) => a.id.localeCompare(b.id));
    if (normalized.length > 0) {
      return {
        models: applyModelFilters(normalized, filterOpts),
        source: "live",
        total_available: normalized.length,
      };
    }

    return {
      models: applyModelFilters(curated, filterOpts),
      source: "curated",
      total_available: curated.length,
      live_error: "OpenRouter /models returned an empty list",
    };
  } catch (err) {
    return {
      models: applyModelFilters(curated, filterOpts),
      source: "curated",
      total_available: curated.length,
      live_error: err instanceof Error ? err.message : String(err),
    };
  }
}

function extractReplyText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function parseCostUsd(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const num = Number(raw);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return null;
}

export async function callOpenRouterChat(args: {
  model?: string;
  prompt?: string;
  messages?: OpenRouterChatMessage[];
  system?: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  responseFormat?: Record<string, unknown>;
}): Promise<OpenRouterChatResult> {
  const started = Date.now();
  const modelRequested = (args.model ?? getOpenRouterDefaultModel()).trim();
  if (!MODEL_ID_PATTERN.test(modelRequested)) {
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
      generation_id: null,
      cost_usd: null,
      error: `Invalid OpenRouter model ID: ${modelRequested}`,
    };
  }

  const assembledMessages: OpenRouterChatMessage[] = [];
  if (args.system?.trim()) {
    assembledMessages.push({ role: "system", content: args.system.trim() });
  }
  if (Array.isArray(args.messages) && args.messages.length > 0) {
    for (const msg of args.messages) {
      if (msg && (msg.role === "system" || msg.role === "user" || msg.role === "assistant") && typeof msg.content === "string") {
        assembledMessages.push({ role: msg.role, content: msg.content });
      }
    }
  } else if (args.prompt?.trim()) {
    assembledMessages.push({ role: "user", content: args.prompt.trim() });
  }

  if (assembledMessages.length === 0) {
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
      generation_id: null,
      cost_usd: null,
      error: "Either 'prompt' or non-empty 'messages' is required.",
    };
  }

  const maxTokens = Math.min(Math.max(Math.round(args.maxTokens ?? 512), 1), 16384);
  const temperature =
    typeof args.temperature === "number" && Number.isFinite(args.temperature)
      ? Math.min(Math.max(args.temperature, 0), 2)
      : undefined;
  const topP =
    typeof args.topP === "number" && Number.isFinite(args.topP)
      ? Math.min(Math.max(args.topP, 0), 1)
      : undefined;

  if (isMock()) {
    const seed = JSON.stringify({ modelRequested, assembledMessages });
    const hash = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 8);
    const preview = (assembledMessages[assembledMessages.length - 1]?.content ?? "").slice(0, 140);
    const reply = `[mock:${modelRequested}#${hash}] ${preview}`;
    const promptTokens = assembledMessages.reduce((sum, m) => sum + Math.max(1, m.content.split(/\s+/).length), 0);
    const completionTokens = Math.max(1, reply.split(/\s+/).length);
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: true,
      reply,
      latency_ms: Math.max(1, Date.now() - started),
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      finish_reason: "stop",
      generation_id: `gen_mock_${hash}`,
      cost_usd: 0,
    };
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    return {
      model_requested: modelRequested,
      model_used: modelRequested,
      ok: false,
      reply: "",
      latency_ms: Date.now() - started,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      finish_reason: "unconfigured",
      generation_id: null,
      cost_usd: null,
      error:
        "OPENROUTER_API_KEY is not configured in Amplify. Run: aws amplifygen3 var set OPENROUTER_API_KEY --secret -e preview and redeploy.",
    };
  }

  const payload: Record<string, unknown> = {
    model: modelRequested,
    messages: assembledMessages,
    max_tokens: maxTokens,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(args.responseFormat ? { response_format: args.responseFormat } : {}),
  };

  try {
    const resp = await fetchWithSmartRetry(() => pinnedFetch(
      `${getOpenRouterBaseUrl()}/chat/completions`,
      {
        method: "POST",
        headers: {
          ...openRouterHeaders(apiKey),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    ), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 8_000, label: "openrouter.2" });

    const rawText = await resp.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    if (!resp.ok) {
      const apiErr =
        parsed && typeof parsed.error === "object" && parsed.error && "message" in parsed.error
          ? String((parsed.error as { message?: unknown }).message ?? "")
          : rawText.slice(0, 300);
      return {
        model_requested: modelRequested,
        model_used: modelRequested,
        ok: false,
        reply: "",
        latency_ms: Date.now() - started,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        finish_reason: "error",
        generation_id: null,
        cost_usd: null,
        error: `OpenRouter HTTP ${resp.status}: ${apiErr || "request failed"}`,
      };
    }

    const choices = Array.isArray(parsed?.choices) ? (parsed.choices as Array<Record<string, unknown>>) : [];
    const first = choices[0] ?? {};
    const messageObj = first.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : {};
    const reply = extractReplyText(messageObj.content);
    const usage = parsed?.usage && typeof parsed.usage === "object" ? (parsed.usage as Record<string, unknown>) : {};
    const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
    const completionTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
    const totalTokens = typeof usage.total_tokens === "number" ? usage.total_tokens : promptTokens + completionTokens;
    const costUsd = parseCostUsd(usage.cost);
    const modelUsed = typeof parsed?.model === "string" && parsed.model ? parsed.model : modelRequested;
    const generationId = typeof parsed?.id === "string" && parsed.id ? parsed.id : null;
    const finishReason = typeof first.finish_reason === "string" && first.finish_reason ? first.finish_reason : "stop";

    const latency_ms = Date.now() - started;
    logInfo("engine.openrouter.complete", {
      component: "engine.openrouter",
      model: modelUsed,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      finish_reason: finishReason,
      cost_usd: costUsd,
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
      generation_id: generationId,
      cost_usd: costUsd,
    };
  } catch (err) {
    const errName = err instanceof Error ? err.name : "OpenRouterError";
    const errMsg = err instanceof Error ? err.message : String(err);
    const latency_ms = Date.now() - started;
    logError("engine.openrouter.failed", err, {
      component: "engine.openrouter",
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
      generation_id: null,
      cost_usd: null,
      error: `${errName}: ${errMsg}`,
    };
  }
}

export async function compareOpenRouterModels(args: {
  models: string[];
  prompt: string;
  system?: string;
  temperature?: number;
  maxTokens?: number;
}): Promise<{
  base_url: string;
  prompt: string;
  system: string | null;
  mock: boolean;
  results: OpenRouterChatResult[];
  succeeded_count: number;
  failed_count: number;
  total_cost_usd: number | null;
}> {
  const uniqueIds = Array.from(new Set(args.models.map((m) => m.trim()).filter(Boolean))).slice(
    0,
    MAX_OPENROUTER_COMPARE_MODELS,
  );
  const ids = uniqueIds.length > 0 ? uniqueIds : [getOpenRouterDefaultModel(), "openai/gpt-4o-mini"];

  const results: OpenRouterChatResult[] = [];
  for (let i = 0; i < ids.length; i += CONCURRENCY_BATCH_SIZE) {
    const batch = ids.slice(i, i + CONCURRENCY_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map((model) =>
        callOpenRouterChat({
          model,
          prompt: args.prompt,
          system: args.system,
          temperature: args.temperature,
          maxTokens: args.maxTokens,
        }),
      ),
    );
    results.push(...batchResults);
  }

  const succeeded_count = results.filter((r) => r.ok).length;
  const knownCosts = results.map((r) => r.cost_usd).filter((c): c is number => typeof c === "number");
  const total_cost_usd = knownCosts.length > 0 ? Number(knownCosts.reduce((a, b) => a + b, 0).toFixed(6)) : null;

  return {
    base_url: getOpenRouterBaseUrl(),
    prompt: args.prompt,
    system: args.system ?? null,
    mock: isMock(),
    results,
    succeeded_count,
    failed_count: results.length - succeeded_count,
    total_cost_usd,
  };
}

export async function getOpenRouterKeyStatus(): Promise<OpenRouterKeyStatus> {
  if (isMock()) {
    return {
      configured: true,
      mock: true,
      label: "mock-key",
      usage: 0,
      limit: 10,
      limit_remaining: 10,
      is_free_tier: false,
      rate_limit: null,
    };
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    return {
      configured: false,
      label: null,
      error:
        "OPENROUTER_API_KEY is not configured in Amplify. Run: aws amplifygen3 var set OPENROUTER_API_KEY --secret -e preview and redeploy.",
    };
  }

  try {
    const resp = await fetchWithSmartRetry(() => pinnedFetch(
      `${getOpenRouterBaseUrl()}/key`,
      {
        method: "GET",
        headers: openRouterHeaders(apiKey),
      },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    ), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 8_000, label: "openrouter.3" });

    if (!resp.ok) {
      return {
        configured: true,
        label: null,
        error: `OpenRouter GET /key failed (${resp.status}): ${(await resp.text()).slice(0, 300)}`,
      };
    }

    const body = (await resp.json()) as {
      data?: {
        label?: string | null;
        usage?: number | null;
        limit?: number | null;
        limit_remaining?: number | null;
        is_free_tier?: boolean | null;
        rate_limit?: Record<string, unknown> | null;
      };
    };

    const data = body.data ?? {};
    return {
      configured: true,
      label: data.label ?? null,
      usage: typeof data.usage === "number" ? data.usage : null,
      limit: typeof data.limit === "number" ? data.limit : null,
      limit_remaining: typeof data.limit_remaining === "number" ? data.limit_remaining : null,
      is_free_tier: typeof data.is_free_tier === "boolean" ? data.is_free_tier : null,
      rate_limit: data.rate_limit ?? null,
    };
  } catch (err) {
    return {
      configured: true,
      label: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
