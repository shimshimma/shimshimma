import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDelegationAssignment, resolveDelegationAction } from "@/core/delegation";
import {
  isOperatorAuthConfigured,
  signArtifactDownloadToken,
  verifyArtifactDownloadToken,
  verifyBasicAuthHeader,
} from "@/core/operator-auth";
import { BudgetExceededError, debitBudget, refundBudget } from "@/core/spend-guard";

describe("delegation helpers", () => {
  it("infers passthrough mode and action_type for skills and flows", () => {
    const skill = resolveDelegationAction("skill:research-brief", { action_inputs: { topic: "AI" } });
    assert.equal(skill.actionType, "skill");
    assert.equal(skill.targetAction, "research-brief");
    assert.equal(skill.executionMode, "passthrough");
    assert.deepEqual(skill.actionInputs, { topic: "AI" });

    const flow = resolveDelegationAction("flow", { target_action: "Weekly Digest" });
    assert.equal(flow.actionType, "flow");
    assert.equal(flow.targetAction, "Weekly Digest");
    assert.equal(flow.executionMode, "passthrough");

    const plain = resolveDelegationAction("text_prompt", {});
    assert.equal(plain.actionType, "prompt");
    assert.equal(plain.executionMode, "direct");
  });

  it("includes AWS Quick background-task and prompt-filling instructions", () => {
    const assignment = buildDelegationAssignment({
      jobId: "job_01TEST",
      fromClientId: "gemini",
      targetClientId: "quick",
      shimVersionId: "delegate@1.0.0",
      taskName: "delegate_task",
      namespace: "demo",
      capability: "flow",
      promptText: "Run Weekly Digest for platform",
      rawInputs: [],
      delegationToken: "dtok_secret",
      actionType: "flow",
      targetAction: "Weekly Digest",
      actionInputs: { team: "platform" },
      executionMode: "passthrough",
    });
    const instructions = assignment.execution_instructions as string[];
    assert.ok(instructions.some((s) => /native flow 'Weekly Digest'/i.test(s)));
    assert.ok(instructions.some((s) => /needs_input/i.test(s)));
    assert.ok(instructions.some((s) => /background task/i.test(s)));
    const howToReply = String(assignment.how_to_reply ?? "");
    assert.ok(/complete_task/i.test(howToReply));
  });
});

describe("operator auth fail-closed behavior", () => {
  it("verifies Basic Auth and signed artifact tokens", () => {
    const prevPw = process.env.OPERATOR_AUTH_PASSWORD;
    const prevUser = process.env.OPERATOR_AUTH_USERNAME;
    const prevEnabled = process.env.OPERATOR_PASSWORD_AUTH_ENABLED;
    process.env.OPERATOR_AUTH_USERNAME = "ops";
    process.env.OPERATOR_AUTH_PASSWORD = "correct-horse-battery-staple";
    process.env.OPERATOR_PASSWORD_AUTH_ENABLED = "true";
    try {
      assert.equal(isOperatorAuthConfigured(), true);
      const okHeader = `Basic ${Buffer.from("ops:correct-horse-battery-staple").toString("base64")}`;
      const badHeader = `Basic ${Buffer.from("ops:wrong").toString("base64")}`;
      assert.equal(verifyBasicAuthHeader(okHeader), true);
      assert.equal(verifyBasicAuthHeader(badHeader), false);

      const tok = signArtifactDownloadToken("art_01TEST", 300)!;
      assert.equal(verifyArtifactDownloadToken("art_01TEST", tok.sig, String(tok.exp)), true);
      assert.equal(verifyArtifactDownloadToken("art_OTHER", tok.sig, String(tok.exp)), false);
      assert.equal(verifyArtifactDownloadToken("art_01TEST", tok.sig, "1"), false);
    } finally {
      if (prevPw === undefined) delete process.env.OPERATOR_AUTH_PASSWORD;
      else process.env.OPERATOR_AUTH_PASSWORD = prevPw;
      if (prevUser === undefined) delete process.env.OPERATOR_AUTH_USERNAME;
      else process.env.OPERATOR_AUTH_USERNAME = prevUser;
      if (prevEnabled === undefined) delete process.env.OPERATOR_PASSWORD_AUTH_ENABLED;
      else process.env.OPERATOR_PASSWORD_AUTH_ENABLED = prevEnabled;
    }
  });
});

describe("spend-guard (no double refund + cap enforcement)", () => {
  it("refunds strictly once via status='refunded' without inserting negative rows", async () => {
    type Row = { entry_id: string; tenant_id: string; amount_usd: number; status: string };
    const rows: Row[] = [];
    const fakeClient = {
      async query(sql: string, params: unknown[] = []) {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
        if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
        if (sql.includes("SELECT COALESCE(SUM(amount_usd), 0)")) {
          const sum = rows
            .filter((r) => r.tenant_id === params[0] && (r.status === "pending" || r.status === "settled"))
            .reduce((acc, r) => acc + r.amount_usd, 0);
          return { rows: [{ sum: String(sum) }] };
        }
        if (sql.startsWith("INSERT INTO spend_ledger")) {
          rows.push({
            entry_id: String(params[0]),
            tenant_id: String(params[1]),
            amount_usd: Number(params[4]),
            status: String(params[5] ?? "pending"),
          });
          return { rows: [] };
        }
        if (sql.includes("SET status = 'refunded'")) {
          for (const r of rows) {
            if (r.entry_id === params[0] && r.status !== "refunded") r.status = "refunded";
          }
          return { rows: [] };
        }
        return { rows: [] };
      },
      release() {},
    };

    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;
    g.__shimshimmaPgPool = {
      connect: async () => fakeClient,
      query: fakeClient.query,
      end: async () => {},
    };
    g.__shimshimmaPgPoolCreatedAt = Date.now();

    try {
      const e1 = await debitBudget({
        jobId: "job_1",
        shimName: "polly",
        estimatedCostUsd: 4,
        dailyCapUsd: 5,
        monthlyCapUsd: 25,
      });
      await assert.rejects(
        () =>
          debitBudget({
            jobId: "job_2",
            shimName: "polly",
            estimatedCostUsd: 2,
            dailyCapUsd: 5,
            monthlyCapUsd: 25,
          }),
        BudgetExceededError,
      );
      await refundBudget(e1);
      await refundBudget(e1); // idempotent
      assert.equal(rows.length, 1, "must not insert negative compensating row");
      assert.equal(rows[0]?.status, "refunded");

      // Full $5 budget is available again (not inflated to $9!)
      await debitBudget({
        jobId: "job_3",
        shimName: "polly",
        estimatedCostUsd: 5,
        dailyCapUsd: 5,
        monthlyCapUsd: 25,
      });
      await assert.rejects(
        () =>
          debitBudget({
            jobId: "job_4",
            shimName: "polly",
            estimatedCostUsd: 0.01,
            dailyCapUsd: 5,
            monthlyCapUsd: 25,
          }),
        BudgetExceededError,
      );
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
    }
  });
});
