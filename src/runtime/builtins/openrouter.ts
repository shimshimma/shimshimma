// lib/shims/builtins/openrouter.ts
import {
  MAX_OPENROUTER_COMPARE_MODELS,
  callOpenRouterChat,
  compareOpenRouterModels,
  getOpenRouterBaseUrl,
  getOpenRouterDefaultModel,
  getOpenRouterKeyStatus,
  isOpenRouterConfigured,
  listOpenRouterModels,
  type OpenRouterChatMessage,
} from "@/runtime/engines/openrouter";
import { ShimConfigError, ShimValidationError, type BuiltInShimDefinition } from "@/runtime/types";
import type { ShimExecutionContext } from "@/runtime/types";

async function routeOpenRouterChat(
  ctx: ShimExecutionContext,
  args: Parameters<typeof callOpenRouterChat>[0],
) {
  let native: Awaited<ReturnType<typeof callOpenRouterChat>> | undefined;
  const messages = [
    ...(args.system ? [{ role: "system" as const, content: args.system }] : []),
    ...(args.messages ?? []),
    ...(args.prompt ? [{ role: "user" as const, content: args.prompt }] : []),
  ];
  const invoke = async () => {
    native = await callOpenRouterChat(args);
    return native.reply;
  };
  const reply = ctx.requestAI
    ? await ctx.requestAI({
        model: args.model ?? getOpenRouterDefaultModel(),
        messages,
        requiredFormat: args.responseFormat ? "json" : "text",
      }, invoke)
    : await invoke();
  return native ?? {
    model_requested: args.model ?? getOpenRouterDefaultModel(),
    model_used: args.model ?? getOpenRouterDefaultModel(),
    ok: true,
    reply,
    latency_ms: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    finish_reason: "stop",
    generation_id: null,
    cost_usd: null,
  };
}

export const openRouterShim: BuiltInShimDefinition = {
  name: "openrouter",
  tasks: ["list_models", "ask_model", "compare_models", "key_status"],
  timeoutMs: 120_000,

  validate(taskName, inputs) {
    if (taskName === "ask_model" || taskName === "compare_models") {
      const prompt = typeof inputs.prompt === "string" ? inputs.prompt.trim() : "";
      const messages = Array.isArray(inputs.messages) ? inputs.messages : [];
      if (taskName === "ask_model" && !prompt && messages.length === 0) {
        throw new ShimValidationError("Missing required inline input 'prompt' or 'messages'", {
          fieldPath: "prompt",
        });
      }
      if (taskName === "compare_models" && !prompt) {
        throw new ShimValidationError("Missing required inline input 'prompt'", {
          fieldPath: "prompt",
        });
      }
      if (prompt.length > 64000) {
        throw new ShimValidationError(
          `Prompt length ${prompt.length} exceeds max 64000 characters`,
          { fieldPath: "prompt" },
        );
      }
    }
  },

  async probeReadiness(args) {
    const ok = isOpenRouterConfigured();
    if (!ok) {
      return {
        state: "needs_secrets",
        summary: "Set OPENROUTER_API_KEY in Amplify secrets.",
        checks: [
          {
            name: "openrouter_api_key",
            ok: false,
            detail: "Missing OPENROUTER_API_KEY secret in Amplify.",
          },
        ],
      };
    }

    if (args.liveQuotaCheck && process.env.MOCK_AWS_BRIDGE !== "true") {
      const keyInfo = await getOpenRouterKeyStatus();
      if (keyInfo.error) {
        return {
          state: "failed",
          summary: `OpenRouter key check failed: ${keyInfo.error}`.slice(0, 240),
          checks: [{ name: "openrouter_key_status", ok: false, detail: keyInfo.error }],
        };
      }
      if (typeof keyInfo.limit_remaining === "number" && keyInfo.limit_remaining <= 0) {
        return {
          state: "failed",
          summary: "OpenRouter quota/credits exhausted (limit_remaining=0).",
          checks: [
            {
              name: "openrouter_credits",
              ok: false,
              detail: `Remaining credits: ${keyInfo.limit_remaining}`,
            },
          ],
        };
      }
      return {
        state: "ready",
        summary: `OpenRouter bridge ready (remaining=${keyInfo.limit_remaining ?? "unlimited"}).`,
        checks: [
          {
            name: "openrouter_key_status",
            ok: true,
            detail: `Key active (remaining=${keyInfo.limit_remaining ?? "unlimited"}).`,
          },
        ],
      };
    }

    return {
      state: "ready",
      summary: "OpenRouter bridge is ready.",
      checks: [
        {
          name: "openrouter_api_key",
          ok: true,
          detail: "OPENROUTER_API_KEY configured in Amplify.",
        },
      ],
    };
  },

  async execute(ctx) {
    const inputMap = ctx.inputs;

    if (ctx.taskName === "list_models") {
      const live = inputMap.live !== false;
      const freeOnly = inputMap.free_only === true;
      const provider =
        typeof inputMap.provider === "string" && inputMap.provider.trim()
          ? inputMap.provider.trim()
          : undefined;
      const search =
        typeof inputMap.search === "string" && inputMap.search.trim()
          ? inputMap.search.trim()
          : undefined;
      const limit =
        typeof inputMap.limit === "number" && Number.isFinite(inputMap.limit)
          ? Math.min(Math.max(Math.round(inputMap.limit), 1), 500)
          : 100;
      const listed = await listOpenRouterModels({ live, freeOnly, provider, search, limit });
      const payloadObj = {
        base_url: getOpenRouterBaseUrl(),
        default_model: getOpenRouterDefaultModel(),
        source: listed.source,
        free_only: freeOnly,
        ...(provider ? { provider } : {}),
        ...(search ? { search } : {}),
        total_available: listed.total_available,
        count: listed.models.length,
        max_compare_models: MAX_OPENROUTER_COMPARE_MODELS,
        models: listed.models,
        ...(listed.live_error ? { live_error: listed.live_error } : {}),
      };
      const art = await ctx.saveJsonArtifact("openrouter_models.json", payloadObj);
      const summary = `Listed ${listed.models.length} OpenRouter model(s) (${listed.source}, ${listed.total_available} total)`;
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

    if (ctx.taskName === "key_status") {
      if (process.env.MOCK_AWS_BRIDGE !== "true" && !isOpenRouterConfigured()) {
        throw new ShimConfigError("OPENROUTER_API_KEY is not configured.", {
          hint: "Set OPENROUTER_API_KEY in Amplify secrets and redeploy.",
        });
      }
      const keyInfo = await getOpenRouterKeyStatus();
      const ok = keyInfo.configured && !keyInfo.error;
      const art = await ctx.saveJsonArtifact("openrouter_key_status.json", keyInfo);
      const summary = ok
        ? `OpenRouter key active (label=${keyInfo.label ?? "unknown"}, remaining=${keyInfo.limit_remaining ?? "unlimited"})`
        : `OpenRouter key check failed: ${keyInfo.error ?? "not configured"}`.slice(0, 240);
      return {
        state: ok ? "succeeded" : "failed",
        httpStatus: ok ? 200 : 502,
        summary,
        ...(ok
          ? {}
          : {
              error: keyInfo.error ?? "OpenRouter key check failed",
              errorCode: "AUTH_FAILED",
              errorHint: "Verify OPENROUTER_API_KEY is valid and has not been revoked in OpenRouter.",
            }),
        result: {
          artifact_id: art.artifact_id,
          download_url: art.download_url,
          s3_backup_key: art.s3_backup_key,
          sha256: art.sha256,
          ...keyInfo,
        },
        backupExtras: { s3_asset_backup_key: art.s3_backup_key },
      };
    }

    if (ctx.aiMode !== "custom_ai" && process.env.MOCK_AWS_BRIDGE !== "true" && !isOpenRouterConfigured()) {
      throw new ShimConfigError("OPENROUTER_API_KEY is not configured.", {
        hint: "Set OPENROUTER_API_KEY in Amplify secrets and redeploy.",
      });
    }

    const prompt = typeof inputMap.prompt === "string" ? inputMap.prompt.trim() : "";
    const rawMessages = Array.isArray(inputMap.messages) ? inputMap.messages : [];
    const messages: OpenRouterChatMessage[] = rawMessages
      .filter(
        (m): m is { role: "system" | "user" | "assistant"; content: string } =>
          Boolean(
            m &&
              typeof m === "object" &&
              "role" in m &&
              (m.role === "system" || m.role === "user" || m.role === "assistant") &&
              "content" in m &&
              typeof m.content === "string",
          ),
      )
      .map((m) => ({ role: m.role, content: m.content }));
    const system =
      typeof inputMap.system === "string" && inputMap.system.trim()
        ? inputMap.system.trim()
        : undefined;
    const temperature =
      typeof inputMap.temperature === "number" && Number.isFinite(inputMap.temperature)
        ? inputMap.temperature
        : undefined;
    const topP =
      typeof inputMap.top_p === "number" && Number.isFinite(inputMap.top_p)
        ? inputMap.top_p
        : undefined;
    const maxTokens =
      typeof inputMap.max_tokens === "number" && Number.isFinite(inputMap.max_tokens)
        ? Math.min(Math.max(Math.round(inputMap.max_tokens), 1), 16384)
        : 256;
    const responseFormat =
      inputMap.response_format &&
      typeof inputMap.response_format === "object" &&
      !Array.isArray(inputMap.response_format)
        ? (inputMap.response_format as Record<string, unknown>)
        : undefined;

    let targetModels: string[];
    if (ctx.taskName === "ask_model") {
      const picked =
        (typeof inputMap.model === "string" && inputMap.model.trim()) ||
        (typeof inputMap.model_id === "string" && inputMap.model_id.trim()) ||
        getOpenRouterDefaultModel();
      targetModels = [picked];
    } else {
      const rawModels = Array.isArray(inputMap.models)
        ? inputMap.models
        : Array.isArray(inputMap.model_ids)
          ? inputMap.model_ids
          : [];
      const cleaned = rawModels.filter(
        (m): m is string => typeof m === "string" && m.trim().length > 0,
      );
      targetModels =
        cleaned.length > 0
          ? Array.from(new Set(cleaned.map((m) => m.trim()))).slice(
              0,
              MAX_OPENROUTER_COMPARE_MODELS,
            )
          : ["google/gemma-3-27b-it:free", "meta-llama/llama-3.3-70b-instruct:free"];
    }

    const firstModel = targetModels[0] ?? getOpenRouterDefaultModel();
    const report =
      ctx.taskName === "ask_model"
        ? await routeOpenRouterChat(ctx, {
            model: firstModel,
            prompt: prompt || undefined,
            messages: messages.length > 0 ? messages : undefined,
            system,
            temperature,
            maxTokens,
            topP,
            responseFormat,
          }).then((single) => ({
            base_url: getOpenRouterBaseUrl(),
            prompt: prompt || null,
            system: system ?? null,
            mock: process.env.MOCK_AWS_BRIDGE === "true",
            results: [single],
            succeeded_count: single.ok ? 1 : 0,
            failed_count: single.ok ? 0 : 1,
            total_cost_usd: single.cost_usd,
          }))
        : ctx.aiMode !== "custom_ai"
          ? await compareOpenRouterModels({
            models: targetModels,
            prompt,
            system,
            temperature,
            maxTokens,
          })
          : await (async () => {
              const results = [];
              for (const model of targetModels.slice(0, MAX_OPENROUTER_COMPARE_MODELS)) {
                results.push(await routeOpenRouterChat(ctx, { model, prompt, system, temperature, maxTokens }));
              }
              const succeeded_count = results.filter((item) => item.ok).length;
              return {
                base_url: getOpenRouterBaseUrl(),
                prompt,
                system: system ?? null,
                mock: false,
                results,
                succeeded_count,
                failed_count: results.length - succeeded_count,
                total_cost_usd: null,
              };
            })();

    const anySucceeded = report.succeeded_count > 0;
    const art = await ctx.saveJsonArtifact("openrouter_report.json", report);
    const summary = anySucceeded
      ? `OpenRouter ${ctx.taskName}: ${report.succeeded_count}/${report.results.length} succeeded`
      : `OpenRouter ${ctx.taskName}: 0/${report.results.length} succeeded (${report.results[0]?.error ?? "all failed"})`.slice(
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
      error: report.results[0]?.error ?? "All OpenRouter model calls failed",
      errorCode: "UPSTREAM_ERROR",
      errorHint:
        "Run openrouter.key_status to check remaining credits, or run openrouter.list_models with free_only: true.",
      errorDetails: {
        failed_models: report.results
          .filter((r) => !r.ok)
          .slice(0, 10)
          .map((r) => ({ model: r.model_requested, error: r.error ?? "failed" })),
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
