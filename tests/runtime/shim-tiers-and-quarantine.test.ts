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
        manifest: { runtime: "aws_bridge", cost_class: "low" },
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
        manifest: { runtime: "aws_bridge", cost_class: "low" },
        rawInputs: [
          { name: "model", value: "google/gemma-3-27b-it:free" },
          { name: "prompt", value: "Hello" },
        ],
      });
      assert.equal(okRes.httpStatus, 200);
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevMock === undefined) delete process.env.MOCK_AWS_BRIDGE;
      else process.env.MOCK_AWS_BRIDGE = prevMock;
    }
  });
});
