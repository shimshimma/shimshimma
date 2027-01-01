import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InstalledShim } from "@/runtime/store";
import { executeBuiltInShim } from "@/runtime/runtime";
import { redactForReadOnlyView } from "@/core/workspace-status";

describe("shim-level quarantine & read-only redaction", () => {
  it("redacts raw quarantine reasons for read-only guests while preserving safe countdown", () => {
    const shims = [
      {
        shim_version_id: "openrouter@1.0.0",
        shim_name: "openrouter",
        version: "1.0.0",
        status: "published",
        readiness_status: "quarantined",
        readiness_report: {
          quarantine: {
            quarantine_until: "2026-12-26T15:00:00Z",
            reason: "sensitive upstream detail",
            error_code: "RATE_LIMITED",
          },
        },
        manifest_json: {},
        recent_revisions: [],
      },
    ] as unknown as InstalledShim[];

    const out = redactForReadOnlyView({ runsData: null, shims, assets: [] });
    const safeQ = out.shims[0]?.readiness_report?.quarantine as Record<string, unknown>;
    assert.equal(safeQ.quarantine_until, "2026-12-26T15:00:00Z");
    assert.equal("reason" in safeQ, false);
    assert.equal("tiers" in (out.shims[0]?.readiness_report ?? {}), false);
  });

  it("enforces shim-level quarantine in executeBuiltInShim and allows calls once cleared", async () => {
    const prevMock = process.env.MOCK_AWS_BRIDGE;
    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevMode = process.env.SHIMSHIMMA_MODE;
    process.env.SHIMSHIMMA_MODE = "amplify";
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;

    let currentRow: { readiness_status: string; readiness_report_json: Record<string, unknown> } = {
      readiness_status: "quarantined",
      readiness_report_json: {
        quarantine: {
          quarantined_at: new Date().toISOString(),
          quarantine_until: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          reason: "Upstream quota reached",
          error_code: "RATE_LIMITED",
          trigger_task: "ask_model",
          retry_after_sec: 7200,
          strike_count: 1,
        },
      },
    };

    const fakeClient = {
      async query(sql: string) {
        if (sql.includes("FROM public.shim_versions")) {
          return { rows: [currentRow] };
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
      const blockedRes = await executeBuiltInShim({
        tenantId: "default",
        clientId: "amplify_ui",
        namespace: "demo",
        requestId: "req_q_block_1",
        idempotencyKey: "00000000-0000-4000-8000-000000000001",
        jobId: "job_q_block_1",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" } as const,
        rawInputs: [
          { name: "model", value: "google/gemma-3-27b-it:free" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(blockedRes.httpStatus, 429);
      assert.equal(blockedRes.responseBody.error_code, "SHIM_QUARANTINED");

      currentRow = {
        readiness_status: "ready",
        readiness_report_json: {},
      };

      const okRes = await executeBuiltInShim({
        tenantId: "default",
        clientId: "amplify_ui",
        namespace: "demo",
        requestId: "req_q_ok_1",
        idempotencyKey: "00000000-0000-4000-8000-000000000002",
        jobId: "job_q_ok_1",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" } as const,
        rawInputs: [
          { name: "model", value: "google/gemma-3-27b-it:free" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(okRes.httpStatus, 200);
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevMock === undefined) delete process.env.MOCK_AWS_BRIDGE;
      else process.env.MOCK_AWS_BRIDGE = prevMock;
    }
  });

  it("yields and resumes a custom AI ticket without invoking the shim's provider", async () => {
    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const previousPool = g.__shimshimmaPgPool;
    const previousCreated = g.__shimshimmaPgPoolCreatedAt;
    const fakeClient = {
      async query() { return { rows: [] }; },
      release() {},
    };
    g.__shimshimmaPgPool = {
      connect: async () => fakeClient,
      query: fakeClient.query,
      end: async () => {},
    };
    g.__shimshimmaPgPoolCreatedAt = Date.now();
    try {
      const base = {
        tenantId: "default",
        clientId: "gemini-test-client",
        namespace: "demo",
        requestId: "req_ioc_custom_1",
        idempotencyKey: "ioc-idempotency-key",
        jobId: "job_ioc_custom_1",
        shimVersionId: "openrouter@1.0.0",
        shimName: "openrouter",
        taskName: "ask_model",
        aiPolicy: "hosted_api",
        manifest: { runtime: "aws_bridge", cost_class: "low" } as const,
        rawInputs: [
          { name: "model", value: "google/gemma-3-27b-it:free" },
          { name: "prompt", value: "Return a short greeting." },
        ],
        aiMode: "custom_ai" as const,
        aiRunId: "run_ioc_custom_test",
      };
      const parked = await executeBuiltInShim(base);
      assert.equal(parked.httpStatus, 200);
      assert.equal(parked.jobResult.status, "NEEDS_AI");
      const ticket = parked.jobResult.ticket as { model_hint: string; messages: Array<{ content: string }> };
      assert.equal(ticket.model_hint, "google/gemma-3-27b-it:free");
      assert.equal(ticket.messages.at(-1)?.content, "Return a short greeting.");

      const resumed = await executeBuiltInShim({
        ...base,
        requestId: "req_ioc_custom_2",
        aiAnswers: ["Hello from the connected chat model."],
      });
      assert.equal(resumed.httpStatus, 200);
      assert.equal(resumed.responseBody.job && typeof resumed.responseBody.job === "object" ? (resumed.responseBody.job as Record<string, unknown>).state : null, "succeeded");
      assert.equal((resumed.jobResult.results as Array<Record<string, unknown>>)[0]?.reply, "Hello from the connected chat model.");
    } finally {
      g.__shimshimmaPgPool = previousPool;
      g.__shimshimmaPgPoolCreatedAt = previousCreated;
    }
  });
});
