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
import { ShimConfigError, ShimValidationError, type BuiltInShimDefinition } from "@/runtime/types";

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
        : 512;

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

    const estimatedCost = Number((0.002 * targetModelIds.length).toFixed(4));
    if (process.env.MOCK_AWS_BRIDGE !== "true" && !isBedrockConfigured()) {
      throw new ShimConfigError("Amazon Bedrock is not configured.", {
        hint: "Attach an Amplify Bedrock role or set BEDROCK_REGION and BEDROCK_BRIDGE_* secrets, then redeploy.",
      });
    }
    const spendEntryId = await ctx.debitSpend(estimatedCost);

    const firstModelId = targetModelIds[0] ?? "";
    const report =
      ctx.taskName === "ask_model"
        ? await converseBedrockModel({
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
        : await compareBedrockModels({
            modelIds: targetModelIds,
            prompt,
            system,
            temperature,
            maxTokens,
          });

    const anySucceeded = report.succeeded_count > 0;
    const art = await ctx.saveJsonArtifact("bedrock_report.json", report);
    const summary = anySucceeded
      ? `Bedrock ${ctx.taskName}: ${report.succeeded_count}/${report.results.length} succeeded (${report.bedrock_region})`
      : `Bedrock ${ctx.taskName}: 0/${report.results.length} succeeded (${report.results[0]?.error ?? "all failed"})`.slice(
          0,
          240,
        );

    if (anySucceeded) {
      await ctx.settleSpend(spendEntryId, Number((0.002 * report.succeeded_count).toFixed(4)));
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

    await ctx.refundSpend(spendEntryId);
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
