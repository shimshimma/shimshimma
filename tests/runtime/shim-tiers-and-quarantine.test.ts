import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  areAllEnabledTiersQuarantined,
  getSupportedTiersForShim,
  isOpenRouterFreeModelId,
  parseShimTiers,
  resolveShimTaskTier,
} from "@/runtime/tiers";
import type { InstalledShim } from "@/runtime/store";
import { executeBuiltInShim } from "@/runtime/runtime";
import { redactForReadOnlyView } from "@/core/workspace-status";

describe("shim tiers (free vs paid enablement & independent quotas)", () => {
  it("classifies OpenRouter free and paid model IDs accurately", () => {
    assert.equal(isOpenRouterFreeModelId("google/gemma-3-27b-it:free"), true);
    assert.equal(isOpenRouterFreeModelId("deepseek/deepseek-chat-v3-0324:free"), true);
    assert.equal(isOpenRouterFreeModelId("vendor/new-model:free"), true);
    assert.equal(isOpenRouterFreeModelId("openrouter/auto"), false);
    assert.equal(isOpenRouterFreeModelId("openai/gpt-4o-mini"), false);
  });

  it("declares supported tiers per shim", () => {
    assert.deepEqual(getSupportedTiersForShim("openrouter@1.0.0"), { free: true, paid: true });
    assert.deepEqual(getSupportedTiersForShim("claymation@1.0.0"), { free: true, paid: true });
    assert.deepEqual(getSupportedTiersForShim("bedrock@1.0.0"), { free: true, paid: true });
    assert.deepEqual(getSupportedTiersForShim("polly@1.0.0"), { free: false, paid: true });
    assert.deepEqual(getSupportedTiersForShim("amplify-knowledge-base@1.0.0"), { free: true, paid: false });
    assert.deepEqual(getSupportedTiersForShim("playwright@1.0.0"), { free: true, paid: false });
    assert.deepEqual(getSupportedTiersForShim("delegate@1.0.0"), { free: true, paid: false });
    assert.deepEqual(getSupportedTiersForShim("youtube-upload@1.0.0"), { free: true, paid: false });
  });

  it("resolves task tiers accurately across openrouter, claymation, bedrock, and polly", () => {
    assert.equal(
      resolveShimTaskTier({ shimName: "openrouter", taskName: "list_models", inputs: {} }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({ shimName: "openrouter", taskName: "key_status", inputs: {} }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "openrouter",
        taskName: "ask_model",
        inputs: { model: "google/gemma-3-27b-it:free" },
      }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "openrouter",
        taskName: "ask_model",
        inputs: { model: "openai/gpt-4o-mini" },
      }),
      "paid",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "openrouter",
        taskName: "compare_models",
        inputs: { models: ["google/gemma-3-27b-it:free", "openai/gpt-4o-mini"] },
      }),
      "paid",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "openrouter",
        taskName: "compare_models",
        inputs: { models: ["google/gemma-3-27b-it:free", "meta-llama/llama-3.3-70b-instruct:free"] },
      }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "openrouter",
        taskName: "ask_model",
        inputs: { tier: "free" },
      }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "claymation",
        taskName: "skill_guide",
        inputs: {},
      }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "claymation",
        taskName: "generate_model",
        inputs: { model: "google/gemini-2.5-flash" },
      }),
      "paid",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "claymation",
        taskName: "generate_model",
        inputs: { model: "google/gemma-3-27b-it:free" },
      }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "bedrock",
        taskName: "list_models",
        inputs: {},
      }),
      "free",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "bedrock",
        taskName: "ask_model",
        inputs: { prompt: "hi" },
      }),
      "paid",
    );
    assert.equal(
      resolveShimTaskTier({
        shimName: "polly",
        taskName: "synthesize",
        inputs: { script: "hello" },
      }),
      "paid",
    );
  });

  it("tracks independent quarantine & enablement state per tier and expires cleanly", () => {
    const now = Date.parse("2026-12-26T12:00:00Z");
    const report = {
      tiers: {
        free: {
          supported: true,
          enabled: true,
          quarantined: true,
          quarantine: {
            quarantined_at: "2026-12-26T11:00:00Z",
            quarantine_until: "2026-12-26T14:00:00Z",
            reason: "free rate limit",
            error_code: "RATE_LIMITED",
            trigger_task: "ask_model",
            retry_after_sec: 7200,
            strike_count: 1,
          },
        },
        paid: {
          supported: true,
          enabled: true,
          quarantined: false,
          quarantine: null,
        },
      },
    };

    const parsed = parseShimTiers("openrouter@1.0.0", "ready", report, { nowMs: now });
    assert.equal(parsed.free.quarantined, true);
    assert.equal(parsed.paid.quarantined, false);
    assert.equal(areAllEnabledTiersQuarantined(parsed), false);

    // If paid tier is disabled while free tier is quarantined, all enabled tiers are quarantined
    const paidOffReport = {
      tiers: {
        ...report.tiers,
        paid: { ...report.tiers.paid, enabled: false },
      },
    };
    const parsedPaidOff = parseShimTiers("openrouter@1.0.0", "quarantined", paidOffReport, { nowMs: now });
    assert.equal(areAllEnabledTiersQuarantined(parsedPaidOff), true);

    // Once past quarantine_until, the free tier automatically clears
    const afterExpiry = parseShimTiers("openrouter@1.0.0", "ready", report, {
      nowMs: now + 3 * 60 * 60 * 1000,
    });
    assert.equal(afterExpiry.free.quarantined, false);
    assert.equal(afterExpiry.free.quarantine, null);
  });

  it("redacts raw tier quarantine reasons for read-only guests while preserving safe status", () => {
    const shims = [
      {
        shim_version_id: "openrouter@1.0.0",
        shim_name: "openrouter",
        version: "1.0.0",
        status: "published",
        readiness_status: "ready",
        readiness_report: {
          tiers: {
            free: {
              supported: true,
              enabled: true,
              quarantined: true,
              quarantine: {
                quarantine_until: "2026-12-26T15:00:00Z",
                reason: "sensitive upstream detail",
                error_code: "RATE_LIMITED",
              },
            },
            paid: {
              supported: true,
              enabled: false,
              quarantined: false,
              quarantine: null,
            },
          },
        },
        manifest_json: {},
        recent_revisions: [],
      },
    ] as unknown as InstalledShim[];

    const out = redactForReadOnlyView({ runsData: null, shims, assets: [] });
    const safeTiers = out.shims[0]?.readiness_report?.tiers as {
      free: { enabled: boolean; quarantined: boolean; quarantine: Record<string, unknown> };
      paid: { enabled: boolean; quarantined: boolean };
    };
    assert.equal(safeTiers.free.enabled, true);
    assert.equal(safeTiers.free.quarantined, true);
    assert.equal(safeTiers.free.quarantine.quarantine_until, "2026-12-26T15:00:00Z");
    assert.equal("reason" in safeTiers.free.quarantine, false);
    assert.equal(safeTiers.paid.enabled, false);
  });

  it("enforces independent free/paid quarantine and disabled gates in executeBuiltInShim", async () => {
    const prevMock = process.env.MOCK_AWS_BRIDGE;
    const prevGate = process.env.REQUIRE_PAID_CLIENT_FOR_PAID_SHIMS;
    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;

    let currentRow = {
      readiness_status: "ready",
      readiness_report_json: {
        tiers: {
          free: {
            supported: true,
            enabled: true,
            quarantined: true,
            quarantine: {
              quarantined_at: new Date().toISOString(),
              quarantine_until: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
              reason: "Free quota reached",
              error_code: "RATE_LIMITED",
              trigger_task: "ask_model",
              retry_after_sec: 7200,
              strike_count: 1,
            },
          },
          paid: {
            supported: true,
            enabled: true,
            quarantined: false,
            quarantine: null,
          },
        },
      } as Record<string, unknown>,
    };

    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        if (sql.includes("FROM public.shim_versions")) {
          return { rows: [currentRow] };
        }
        if (sql.includes("FROM public.client_profiles")) {
          const cid = typeof params?.[1] === "string" ? params[1] : "";
          if (cid === "gemini-paid") {
            return { rows: [{ probe_results_json: { tier: "paid" } }] };
          }
          if (cid === "gemini") {
            return { rows: [{ probe_results_json: { tier: "free" } }] };
          }
          return { rows: [] };
        }
        if (sql.includes("SELECT COALESCE(SUM(amount_usd), 0)")) {
          return { rows: [{ sum: "0" }] };
        }
        return { rows: [] };
      },
      release() {},
    };

    g.__shimshimmaPgPool = {
      connect: async () => fakeClient,
      query: fakeClient.query,
      end: async () => {},
    };
    g.__shimshimmaPgPoolCreatedAt = Date.now();
    process.env.MOCK_AWS_BRIDGE = "true";

    try {
      // 1. Free tier is quarantined -> immediately returns 429 SHIM_QUARANTINED
      const freeRes = await executeBuiltInShim({
        tenantId: "default",
        clientId: "amplify_ui",
        namespace: "demo",
        requestId: "req_tier_free_1",
        idempotencyKey: "00000000-0000-4000-8000-000000000001",
        jobId: "job_tier_free_1",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "google/gemma-3-27b-it:free" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(freeRes.httpStatus, 429);
      assert.equal(freeRes.responseBody.error_code, "SHIM_QUARANTINED");

      // 2. Paid tier is still active -> succeeds in mock mode!
      const paidRes = await executeBuiltInShim({
        tenantId: "default",
        clientId: "amplify_ui",
        namespace: "demo",
        requestId: "req_tier_paid_1",
        idempotencyKey: "00000000-0000-4000-8000-000000000002",
        jobId: "job_tier_paid_1",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "openai/gpt-4o-mini" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(paidRes.httpStatus, 200);
      assert.equal(paidRes.jobResult.tier, "paid");

      // 3. Flip paid tier OFF and free tier ON -> paid returns 403 SHIM_TIER_DISABLED, free succeeds
      currentRow = {
        readiness_status: "ready",
        readiness_report_json: {
          tiers: {
            free: { supported: true, enabled: true, quarantined: false, quarantine: null },
            paid: { supported: true, enabled: false, quarantined: false, quarantine: null },
          },
        },
      };

      const paidOffRes = await executeBuiltInShim({
        tenantId: "default",
        clientId: "amplify_ui",
        namespace: "demo",
        requestId: "req_tier_paid_off",
        idempotencyKey: "00000000-0000-4000-8000-000000000003",
        jobId: "job_tier_paid_off",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "openai/gpt-4o-mini" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(paidOffRes.httpStatus, 403);
      assert.equal(paidOffRes.responseBody.error_code, "SHIM_TIER_DISABLED");

      const freeOnRes = await executeBuiltInShim({
        tenantId: "default",
        clientId: "amplify_ui",
        namespace: "demo",
        requestId: "req_tier_free_on",
        idempotencyKey: "00000000-0000-4000-8000-000000000004",
        jobId: "job_tier_free_on",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "google/gemma-3-27b-it:free" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(freeOnRes.httpStatus, 200);
      assert.equal(freeOnRes.jobResult.tier, "free");

      // 4. Enable both shim tiers and REQUIRE_PAID_CLIENT_FOR_PAID_SHIMS=true
      currentRow = {
        readiness_status: "ready",
        readiness_report_json: {
          tiers: {
            free: { supported: true, enabled: true, quarantined: false, quarantine: null },
            paid: { supported: true, enabled: true, quarantined: false, quarantine: null },
          },
        },
      };
      process.env.REQUIRE_PAID_CLIENT_FOR_PAID_SHIMS = "true";

      const freeClientPaidTask = await executeBuiltInShim({
        tenantId: "default",
        clientId: "gemini",
        namespace: "demo",
        requestId: "req_client_tier_block",
        idempotencyKey: "00000000-0000-4000-8000-000000000005",
        jobId: "job_client_tier_block",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "openai/gpt-4o-mini" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(freeClientPaidTask.httpStatus, 403);
      assert.equal(freeClientPaidTask.responseBody.error_code, "CLIENT_TIER_REQUIRED");

      const freeClientFreeTask = await executeBuiltInShim({
        tenantId: "default",
        clientId: "gemini",
        namespace: "demo",
        requestId: "req_client_tier_free_ok",
        idempotencyKey: "00000000-0000-4000-8000-000000000006",
        jobId: "job_client_tier_free_ok",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "google/gemma-3-27b-it:free" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(freeClientFreeTask.httpStatus, 200);
      assert.equal(freeClientFreeTask.jobResult.tier, "free");

      const paidClientPaidTask = await executeBuiltInShim({
        tenantId: "default",
        clientId: "gemini-paid",
        namespace: "demo",
        requestId: "req_client_tier_paid_ok",
        idempotencyKey: "00000000-0000-4000-8000-000000000007",
        jobId: "job_client_tier_paid_ok",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "openai/gpt-4o-mini" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(paidClientPaidTask.httpStatus, 200);
      assert.equal(paidClientPaidTask.jobResult.tier, "paid");
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevMock === undefined) delete process.env.MOCK_AWS_BRIDGE;
      else process.env.MOCK_AWS_BRIDGE = prevMock;
      if (prevGate === undefined) delete process.env.REQUIRE_PAID_CLIENT_FOR_PAID_SHIMS;
      else process.env.REQUIRE_PAID_CLIENT_FOR_PAID_SHIMS = prevGate;
    }
  });
});
