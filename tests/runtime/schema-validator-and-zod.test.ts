import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { validateTaskInputs } from "@/runtime/schema-validator";
import { CompleteDelegationPayload, InboxEnvelope } from "@/core/zod-schemas";

describe("schema-validator & zod-schemas", () => {
  const delegateManifest = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "shims", "delegate", "shim.json"), "utf-8"),
  ) as { tasks: Array<{ name: string; input_schema: Record<string, unknown> }> };

  it("applies defaults and validates delegate_task passthrough inputs", () => {
    const task = delegateManifest.tasks.find((t) => t.name === "delegate_task")!;
    const ok = validateTaskInputs(task.input_schema, {
      target_client_id: "muse",
      capability: "skill",
      target_action: "research-brief",
      action_inputs: { topic: "Amplify" },
      prompt: "Run research-brief",
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.value.action_type, "prompt"); // schema default
    }

    const bad = validateTaskInputs(task.input_schema, {
      target_client_id: "muse",
      capability: "skill",
      prompt: "Run",
      unknown_field: 123,
    });
    assert.equal(bad.ok, false);
  });

  it("validates delegate_fanout minItems and additionalProperties: false", () => {
    const task = delegateManifest.tasks.find((t) => t.name === "delegate_fanout")!;
    const empty = validateTaskInputs(task.input_schema, {
      targets: [],
      capability: "skill",
      prompt: "Run",
    });
    assert.equal(empty.ok, false);

    const ok = validateTaskInputs(task.input_schema, {
      targets: ["muse", "quick"],
      capability: "flow",
      action_type: "flow",
      target_action: "Weekly Digest",
      prompt: "Run Weekly Digest",
    });
    assert.equal(ok.ok, true);
  });

  it("validates CompleteDelegationPayload outcomes and needs_input", () => {
    const missingOutputsOnSuccess = CompleteDelegationPayload.safeParse({
      job_id: "job_01TEST",
      delegation_token: "dtok_abc",
      outcome: "succeeded",
      summary: "Done",
      outputs: [],
    });
    assert.equal(missingOutputsOnSuccess.success, false);

    const needsInput = CompleteDelegationPayload.safeParse({
      job_id: "job_01TEST",
      delegation_token: "dtok_abc",
      outcome: "needs_input",
      missing_inputs: ["account_id"],
      summary: "Missing required input",
      outputs: [],
    });
    assert.equal(needsInput.success, true);

    const succeeded = CompleteDelegationPayload.safeParse({
      job_id: "job_01TEST",
      delegation_token: "dtok_abc",
      summary: "Done",
      outputs: [{ name: "reply", mode: "inline", mime_type: "text/plain", value: "ok" }],
    });
    assert.equal(succeeded.success, true);
  });

  it("enforces strict InboxEnvelope schema", () => {
    const valid = InboxEnvelope.safeParse({
      protocol_version: "1.0",
      message_type: "request",
      request_id: "req_abc123",
      idempotency_key: "11111111-1111-4111-8111-111111111111",
      operation: "submit_job",
      namespace: "demo",
      payload: {},
    });
    assert.equal(valid.success, true);

    const extraField = InboxEnvelope.safeParse({
      protocol_version: "1.0",
      message_type: "request",
      request_id: "req_abc123",
      idempotency_key: "11111111-1111-4111-8111-111111111111",
      operation: "submit_job",
      namespace: "demo",
      payload: {},
      extra: true,
    });
    assert.equal(extraField.success, false);
  });
});
