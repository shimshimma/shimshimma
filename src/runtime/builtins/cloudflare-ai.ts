// src/runtime/builtins/cloudflare-ai.ts
import {
  MAX_CLOUDFLARE_COMPARE_MODELS,
  callCloudflareChat,
  compareCloudflareModels,
  getCloudflareApiBaseUrl,
  getCloudflareDefaultModel,
  getCloudflareKeyStatus,
  getMissingCloudflareEnvVars,
  isCloudflareConfigured,
  isValidCloudflareModelId,
  listCloudflareModels,
  runCloudflareAiModel,
  type CloudflareChatMessage,
} from "@/runtime/engines/cloudflare";
import { ShimConfigError, ShimValidationError, type BuiltInShimDefinition } from "@/runtime/types";
import type { ShimExecutionContext } from "@/runtime/types";

async function routeCloudflareChat(
  ctx: ShimExecutionContext,
  args: Parameters<typeof callCloudflareChat>[0],
) {
  let native: Awaited<ReturnType<typeof callCloudflareChat>> | undefined;
  const messages = [
    ...(args.system ? [{ role: "system" as const, content: args.system }] : []),
    ...(args.messages ?? []),
    ...(args.prompt ? [{ role: "user" as const, content: args.prompt }] : []),
  ];
  const invoke = async () => {
    native = await callCloudflareChat(args);
    return native.reply;
  };
  const reply = ctx.requestAI
    ? await ctx.requestAI({
        model: args.model ?? getCloudflareDefaultModel(),
        messages,
        requiredFormat: args.responseFormat ? "json" : "text",
      }, invoke)
    : await invoke();
  return native ?? {
    model_requested: args.model,
    model_used: args.model,
    ok: true,
    reply,
    latency_ms: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    finish_reason: "stop",
    error: undefined,
  };
}

function extensionForMime(mime: string): string {
  const low = mime.toLowerCase();
  if (low.includes("png")) return "png";
  if (low.includes("jpeg") || low.includes("jpg")) return "jpg";
  if (low.includes("webp")) return "webp";
  if (low.includes("mpeg") || low.includes("mp3")) return "mp3";
  if (low.includes("wav")) return "wav";
  if (low.includes("ogg")) return "ogg";
  if (low.includes("mp4")) return "mp4";
  return "bin";
}

export const cloudflareAiShim: BuiltInShimDefinition = {
  name: "cloudflare-ai",
  tasks: ["list_models", "ask_model", "compare_models", "run_model", "key_status"],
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
      if (prompt.length > 64_000) {
        throw new ShimValidationError(
          `Prompt length ${prompt.length} exceeds max 64000 characters`,
          { fieldPath: "prompt" },
        );
      }
    } else if (taskName === "run_model") {
      const model = typeof inputs.model === "string" ? inputs.model.trim() : "";
      if (!model) {
        throw new ShimValidationError("Missing required inline input 'model'", {
          fieldPath: "model",
        });
      }
      if (!isValidCloudflareModelId(model)) {
        throw new ShimValidationError(
          `Invalid Cloudflare Workers AI model ID '${model}'. Expected '@cf/org/model' or '@hf/org/model'.`,
          { fieldPath: "model" },
        );
      }
      const payload = inputs.payload ?? inputs.input;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ShimValidationError("Missing required object input 'payload' (or 'input')", {
          fieldPath: "payload",
        });
      }
    }
  },

  async probeReadiness(args) {
    const missing = getMissingCloudflareEnvVars();
    if (process.env.MOCK_AWS_BRIDGE !== "true" && missing.length > 0) {
      return {
        state: "needs_secrets",
        summary: `Set ${missing.join(" and ")} via ./setup.sh cloudflare or Amplify secrets.`,
        extraMissingSecrets: missing,
        checks: missing.map((key) => ({
          name: key.toLowerCase(),
          ok: false,
          detail: `Missing ${key} secret in Amplify.`,
        })),
      };
    }

    if (args.liveQuotaCheck && process.env.MOCK_AWS_BRIDGE !== "true") {
      const status = await getCloudflareKeyStatus();
      if (!status.valid) {
        return {
          state: "failed",
          summary: `Cloudflare token check failed: ${status.error ?? status.token_status ?? "inactive"}`.slice(
            0,
            240,
          ),
          checks: [
            {
              name: "cloudflare_token_verify",
              ok: false,
              detail: status.error ?? `Token status: ${status.token_status ?? "unknown"}`,
            },
          ],
        };
      }
      return {
        state: "ready",
        summary: `Cloudflare Workers AI ready (token ${status.token_status ?? "active"}).`,
        checks: [
          {
            name: "cloudflare_token_verify",
            ok: true,
            detail: `Token active (default model: ${status.default_model}).`,
          },
        ],
      };
    }

    return {
      state: "ready",
      summary: "Cloudflare Workers AI bridge is ready.",
      checks: [
        {
          name: "cloudflare_secrets",
          ok: true,
          detail: "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID configured.",
        },
      ],
    };
  },

  async execute(ctx) {
    const inputMap = ctx.inputs;

    if (ctx.taskName === "list_models") {
      const live = inputMap.live !== false;
      const task =
        typeof inputMap.task === "string" && inputMap.task.trim()
          ? inputMap.task.trim()
          : undefined;
      const search =
        typeof inputMap.search === "string" && inputMap.search.trim()
          ? inputMap.search.trim()
          : undefined;
      const limit =
        typeof inputMap.limit === "number" && Number.isFinite(inputMap.limit)
          ? Math.min(Math.max(Math.round(inputMap.limit), 1), 500)
          : 100;
      const listed = await listCloudflareModels({ live, task, search, limit });
      const payloadObj = {
        base_url: getCloudflareApiBaseUrl(),
        default_model: getCloudflareDefaultModel(),
        source: listed.source,
        ...(task ? { task } : {}),
        ...(search ? { search } : {}),
        total_available: listed.total_available,
        count: listed.models.length,
        max_compare_models: MAX_CLOUDFLARE_COMPARE_MODELS,
        models: listed.models,
        ...(listed.live_error ? { live_error: listed.live_error } : {}),
      };
      const art = await ctx.saveJsonArtifact("cloudflare_models.json", payloadObj);
      return {
        state: "succeeded",
        summary: `Listed ${listed.models.length} Cloudflare Workers AI model(s) (${listed.source})`,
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
      const status = await getCloudflareKeyStatus();
      const ok = status.configured && status.valid;
      const art = await ctx.saveJsonArtifact("cloudflare_key_status.json", status);
      return {
        state: ok ? "succeeded" : "failed",
        httpStatus: ok ? 200 : 502,
        summary: ok
          ? `Cloudflare API token active (default=${status.default_model})`
          : `Cloudflare key check failed: ${status.error ?? "not configured"}`.slice(0, 240),
        ...(ok
          ? {}
          : {
              error: status.error ?? "Cloudflare token check failed",
              errorCode: "AUTH_FAILED",
              errorHint:
                "Verify CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID via ./setup.sh cloudflare or Amplify secrets.",
            }),
        result: {
          artifact_id: art.artifact_id,
          download_url: art.download_url,
          s3_backup_key: art.s3_backup_key,
          sha256: art.sha256,
          ...status,
        },
        backupExtras: { s3_asset_backup_key: art.s3_backup_key },
      };
    }

    if (!isCloudflareConfigured()) {
      const missing = getMissingCloudflareEnvVars();
      throw new ShimConfigError(`Missing Cloudflare secret(s): ${missing.join(", ")}.`, {
        hint: "Run ./setup.sh cloudflare (or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Amplify secrets) and redeploy.",
      });
    }

    if (ctx.taskName === "run_model") {
      const model = String(inputMap.model ?? "").trim();
      const payload = (inputMap.payload ?? inputMap.input) as Record<string, unknown>;
      ctx.log(`Running Cloudflare Workers AI model ${model}`);
      const ran = await runCloudflareAiModel({ model, payload });
      if (!ran.ok) {
        return {
          state: "failed",
          httpStatus: ran.http_status && ran.http_status < 500 ? ran.http_status : 502,
          summary: `Workers AI run failed for ${model}: ${ran.error}`.slice(0, 240),
          error: ran.error,
          errorCode: ran.http_status === 401 || ran.http_status === 403 ? "AUTH_FAILED" : "UPSTREAM_ERROR",
        };
      }
      if (ran.is_binary) {
        const ext = extensionForMime(ran.content_type);
        const art = await ctx.saveArtifact({
          name: `cloudflare_output.${ext}`,
          contentType: ran.content_type,
          bytes: ran.bytes,
          meta: { model, latency_ms: ran.latency_ms },
        });
        return {
          state: "succeeded",
          summary: `Workers AI ${model} produced ${ran.bytes.length} byte(s) (${ran.content_type}) in ${ran.latency_ms}ms`,
          result: {
            artifact_id: art.artifact_id,
            download_url: art.download_url,
            inline_url: art.inline_url,
            s3_backup_key: art.s3_backup_key,
            sha256: art.sha256,
            model,
            content_type: ran.content_type,
            byte_size: ran.bytes.length,
            latency_ms: ran.latency_ms,
          },
          backupExtras: { s3_asset_backup_key: art.s3_backup_key },
        };
      }
      const outObj = {
        model,
        latency_ms: ran.latency_ms,
        result: ran.result,
      };
      const art = await ctx.saveJsonArtifact("cloudflare_run_result.json", outObj);
      return {
        state: "succeeded",
        summary: `Workers AI ${model} completed in ${ran.latency_ms}ms`,
        result: {
          artifact_id: art.artifact_id,
          download_url: art.download_url,
          s3_backup_key: art.s3_backup_key,
          sha256: art.sha256,
          ...outObj,
        },
        backupExtras: { s3_asset_backup_key: art.s3_backup_key },
      };
    }

    const prompt = typeof inputMap.prompt === "string" ? inputMap.prompt.trim() : "";
    const rawMessages = Array.isArray(inputMap.messages) ? inputMap.messages : [];
    const messages: CloudflareChatMessage[] = rawMessages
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

    if (ctx.taskName === "ask_model") {
      const model =
        (typeof inputMap.model === "string" && inputMap.model.trim()) ||
        getCloudflareDefaultModel();
      ctx.log(`Calling Cloudflare Workers AI model ${model}`);
      const res = await routeCloudflareChat(ctx, {
        model,
        prompt: prompt || undefined,
        messages: messages.length > 0 ? messages : undefined,
        system,
        temperature,
        topP,
        maxTokens,
        responseFormat,
      });
      const payloadObj = {
        base_url: getCloudflareApiBaseUrl(),
        results: [res],
        succeeded_count: res.ok ? 1 : 0,
        failed_count: res.ok ? 0 : 1,
      };
      const art = await ctx.saveJsonArtifact("cloudflare_reply.json", payloadObj);
      return {
        state: res.ok ? "succeeded" : "failed",
        httpStatus: res.ok ? 200 : 502,
        summary: res.ok
          ? `${res.model_used} replied in ${res.latency_ms}ms (${res.total_tokens} tokens)`
          : `Cloudflare call failed for ${model}: ${res.error ?? "error"}`.slice(0, 240),
        ...(res.ok ? {} : { error: res.error, errorCode: "UPSTREAM_ERROR" }),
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

    const rawModels = Array.isArray(inputMap.models) ? inputMap.models : [];
    const targetModels =
      rawModels.length > 0
        ? rawModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [getCloudflareDefaultModel(), "@cf/meta/llama-3.2-3b-instruct"];
    ctx.log(`Comparing ${targetModels.length} Cloudflare Workers AI model(s)`);
    const cmp = ctx.aiMode !== "custom_ai"
      ? await compareCloudflareModels({
      models: targetModels,
      prompt,
      system,
      temperature,
      maxTokens,
      })
      : await (async () => {
          const results = [];
          for (const model of targetModels.slice(0, MAX_CLOUDFLARE_COMPARE_MODELS)) {
            results.push(await routeCloudflareChat(ctx, { model, prompt, system, temperature, maxTokens }));
          }
          return {
            base_url: getCloudflareApiBaseUrl(),
            results,
            succeeded_count: results.filter((item) => item.ok).length,
            failed_count: results.filter((item) => !item.ok).length,
          };
        })();
    const art = await ctx.saveJsonArtifact("cloudflare_compare.json", cmp);
    return {
      state: cmp.succeeded_count > 0 ? "succeeded" : "failed",
      httpStatus: cmp.succeeded_count > 0 ? 200 : 502,
      summary: `Compared ${cmp.results.length} Cloudflare model(s): ${cmp.succeeded_count} succeeded, ${cmp.failed_count} failed`,
      ...(cmp.succeeded_count === 0
        ? {
            error: cmp.results.map((r) => r.error).filter(Boolean).join("; ") || "All models failed",
            errorCode: "UPSTREAM_ERROR",
          }
        : {}),
      result: {
        artifact_id: art.artifact_id,
        download_url: art.download_url,
        s3_backup_key: art.s3_backup_key,
        sha256: art.sha256,
        ...cmp,
      },
      backupExtras: { s3_asset_backup_key: art.s3_backup_key },
    };
  },
};
