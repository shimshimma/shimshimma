import { withSmartRetry } from "@/core/retry";
import { getResolvedSecretSync } from "@/core/secrets-store";
// lib/aws-bridge.ts
// AWS Polly bridge (async S3 for 5,000+ words + sync synthesis & voice listing).
// Uses explicit narrow bridge keys if set in Amplify env secrets; otherwise
// falls back to the Amplify compute IAM role automatically.
import crypto from "node:crypto";
import {
  BedrockClient,
  ListFoundationModelsCommand,
  ListInferenceProfilesCommand,
} from "@aws-sdk/client-bedrock";
import {
  PollyClient,
  SynthesizeSpeechCommand,
  type VoiceId,
  type LanguageCode,
} from "@aws-sdk/client-polly";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { logDebug, logError, logInfo } from "@/core/logger";

const isMock = () => process.env.MOCK_AWS_BRIDGE === "true";
const region = () => process.env.AWS_REGION ?? "us-east-1";
export const getBedrockRegion = () => process.env.BEDROCK_REGION ?? process.env.AWS_REGION ?? "us-east-1";

export const CURATED_BEDROCK_MODELS = [
  // Open-weights models (ON_DEMAND foundation models + inference profiles)
  { id: "deepseek.v3.2", label: "DeepSeek V3.2", provider: "DeepSeek", tier: "open-weights", open_weights: true },
  { id: "us.deepseek.r1-v1:0", label: "DeepSeek-R1", provider: "DeepSeek", tier: "reasoning", open_weights: true },
  { id: "qwen.qwen3-coder-next", label: "Qwen3 Coder Next", provider: "Qwen", tier: "coding", open_weights: true },
  { id: "qwen.qwen3-next-80b-a3b", label: "Qwen3 Next 80B A3B", provider: "Qwen", tier: "open-weights", open_weights: true },
  { id: "qwen.qwen3-32b-v1:0", label: "Qwen3 32B (dense)", provider: "Qwen", tier: "open-weights", open_weights: true },
  { id: "openai.gpt-oss-120b-1:0", label: "GPT-OSS 120B", provider: "OpenAI", tier: "open-weights", open_weights: true },
  { id: "openai.gpt-oss-20b-1:0", label: "GPT-OSS 20B", provider: "OpenAI", tier: "open-weights", open_weights: true },
  { id: "google.gemma-3-27b-it", label: "Gemma 3 27B IT", provider: "Google", tier: "open-weights", open_weights: true },
  { id: "google.gemma-3-12b-it", label: "Gemma 3 12B IT", provider: "Google", tier: "open-weights", open_weights: true },
  { id: "us.meta.llama3-3-70b-instruct-v1:0", label: "Llama 3.3 70B Instruct", provider: "Meta", tier: "open-weights", open_weights: true },
  { id: "us.meta.llama4-maverick-17b-instruct-v1:0", label: "Llama 4 Maverick 17B", provider: "Meta", tier: "open-weights", open_weights: true },
  { id: "mistral.mistral-large-3-675b-instruct", label: "Mistral Large 3", provider: "Mistral", tier: "open-weights", open_weights: true },
  { id: "mistral.devstral-2-123b", label: "Devstral 2 123B", provider: "Mistral", tier: "coding", open_weights: true },
  { id: "moonshotai.kimi-k2.5", label: "Kimi K2.5", provider: "Moonshot", tier: "open-weights", open_weights: true },
  { id: "zai.glm-5", label: "GLM 5", provider: "Z.AI", tier: "open-weights", open_weights: true },
  { id: "nvidia.nemotron-super-3-120b", label: "NVIDIA Nemotron 3 Super 120B", provider: "NVIDIA", tier: "open-weights", open_weights: true },
  { id: "minimax.minimax-m2.5", label: "MiniMax M2.5", provider: "MiniMax", tier: "open-weights", open_weights: true },
  // First-party Amazon Nova
  { id: "us.amazon.nova-micro-v1:0", label: "Amazon Nova Micro", provider: "Amazon", tier: "ultra-fast", open_weights: false },
  { id: "us.amazon.nova-lite-v1:0", label: "Amazon Nova Lite", provider: "Amazon", tier: "fast-multimodal", open_weights: false },
  { id: "us.amazon.nova-2-lite-v1:0", label: "Amazon Nova 2 Lite", provider: "Amazon", tier: "fast-v2", open_weights: false },
] as const;

export const MAX_COMPARE_MODELS = 50;
const CONCURRENCY_BATCH_SIZE = 6;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._:/-]{1,199}$/i;

export interface BedrockModelSummary {
  id: string;
  label: string;
  provider: string;
  status: string;
  type: string;
  open_weights: boolean;
}

export interface BedrockModelResult {
  model_id: string;
  ok: boolean;
  reply: string;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  stop_reason: string;
  error?: string;
}

export function isBedrockConfigured(): boolean {
  return Boolean(
    isMock() ||
      process.env.BEDROCK_REGION?.trim() ||
      (getResolvedSecretSync("BEDROCK_BRIDGE_ACCESS_KEY_ID") &&
        getResolvedSecretSync("BEDROCK_BRIDGE_SECRET_ACCESS_KEY")),
  );
}

function creds(idKey: string, secretKey: string) {
  const accessKeyId = getResolvedSecretSync(idKey);
  const secretAccessKey = getResolvedSecretSync(secretKey);
  return accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {};
}

export function isPollyBridgeConfigured(): boolean {
  return Boolean(
    isMock() ||
      process.env.POLLY_USE_IAM_ROLE?.trim().toLowerCase() === "true" ||
      (getResolvedSecretSync("POLLY_BRIDGE_ACCESS_KEY_ID") &&
        getResolvedSecretSync("POLLY_BRIDGE_SECRET_ACCESS_KEY")),
  );
}

function assertValidMp3Bytes(bytes: Uint8Array): void {
  if (bytes.length < 128) {
    throw new Error(`POLLY_EMPTY_OR_SHORT_MP3: expected >= 128 bytes, got ${bytes.length}`);
  }
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  const b2 = bytes[2] ?? 0;
  const isId3 = b0 === 0x49 && b1 === 0x44 && b2 === 0x33;
  const isMpegSync = b0 === 0xff && (b1 & 0xe0) === 0xe0;
  if (!isId3 && !isMpegSync) {
    throw new Error(
      `POLLY_INVALID_MP3_HEADER: unexpected leading bytes 0x${Buffer.from(bytes.slice(0, 4)).toString("hex")}`,
    );
  }
}

export async function synthesizePollySync(args: {
  text: string;
  voiceId: string;
  languageCode?: string;
  engine?: "auto" | "neural" | "standard";
}): Promise<{
  mock: boolean;
  audioBase64: string;
  sha256: string;
  byteSize: number;
  contentType: string;
  requestCharacters: number;
  voiceId: string;
  languageCode: string | null;
  engine: "neural" | "standard" | "mock";
}> {
  if (isMock()) {
    const fakeMp3 = Buffer.from(`MOCK_POLLY_MP3:${args.voiceId}:${args.languageCode ?? ""}:${args.text}`, "utf-8");
    return {
      mock: true,
      audioBase64: fakeMp3.toString("base64"),
      sha256: crypto.createHash("sha256").update(fakeMp3).digest("hex"),
      byteSize: fakeMp3.length,
      contentType: "audio/mpeg",
      requestCharacters: args.text.length,
      voiceId: args.voiceId,
      languageCode: args.languageCode ?? null,
      engine: "mock",
    };
  }

  const client = new PollyClient({
    region: region(),
    ...creds("POLLY_BRIDGE_ACCESS_KEY_ID", "POLLY_BRIDGE_SECRET_ACCESS_KEY"),
  });

  const baseInput = {
    Text: args.text,
    VoiceId: args.voiceId as VoiceId,
    OutputFormat: "mp3" as const,
    ...(args.languageCode ? { LanguageCode: args.languageCode as LanguageCode } : {}),
  };

  const requestedEngine = args.engine ?? "auto";
  let res;
  let usedEngine: "neural" | "standard";

  const startedAt = Date.now();
  logDebug("engine.polly.call", { component: "engine.polly", voice: args.voiceId, chars: args.text.length, engine: requestedEngine });
  try {
    if (requestedEngine === "standard") {
      usedEngine = "standard";
      res = await withSmartRetry(() => client.send(new SynthesizeSpeechCommand({ ...baseInput, Engine: "standard" })), { maxAttempts: 3, baseDelayMs: 300, label: "polly.synthesize.standard" });
    } else if (requestedEngine === "neural") {
      usedEngine = "neural";
      res = await withSmartRetry(() => client.send(new SynthesizeSpeechCommand({ ...baseInput, Engine: "neural" })), { maxAttempts: 3, baseDelayMs: 300, label: "polly.synthesize.neural" });
    } else {
      usedEngine = "neural";
      try {
        res = await withSmartRetry(() => client.send(new SynthesizeSpeechCommand({ ...baseInput, Engine: "neural" })), { maxAttempts: 3, baseDelayMs: 300, label: "polly.synthesize.neural" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const name = err instanceof Error ? err.name : "";
        if (
          name === "ValidationException" &&
          (msg.toLowerCase().includes("neural") || msg.toLowerCase().includes("engine"))
        ) {
          usedEngine = "standard";
          res = await withSmartRetry(() => client.send(new SynthesizeSpeechCommand({ ...baseInput, Engine: "standard" })), { maxAttempts: 3, baseDelayMs: 300, label: "polly.synthesize.standard" });
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    logError("engine.polly.failed", err, {
      component: "engine.polly",
      voice: args.voiceId,
      engine: usedEngine!,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    throw err;
  }

  const bytes = res.AudioStream ? await res.AudioStream.transformToByteArray() : new Uint8Array(0);
  assertValidMp3Bytes(bytes);

  const buf = Buffer.from(bytes);
  logInfo("engine.polly.complete", {
    component: "engine.polly",
    voice: args.voiceId,
    engine: usedEngine,
    bytes: buf.length,
    chars: res.RequestCharacters ?? args.text.length,
    duration_ms: Math.max(0, Date.now() - startedAt),
  });
  return {
    mock: false,
    audioBase64: buf.toString("base64"),
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    byteSize: buf.length,
    contentType: res.ContentType ?? "audio/mpeg",
    requestCharacters: res.RequestCharacters ?? args.text.length,
    voiceId: args.voiceId,
    languageCode: args.languageCode ?? null,
    engine: usedEngine,
  };
}

function inferProviderFromId(id: string): string {
  const low = id.toLowerCase();
  if (low.includes("anthropic") || low.includes("claude")) return "Anthropic";
  if (low.includes("amazon") || low.includes("nova") || low.includes("titan") || low.includes("ergo")) return "Amazon";
  if (low.includes("meta") || low.includes("llama")) return "Meta";
  if (low.includes("deepseek")) return "DeepSeek";
  if (low.includes("qwen")) return "Qwen";
  if (low.includes("gemma") || low.includes("google")) return "Google";
  if (low.includes("mistral") || low.includes("pixtral") || low.includes("ministral") || low.includes("devstral") || low.includes("magistral") || low.includes("voxtral")) return "Mistral";
  if (low.includes("nvidia") || low.includes("nemotron")) return "NVIDIA";
  if (low.includes("moonshot") || low.includes("kimi")) return "Moonshot";
  if (low.includes("zai") || low.includes("glm")) return "Z.AI";
  if (low.includes("minimax")) return "MiniMax";
  if (low.includes("openai") || low.includes("gpt")) return "OpenAI";
  if (low.includes("xai") || low.includes("grok")) return "xAI";
  if (low.includes("cohere")) return "Cohere";
  if (low.includes("stability")) return "Stability";
  if (low.includes("twelvelabs")) return "TwelveLabs";
  if (low.includes("writer")) return "Writer";
  return "Bedrock";
}

function isOpenWeightsModel(id: string, provider: string): boolean {
  const low = id.toLowerCase();
  if (low.includes("gpt-oss")) return true;
  return ["Meta", "DeepSeek", "Qwen", "Mistral", "NVIDIA", "Moonshot", "Z.AI", "MiniMax"].includes(provider) || low.includes("gemma");
}

function applyModelFilters(
  models: BedrockModelSummary[],
  openOnly: boolean,
  providerFilter?: string,
): BedrockModelSummary[] {
  const pFilter = providerFilter?.trim().toLowerCase() ?? "";
  return models.filter((m) => {
    if (openOnly && !m.open_weights) return false;
    if (pFilter && !m.provider.toLowerCase().includes(pFilter) && !m.id.toLowerCase().includes(pFilter)) {
      return false;
    }
    return true;
  });
}

export async function listBedrockModels(
  options?: boolean | { live?: boolean; openOnly?: boolean; provider?: string },
): Promise<{
  models: BedrockModelSummary[];
  source: "live" | "curated";
  live_error?: string;
}> {
  const opts = typeof options === "boolean" ? { live: options } : (options ?? {});
  const live = Boolean(opts.live);
  const openOnly = Boolean(opts.openOnly);
  const providerFilter = opts.provider;

  const curated: BedrockModelSummary[] = CURATED_BEDROCK_MODELS.map((m) => ({
    id: m.id,
    label: m.label,
    provider: m.provider,
    status: "ACTIVE",
    type: "CURATED",
    open_weights: m.open_weights,
  }));

  if (!live || isMock()) {
    return { models: applyModelFilters(curated, openOnly, providerFilter), source: "curated" };
  }

  try {
    const client = new BedrockClient({
      region: getBedrockRegion(),
      ...creds("BEDROCK_BRIDGE_ACCESS_KEY_ID", "BEDROCK_BRIDGE_SECRET_ACCESS_KEY"),
    });

    const [fmSettled, ipSettled] = await Promise.allSettled([
      client.send(new ListFoundationModelsCommand({ byOutputModality: "TEXT" })),
      client.send(new ListInferenceProfilesCommand({ maxResults: 100 })),
    ]);

    const merged = new Map<string, BedrockModelSummary>();
    const errors: string[] = [];

    if (fmSettled.status === "fulfilled") {
      for (const m of fmSettled.value.modelSummaries ?? []) {
        if (!m.modelId) continue;
        if (m.modelLifecycle?.status && m.modelLifecycle.status !== "ACTIVE") continue;
        if (!(m.inferenceTypesSupported ?? []).includes("ON_DEMAND")) continue;
        const provider = inferProviderFromId(m.modelId);
        merged.set(m.modelId, {
          id: m.modelId,
          label: m.modelName ?? m.modelId,
          provider,
          status: m.modelLifecycle?.status ?? "ACTIVE",
          type: "ON_DEMAND",
          open_weights: isOpenWeightsModel(m.modelId, provider),
        });
      }
    } else {
      errors.push(
        fmSettled.reason instanceof Error ? fmSettled.reason.message : String(fmSettled.reason),
      );
    }

    if (ipSettled.status === "fulfilled") {
      for (const p of ipSettled.value.inferenceProfileSummaries ?? []) {
        if (!p.inferenceProfileId || p.status !== "ACTIVE") continue;
        const provider = inferProviderFromId(p.inferenceProfileId);
        merged.set(p.inferenceProfileId, {
          id: p.inferenceProfileId,
          label: p.inferenceProfileName ?? p.inferenceProfileId,
          provider,
          status: p.status ?? "ACTIVE",
          type: p.type ?? "SYSTEM_DEFINED",
          open_weights: isOpenWeightsModel(p.inferenceProfileId, provider),
        });
      }
    } else {
      errors.push(
        ipSettled.reason instanceof Error ? ipSettled.reason.message : String(ipSettled.reason),
      );
    }

    const liveModels = Array.from(merged.values()).sort((a, b) => a.id.localeCompare(b.id));
    if (liveModels.length > 0) {
      return {
        models: applyModelFilters(liveModels, openOnly, providerFilter),
        source: "live",
        ...(errors.length > 0 ? { live_error: errors.join("; ") } : {}),
      };
    }

    return {
      models: applyModelFilters(curated, openOnly, providerFilter),
      source: "curated",
      ...(errors.length > 0 ? { live_error: errors.join("; ") } : {}),
    };
  } catch (err) {
    return {
      models: applyModelFilters(curated, openOnly, providerFilter),
      source: "curated",
      live_error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function converseBedrockModel(args: {
  modelId: string;
  prompt: string;
  system?: string;
  temperature?: number;
  maxTokens?: number;
}): Promise<BedrockModelResult> {
  const started = Date.now();
  const modelId = args.modelId.trim();
  if (!MODEL_ID_PATTERN.test(modelId)) {
    return {
      model_id: modelId,
      ok: false,
      reply: "",
      latency_ms: 0,
      input_tokens: 0,
      output_tokens: 0,
      stop_reason: "validation_error",
      error: `Invalid Bedrock model ID: ${modelId}`,
    };
  }

  const maxTokens = Math.min(Math.max(Math.round(args.maxTokens ?? 512), 1), 8192);
  const temperature =
    typeof args.temperature === "number" && Number.isFinite(args.temperature)
      ? Math.min(Math.max(args.temperature, 0), 1)
      : undefined;

  if (isMock()) {
    const hash = crypto
      .createHash("sha256")
      .update(`${modelId}:${args.system ?? ""}:${args.prompt}`)
      .digest("hex")
      .slice(0, 8);
    const reply = `[mock:${modelId}#${hash}] ${args.prompt.slice(0, 140)}`;
    return {
      model_id: modelId,
      ok: true,
      reply,
      latency_ms: Math.max(1, Date.now() - started),
      input_tokens: Math.max(1, args.prompt.split(/\s+/).length),
      output_tokens: Math.max(1, reply.split(/\s+/).length),
      stop_reason: "end_turn",
    };
  }

  try {
    const client = new BedrockRuntimeClient({
      region: getBedrockRegion(),
      ...creds("BEDROCK_BRIDGE_ACCESS_KEY_ID", "BEDROCK_BRIDGE_SECRET_ACCESS_KEY"),
    });
    const res = await withSmartRetry(
      () =>
        client.send(
          new ConverseCommand({
            modelId,
            messages: [{ role: "user", content: [{ text: args.prompt }] }],
            ...(args.system ? { system: [{ text: args.system }] } : {}),
            inferenceConfig: {
              maxTokens,
              ...(temperature !== undefined ? { temperature } : {}),
            },
          }),
        ),
      { maxAttempts: 3, baseDelayMs: 400, maxDelayMs: 8_000, label: "bedrock.converse" },
    );

    const blocks = res.output?.message?.content ?? [];
    const reply = blocks
      .map((b) => (typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();

  const latency_ms = Date.now() - started;
    const input_tokens = res.usage?.inputTokens ?? 0;
    const output_tokens = res.usage?.outputTokens ?? 0;
    logInfo("engine.bedrock.complete", {
      component: "engine.bedrock",
      model: modelId,
      region: getBedrockRegion(),
      input_tokens,
      output_tokens,
      stop_reason: res.stopReason ?? "end_turn",
      duration_ms: latency_ms,
    });
    return {
      model_id: modelId,
      ok: true,
      reply,
      latency_ms,
      input_tokens,
      output_tokens,
      stop_reason: res.stopReason ?? "end_turn",
    };
  } catch (err) {
    const errName = err instanceof Error ? err.name : "BedrockError";
    const errMsg = err instanceof Error ? err.message : String(err);
    const latency_ms = Date.now() - started;
    logError("engine.bedrock.failed", err, {
      component: "engine.bedrock",
      model: modelId,
      region: getBedrockRegion(),
      duration_ms: latency_ms,
    });
    return {
      model_id: modelId,
      ok: false,
      reply: "",
      latency_ms,
      input_tokens: 0,
      output_tokens: 0,
      stop_reason: "error",
      error: `${errName}: ${errMsg}`,
    };
  }
}

export async function compareBedrockModels(args: {
  modelIds: string[];
  prompt: string;
  system?: string;
  temperature?: number;
  maxTokens?: number;
}): Promise<{
  bedrock_region: string;
  prompt: string;
  system: string | null;
  mock: boolean;
  results: BedrockModelResult[];
  succeeded_count: number;
  failed_count: number;
}> {
  const uniqueIds = Array.from(new Set(args.modelIds.map((m) => m.trim()).filter(Boolean))).slice(
    0,
    MAX_COMPARE_MODELS,
  );
  const ids = uniqueIds.length > 0 ? uniqueIds : CURATED_BEDROCK_MODELS.slice(0, 2).map((m) => m.id);

  // Run in parallel batches of CONCURRENCY_BATCH_SIZE to support up to 50 models cleanly
  const results: BedrockModelResult[] = [];
  for (let i = 0; i < ids.length; i += CONCURRENCY_BATCH_SIZE) {
    const batch = ids.slice(i, i + CONCURRENCY_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map((modelId) =>
        converseBedrockModel({
          modelId,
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
  return {
    bedrock_region: getBedrockRegion(),
    prompt: args.prompt,
    system: args.system ?? null,
    mock: isMock(),
    results,
    succeeded_count,
    failed_count: results.length - succeeded_count,
  };
}
