import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isMcpAuthRequired, isMcpOpenAccessEnabled, getUnauthenticatedMcpRole } from "@/mcp/auth";
import {
  assertOperatorAuthorized,
  isOperatorCognitoAuthConfigured,
  isRequestOperatorAuthorized,
} from "@/core/operator-auth";
import { getWebTryBlockReason } from "@/core/ui-labels";
import { cleanupExpiredRuns, getConfiguredRunRetentionDays } from "@/core/housekeeping";
import { POST as uploadShimPost } from "@/app/api/shims/upload/route";
import { executeMemoryQuery, resetMemoryStoreForTests } from "@/aws/memory-store";

describe("OAuth-off read-only preview, local-AI Try disable, and 3-day run cleanup", () => {
  it("enforces read-only web UI, blocks HTTP uploads, allows artifact preview, and requires MCP authentication", async () => {
    const prevOAuth = process.env.MCP_OAUTH_ENABLED;
    const prevReq = process.env.MCP_REQUIRE_AUTH;
    const prevBearer = process.env.MCP_BEARER_TOKEN;
    const prevMode = process.env.SHIMSHIMMA_MODE;
    const prevRet = process.env.RUN_RETENTION_DAYS;

    process.env.SHIMSHIMMA_MODE = "local";
    process.env.MCP_OAUTH_ENABLED = "false";
    delete process.env.MCP_REQUIRE_AUTH;
    delete process.env.MCP_BEARER_TOKEN;
    delete process.env.RUN_RETENTION_DAYS;
    resetMemoryStoreForTests();

    try {
      // 1. MCP runs open as 'member' (not admin), 3-day demo retention active by default
      assert.equal(isMcpAuthRequired(), true);
      assert.equal(isMcpOpenAccessEnabled(), false);
      assert.equal(getUnauthenticatedMcpRole(), "member");
      assert.equal(getConfiguredRunRetentionDays(), 3);

      // 2. Web UI is read-only: operator mutations throw, artifact previews allowed, HTTP upload returns 403
      assert.equal(isOperatorCognitoAuthConfigured(), false);
      await assert.rejects(() => assertOperatorAuthorized(), /READ_ONLY_MODE/);
      const dummyReq = new Request("https://demo.amplify.app/api/artifacts/art_123456/download");
      assert.equal(isRequestOperatorAuthorized(dummyReq, "art_123456"), true);
      assert.equal(isRequestOperatorAuthorized(dummyReq), false);

      const uploadReq = new Request("https://demo.amplify.app/api/shims/upload", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: new Uint8Array([80, 75, 5, 6]),
      });
      const uploadRes = await uploadShimPost(uploadReq);
      assert.equal(uploadRes.status, 403);
    } finally {
      const restore = (k: string, v: string | undefined) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore("MCP_OAUTH_ENABLED", prevOAuth);
      restore("MCP_REQUIRE_AUTH", prevReq);
      restore("MCP_BEARER_TOKEN", prevBearer);
      restore("SHIMSHIMMA_MODE", prevMode);
      restore("RUN_RETENTION_DAYS", prevRet);
    }
  });

  it("disables web Try for shims/tasks requiring local AI or connected chat model", () => {
    assert.ok(getWebTryBlockReason({ ai_policy: "local_model", tasks: [{ name: "run" }] }));
    assert.ok(
      getWebTryBlockReason(
        { ai_policy: "none", tasks: [{ name: "optimize", ai_modes: ["custom_ai"] }] },
        "optimize",
      ),
    );
    assert.ok(
      getWebTryBlockReason(
        {
          ai_policy: "hosted_api",
          readiness_status: "needs_secrets",
          tasks: [{ name: "ask_model", ai_modes: ["api", "custom_ai"] }],
        },
        "ask_model",
      ),
    );
    // Runnable when API key is ready and api mode is supported
    assert.equal(
      getWebTryBlockReason(
        {
          ai_policy: "hosted_api",
          readiness_status: "ready",
          tasks: [{ name: "ask_model", ai_modes: ["api", "custom_ai"] }],
        },
        "ask_model",
      ),
      null,
    );
  });

  it("purges runs and artifacts older than 3 days via cleanupExpiredRuns", async () => {
    const prevMode = process.env.SHIMSHIMMA_MODE;
    process.env.SHIMSHIMMA_MODE = "local";
    resetMemoryStoreForTests();
    try {
      await executeMemoryQuery(
        `INSERT INTO public.jobs (job_id, tenant_id, request_id, idempotency_key, client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        ["job_old_1", "default", "req_1", "key_1", "gemini", "demo", "claymation@1.0.0", "build_model", "amplify_js", "none", "bridge_verified", "succeeded", "{}"],
      );
      // Backdate job_old_1 to 5 days ago
      const { getMemoryStoreState } = await import("@/aws/memory-store");
      const oldJob = getMemoryStoreState().jobs.get("job_old_1");
      if (oldJob) oldJob.created_at = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();

      const res = await cleanupExpiredRuns({ tenantId: "default", retentionDays: 3 });
      assert.equal(res.retention_days, 3);
      assert.equal(res.deleted_jobs, 1);
      assert.equal(getMemoryStoreState().jobs.has("job_old_1"), false);
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
    }
  });
});
