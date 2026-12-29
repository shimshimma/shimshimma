import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildEnvelopeRepairExample,
  normalizeClientIdAlias,
  normalizeIncomingEnvelope,
  normalizeShimNameAlias,
} from "@/core/envelope-normalizer";
import {
  friendlyClientName,
  friendlyReadinessLabel,
  friendlyShimName,
  friendlyStateLabel,
  friendlyTaskName,
} from "@/core/ui-labels";
import { InboxEnvelope } from "@/core/zod-schemas";

describe("envelope-normalizer", () => {
  it("normalizes common client ID aliases without altering canonical IDs", () => {
    assert.equal(normalizeClientIdAlias("aws-quick"), "quick");
    assert.equal(normalizeClientIdAlias("AWS Quick"), "quick");
    assert.equal(normalizeClientIdAlias("google-gemini"), "gemini");
    assert.equal(normalizeClientIdAlias("paid gemini"), "gemini-paid");
    assert.equal(normalizeClientIdAlias("gemini-pro"), "gemini-paid");
    assert.equal(normalizeClientIdAlias("paid muse"), "muse-paid");
    assert.equal(normalizeClientIdAlias("muse-ai"), "muse");
    assert.equal(normalizeClientIdAlias("quick"), "quick");
    assert.equal(normalizeClientIdAlias("custom-bot"), "custom-bot");
  });

  it("auto-repairs plain-object inputs, missing defaults, aliases, and non-UUID keys", () => {
    const raw = {
      request_id: "req-my-test-1",
      idempotency_key: "not-a-uuid",
      operation: "submit_job",
      payload: {
        shim: "delegate",
        version: "1.0.0",
        task: "delegate_task",
        inputs: {
          target_client: "aws-quick",
          capability: "flow",
          action_type: "flow",
          target_action: "Weekly Digest",
          prompt: "Run Weekly Digest",
        },
      },
    };
    const { normalized, repairsApplied } = normalizeIncomingEnvelope(raw);
    assert.ok(repairsApplied.length >= 4);

    const parsed = InboxEnvelope.safeParse(normalized);
    assert.equal(parsed.success, true, parsed.success ? "" : parsed.error.message);
    if (parsed.success) {
      assert.equal(parsed.data.protocol_version, "1.0");
      assert.equal(parsed.data.message_type, "request");
      assert.equal(parsed.data.namespace, "demo");
      assert.equal(parsed.data.request_id, "req_mytest1");
      const inputs = parsed.data.payload.inputs as Array<{ name: string; mode: string; value: unknown }>;
      assert.ok(Array.isArray(inputs));
      const targetItem = inputs.find((i) => i.name === "target_client_id");
      assert.equal(targetItem?.value, "quick");
      assert.equal(targetItem?.mode, "inline");
    }

    // Deterministic UUID derivation on identical payloads
    const second = normalizeIncomingEnvelope(raw).normalized as { idempotency_key: string };
    assert.equal(second.idempotency_key, (normalized as { idempotency_key: string }).idempotency_key);
  });

  it("maps legacy shim slug aliases cleanly across bare and versioned IDs", () => {
    assert.equal(normalizeShimNameAlias("polly-tts"), "polly");
    assert.equal(normalizeShimNameAlias("bedrock-model-tester"), "bedrock");
    assert.equal(normalizeShimNameAlias("youtube"), "youtube-upload");
    assert.equal(normalizeShimNameAlias("youtube@1.0.0"), "youtube-upload@1.0.0");
    assert.equal(normalizeShimNameAlias("amplify-kb@1.0.0"), "amplify-knowledge-base@1.0.0");
    assert.equal(normalizeShimNameAlias("notes@1.0.0"), "amplify-knowledge-base@1.0.0");
    assert.equal(normalizeShimNameAlias("playwright-recorder"), "playwright");
    assert.equal(normalizeShimNameAlias("openrouter"), "openrouter");

    const { normalized, repairsApplied } = normalizeIncomingEnvelope({
      operation: "submit_job",
      payload: {
        shim: "polly-tts",
        version: "1.0.0",
        task: "synthesize",
        inputs: { script: "Hello", voice_id: "Joanna" },
      },
    });
    const out = normalized as { payload: { shim: string } };
    assert.equal(out.payload.shim, "polly");
    assert.ok(repairsApplied.some((r) => r.includes("polly-tts")));

    const { normalized: descNorm } = normalizeIncomingEnvelope({
      operation: "submit_job",
      payload: { shim_version_id: "youtube@1.0.0", task: "upload_video" },
    });
    assert.equal(
      (descNorm as { payload: { shim_version_id: string } }).payload.shim_version_id,
      "youtube-upload@1.0.0",
    );
  });

  it("leaves already-valid envelopes untouched with zero repairs", () => {
    const valid = buildEnvelopeRepairExample("submit_job");
    const { normalized, repairsApplied } = normalizeIncomingEnvelope(valid);
    assert.equal(repairsApplied.length, 0);
    assert.deepEqual(normalized, valid);
    assert.equal(InboxEnvelope.safeParse(normalized).success, true);
    assert.equal(InboxEnvelope.safeParse(buildEnvelopeRepairExample("complete_delegation")).success, true);
  });
});

describe("ui-labels", () => {
  it("maps internal shim, task, client, state, and readiness IDs to plain English", () => {
    assert.equal(friendlyShimName("delegate@1.0.0"), "Delegate");
    assert.equal(friendlyShimName("claymation@1.0.0"), "Claymation");
    assert.equal(friendlyShimName("amplify-knowledge-base"), "Amplify Knowledge Base");
    assert.equal(friendlyShimName("openrouter"), "OpenRouter");
    assert.equal(friendlyShimName("custom-helper@1.0.0"), "Custom Helper");
    assert.equal(friendlyTaskName("delegate_task"), "Hand off a task");
    assert.equal(friendlyClientName("quick"), "AWS Quick");
    assert.equal(friendlyClientName("gemini"), "Gemini");
    assert.equal(friendlyClientName("gemini-paid"), "Gemini (Paid)");
    assert.equal(friendlyClientName("custom-paid"), "Custom (Paid)");
    assert.equal(friendlyStateLabel("succeeded"), "Done");
    assert.equal(friendlyStateLabel("delegated"), "Waiting on chat");
    assert.equal(friendlyStateLabel("held"), "Needs approval");
    assert.equal(friendlyReadinessLabel("ready"), "Ready");
    assert.equal(friendlyReadinessLabel("needs_secrets"), "Needs key");
  });
});
