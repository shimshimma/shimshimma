import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cloudflareAiShim } from "@/runtime/builtins/cloudflare-ai";
import {
  CURATED_CLOUDFLARE_MODELS,
  getMissingCloudflareEnvVars,
  isCloudflareConfigured,
  isValidCloudflareAccountId,
  isValidCloudflareModelId,
} from "@/runtime/engines/cloudflare";
import type { ShimExecutionContext } from "@/runtime/types";

function withEnv(overrides: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeCtx(taskName: string, inputs: Record<string, unknown>): ShimExecutionContext {
  return {
    tenantId: "default",
    clientId: "test",
    namespace: "demo",
    requestId: "req_cf_test",
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
    jobId: "job_cf_test",
    shimVersionId: "cloudflare-ai@1.0.0",
    shimName: "cloudflare-ai",
    taskName,
    runtime: "aws_bridge",
    aiPolicy: "hosted_api",
    manifest: {},
    rawInputs: [],
    inputs,
    async saveArtifact(opts) {
      return {
        artifact_id: "art_cf_bin",
        name: opts.name,
        mime_type: opts.contentType,
        byte_size: opts.bytes.length,
        sha256: "abc",
        download_url: "/api/artifacts/art_cf_bin/download",
        inline_url: "/api/artifacts/art_cf_bin/download?inline=1",
        s3_backup_key: null,
      };
    },
    async saveJsonArtifact(name, payload) {
      const len = Buffer.byteLength(JSON.stringify(payload), "utf-8");
      return {
        artifact_id: "art_cf_json",
        name,
        mime_type: "application/json",
        byte_size: len,
        sha256: "def",
        download_url: "/api/artifacts/art_cf_json/download",
        inline_url: "/api/artifacts/art_cf_json/download?inline=1",
        s3_backup_key: null,
      };
    },
    log() {},
  };
}

describe("cloudflare-ai shim", () => {
  it("validates Workers AI model IDs and hex account IDs", () => {
    assert.equal(isValidCloudflareModelId("@cf/meta/llama-3.3-70b-instruct-fp8-fast"), true);
    assert.equal(isValidCloudflareModelId("@hf/thebloke/zephyr-7b-beta-awq"), true);
    assert.equal(isValidCloudflareModelId("meta/llama-3"), false);
    assert.equal(isValidCloudflareModelId("@cf/../etc/passwd"), false);

    assert.equal(isValidCloudflareAccountId("0123456789abcdef0123456789abcdef"), true);
    assert.equal(isValidCloudflareAccountId("not-hex!"), false);
  });

  it("reports missing secrets and readiness accurately", async () => {
    await withEnv(
      {
        MOCK_AWS_BRIDGE: undefined,
        CLOUDFLARE_API_TOKEN: undefined,
        CLOUDFLARE_ACCOUNT_ID: undefined,
      },
      async () => {
        assert.deepEqual(getMissingCloudflareEnvVars(), [
          "CLOUDFLARE_API_TOKEN",
          "CLOUDFLARE_ACCOUNT_ID",
        ]);
        assert.equal(isCloudflareConfigured(), false);
        const probe = await cloudflareAiShim.probeReadiness({
          tenantId: "default",
          manifest: {},
        });
        assert.equal(probe.state, "needs_secrets");
      },
    );

    await withEnv(
      {
        MOCK_AWS_BRIDGE: undefined,
        CLOUDFLARE_API_TOKEN: "dummy-cf-token-123",
        CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      },
      async () => {
        assert.deepEqual(getMissingCloudflareEnvVars(), []);
        assert.equal(isCloudflareConfigured(), true);
        const probe = await cloudflareAiShim.probeReadiness({
          tenantId: "default",
          manifest: {},
        });
        assert.equal(probe.state, "ready");
      },
    );
  });

  it("validates required inputs for ask_model, compare_models, and run_model", () => {
    assert.throws(() => cloudflareAiShim.validate?.("ask_model", {}), /prompt/i);
    assert.throws(() => cloudflareAiShim.validate?.("compare_models", {}), /prompt/i);
    assert.throws(
      () => cloudflareAiShim.validate?.("run_model", { model: "bad-id", payload: {} }),
      /Invalid Cloudflare Workers AI model ID/i,
    );
    assert.throws(
      () =>
        cloudflareAiShim.validate?.("run_model", {
          model: "@cf/baai/bge-base-en-v1.5",
        }),
      /payload/i,
    );
  });

  it("executes all 5 Workers AI tasks cleanly under MOCK_AWS_BRIDGE=true", async () => {
    await withEnv({ MOCK_AWS_BRIDGE: "true" }, async () => {
      const modelsRes = await cloudflareAiShim.execute(makeCtx("list_models", {}));
      assert.equal(modelsRes.state, "succeeded");
      assert.equal((modelsRes.result?.models as unknown[]).length, CURATED_CLOUDFLARE_MODELS.length);

      const askRes = await cloudflareAiShim.execute(
        makeCtx("ask_model", { prompt: "Hello edge!" }),
      );
      assert.equal(askRes.state, "succeeded");
      assert.equal(askRes.result?.succeeded_count, 1);

      const cmpRes = await cloudflareAiShim.execute(
        makeCtx("compare_models", {
          models: ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/openai/gpt-oss-20b"],
          prompt: "Compare speed",
        }),
      );
      assert.equal(cmpRes.state, "succeeded");
      assert.equal(cmpRes.result?.succeeded_count, 2);

      const runRes = await cloudflareAiShim.execute(
        makeCtx("run_model", {
          model: "@cf/baai/bge-base-en-v1.5",
          payload: { text: ["hello"] },
        }),
      );
      assert.equal(runRes.state, "succeeded");

      const keyRes = await cloudflareAiShim.execute(makeCtx("key_status", {}));
      assert.equal(keyRes.state, "succeeded");
      assert.equal(keyRes.result?.valid, true);
    });
  });
});
