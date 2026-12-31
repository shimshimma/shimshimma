import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDelegationAssignment, resolveDelegationAction } from "@/core/delegation";
import {
  isOperatorAuthConfigured,
  signArtifactDownloadToken,
  verifyArtifactDownloadToken,
  verifyBasicAuthHeader,
} from "@/core/operator-auth";
import { CompleteDelegationPayload } from "@/core/zod-schemas";
import { guessMimeFromFilename } from "@/runtime/runtime";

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

describe("non-text media delegation outputs", () => {
  it("accepts s3_key and artifact_id modes in CompleteDelegationPayload", () => {
    const withS3Key = CompleteDelegationPayload.safeParse({
      job_id: "job_01TESTMEDIA",
      delegation_token: "dtok_abc",
      outcome: "succeeded",
      summary: "Video ready",
      outputs: [
        {
          name: "clip.mp4",
          mode: "s3_key",
          mime_type: "video/mp4",
          value: "uploads/demo/muse/upl_01TEST/clip.mp4",
        },
      ],
    });
    assert.equal(withS3Key.success, true);

    const withArtifactId = CompleteDelegationPayload.safeParse({
      job_id: "job_01TESTMEDIA",
      delegation_token: "dtok_abc",
      outcome: "succeeded",
      summary: "Attached artifact",
      outputs: [
        {
          name: "clip.mp4",
          mode: "artifact_id",
          mime_type: "video/mp4",
          value: "art_01TESTART",
        },
      ],
    });
    assert.equal(withArtifactId.success, true);
  });

  it("guesses common media MIME types from filenames", () => {
    assert.equal(guessMimeFromFilename("shiny-happy-couple-kiss-final.mp4"), "video/mp4");
    assert.equal(guessMimeFromFilename("demo.webm"), "video/webm");
    assert.equal(guessMimeFromFilename("voice.mp3"), "audio/mpeg");
    assert.equal(guessMimeFromFilename("frame.png"), "image/png");
    assert.equal(guessMimeFromFilename("archive.bin"), "application/octet-stream");
  });
});
