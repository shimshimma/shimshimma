// lib/shims/builtins/bedrock.ts
import {
  CURATED_BEDROCK_MODELS,
  MAX_COMPARE_MODELS,
  compareBedrockModels,
  converseBedrockModel,
  getBedrockRegion,
  isBedrockConfigured,
  listBedrockModels,
} from "@/aws/bridge";
import { ShimConfigError, ShimValidationError, type BuiltInShimDefinition, type ShimExecutionContext } from "@/runtime/types";

async function routeBedrockChat(
  ctx: ShimExecutionContext,
  args: Parameters<typeof converseBedrockModel>[0],
) {
  let native: Awaited<ReturnType<typeof converseBedrockModel>> | undefined;
  const invoke = async () => {
    native = await converseBedrockModel(args);
    return native.reply;
  };
  const reply = ctx.requestAI
    ? await ctx.requestAI({
        model: args.modelId,
        messages: [
          ...(args.system ? [{ role: "system" as const, content: args.system }] : []),
          { role: "user", content: args.prompt },
        ],
        requiredFormat: "text",
      }, invoke)
    : await invoke();
  return native ?? {
    model_id: args.modelId,
    ok: true,
    reply,
    latency_ms: 0,
    input_tokens: 0,
    output_tokens: 0,
    stop_reason: "end_turn",
  };
}

export const bedrockShim: BuiltInShimDefinition = {
  name: "bedrock",
  tasks: ["list_models", "ask_model", "compare_models"],
  timeoutMs: 120_000,

  validate(taskName, inputs) {
    if (taskName === "ask_model" || taskName === "compare_models") {
      const prompt = typeof inputs.prompt === "string" ? inputs.prompt.trim() : "";
      if (!prompt) {
        throw new ShimValidationError("Missing required inline input 'prompt'", {
          fieldPath: "prompt",
        });
      }
      if (prompt.length > 32000) {
        throw new ShimValidationError(
          `Prompt length ${prompt.length} exceeds max 32000 characters`,
          { fieldPath: "prompt" },
        );
      }
    }
  },

  async probeReadiness() {
    const ok = isBedrockConfigured();
    const region = getBedrockRegion();
    return {
      state: ok ? "ready" : "needs_secrets",
      summary: ok
        ? `Bedrock bridge ready (${region}).`
        : "Amazon Bedrock is not configured in Amplify.",
      checks: [
        {
          name: "bedrock_config",
          ok,
          detail: ok
            ? `Bedrock configured in ${region}.`
            : `Missing BEDROCK_REGION or BEDROCK_BRIDGE_* keys (${region}).`,
        },
      ],
      extraMissingSecrets: ok ? [] : ["BEDROCK_REGION"],
    };
  },

  async execute(ctx) {
    const inputMap = ctx.inputs;

    if (ctx.taskName === "list_models") {
      const live = inputMap.live !== false;
      const openOnly = inputMap.open_only === true;
      const provider =
        typeof inputMap.provider === "string" && inputMap.provider.trim()
          ? inputMap.provider.trim()
          : undefined;
      const listed = await listBedrockModels({ live, openOnly, provider });
      const payloadObj = {
        bedrock_region: getBedrockRegion(),
        source: listed.source,
        open_only: openOnly,
        ...(provider ? { provider } : {}),
        count: listed.models.length,
        max_compare_models: MAX_COMPARE_MODELS,
        models: listed.models,
        ...(listed.live_error ? { live_error: listed.live_error } : {}),
      };
      const art = await ctx.saveJsonArtifact("bedrock_models.json", payloadObj);
      const summary = `Listed ${listed.models.length} Bedrock model(s) (${listed.source}, ${getBedrockRegion()})`;
      return {
        state: "succeeded",
        summary,
        result: {
          artifact_id: art.artifact_id,
          download_url: art.download_url,
          s3_backup_key: art.s3_backup_key,
          sha256: art.sha256,
          ...payloadObj,
        },
        backupExtras: { s3_asset_backup_key: art.s3_backup_key },
      };
    }

    const prompt = String(inputMap.prompt ?? "").trim();
    const system =
      typeof inputMap.system === "string" && inputMap.system.trim()
        ? inputMap.system.trim()
        : undefined;
    const temperature =
      typeof inputMap.temperature === "number" && Number.isFinite(inputMap.temperature)
        ? inputMap.temperature
        : undefined;
    const maxTokens =
      typeof inputMap.max_tokens === "number" && Number.isFinite(inputMap.max_tokens)
        ? Math.min(Math.max(Math.round(inputMap.max_tokens), 1), 8192)
        : 256;

    let targetModelIds: string[];
    if (ctx.taskName === "ask_model") {
      const single =
        typeof inputMap.model_id === "string" && inputMap.model_id.trim()
          ? inputMap.model_id.trim()
          : CURATED_BEDROCK_MODELS[0].id;
      targetModelIds = [single];
    } else {
      const rawModels = Array.isArray(inputMap.model_ids)
        ? inputMap.model_ids.filter(
            (m): m is string => typeof m === "string" && m.trim().length > 0,
          )
        : [];
      targetModelIds =
        rawModels.length > 0
          ? Array.from(new Set(rawModels.map((m) => m.trim()))).slice(0, MAX_COMPARE_MODELS)
          : CURATED_BEDROCK_MODELS.slice(0, 2).map((m) => m.id);
    }

    if (ctx.aiMode !== "custom_ai" && process.env.MOCK_AWS_BRIDGE !== "true" && !isBedrockConfigured()) {
      throw new ShimConfigError("Amazon Bedrock is not configured.", {
        hint: "Attach an Amplify Bedrock role or set BEDROCK_REGION and BEDROCK_BRIDGE_* secrets, then redeploy.",
      });
    }

    const firstModelId = targetModelIds[0] ?? "";
    const report =
      ctx.taskName === "ask_model"
        ? await routeBedrockChat(ctx, {
            modelId: firstModelId,
            prompt,
            system,
            temperature,
            maxTokens,
          }).then((single) => ({
            bedrock_region: getBedrockRegion(),
            prompt,
            system: system ?? null,
            mock: process.env.MOCK_AWS_BRIDGE === "true",
            results: [single],
            succeeded_count: single.ok ? 1 : 0,
            failed_count: single.ok ? 0 : 1,
          }))
        : ctx.aiMode !== "custom_ai"
          ? await compareBedrockModels({
            modelIds: targetModelIds,
            prompt,
            system,
            temperature,
            maxTokens,
          })
          : await (async () => {
              const results = [];
              for (const modelId of targetModelIds.slice(0, MAX_COMPARE_MODELS)) {
                results.push(await routeBedrockChat(ctx, { modelId, prompt, system, temperature, maxTokens }));
              }
              return {
                bedrock_region: getBedrockRegion(),
                prompt,
                system: system ?? null,
                mock: false,
                results,
                succeeded_count: results.filter((item) => item.ok).length,
                failed_count: results.filter((item) => !item.ok).length,
              };
            })();

    const anySucceeded = report.succeeded_count > 0;
    const art = await ctx.saveJsonArtifact("bedrock_report.json", report);
    const summary = anySucceeded
      ? `Bedrock ${ctx.taskName}: ${report.succeeded_count}/${report.results.length} succeeded (${report.bedrock_region})`
      : `Bedrock ${ctx.taskName}: 0/${report.results.length} succeeded (${report.results[0]?.error ?? "all failed"})`.slice(
          0,
          240,
        );

    if (anySucceeded) {
      return {
        state: "succeeded",
        summary,
        result: {
          artifact_id: art.artifact_id,
          download_url: art.download_url,
          s3_backup_key: art.s3_backup_key,
          sha256: art.sha256,
          ...report,
        },
        backupExtras: { s3_asset_backup_key: art.s3_backup_key },
      };
    }

    return {
      state: "failed",
      httpStatus: 502,
      summary,
      error: report.results[0]?.error ?? "All Bedrock model calls failed",
      errorCode: "UPSTREAM_ERROR",
      errorHint:
        "Verify model access is enabled in your AWS Bedrock console or call bedrock.list_models to check active IDs in this region.",
      errorDetails: {
        region: report.bedrock_region,
        failed_models: report.results
          .filter((r) => !r.ok)
          .slice(0, 10)
          .map((r) => ({ model_id: r.model_id, error: r.error ?? "failed" })),
      },
      result: {
        artifact_id: art.artifact_id,
        download_url: art.download_url,
        s3_backup_key: art.s3_backup_key,
        sha256: art.sha256,
        ...report,
      },
      backupExtras: { s3_asset_backup_key: art.s3_backup_key },
    };
  },
};
