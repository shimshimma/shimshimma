import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isValidStagedS3Key } from "@/aws/s3";
import { classifyTaskPace, friendlyPaceLabel } from "@/core/task-pace";

describe("task-pace 3-tier execution model", () => {
  it("classifies fast, medium (1-2 min), and come-back-later tasks accurately", () => {
    const fast = classifyTaskPace({ shimName: "amplify-knowledge-base", taskName: "query_kb" });
    assert.equal(fast.pace, "fast");
    assert.equal(friendlyPaceLabel(fast.pace), "Fast");

    const mediumPlaywright = classifyTaskPace({
      shimName: "playwright@1.0.0",
      taskName: "record_url",
    });
    assert.equal(mediumPlaywright.pace, "medium");
    assert.equal(mediumPlaywright.default_wait_sec, 25);
    assert.equal(friendlyPaceLabel(mediumPlaywright.pace), "1–2 min");

    const mediumClaymation = classifyTaskPace({
      shimName: "claymation",
      taskName: "generate_model",
    });
    assert.equal(mediumClaymation.pace, "medium");

    const laterDelegate = classifyTaskPace({
      shimName: "youtube-upload",
      taskName: "upload_video",
      approvalRule: "operator_required",
    });
    assert.equal(laterDelegate.pace, "later");
    assert.equal(friendlyPaceLabel(laterDelegate.pace), "Come back later");

    const laterApproval = classifyTaskPace({
      shimName: "polly",
      taskName: "synthesize",
      approvalRule: "operator_required",
    });
    assert.equal(laterApproval.pace, "later");

    // Explicit mode overrides
    assert.equal(
      classifyTaskPace({ shimName: "amplify-knowledge-base", taskName: "query_kb", explicitMode: "later" }).pace,
      "later",
    );
    assert.equal(
      classifyTaskPace({ shimName: "playwright", taskName: "record_url", explicitMode: "fast" }).pace,
      "fast",
    );
    assert.equal(
      classifyTaskPace({ shimName: "openrouter", taskName: "ask_model", explicitMode: "medium" }).pace,
      "medium",
    );
  });
});

describe("S3 staged key validation", () => {
  it("accepts valid staged S3 prefixes and blocks traversal or arbitrary keys", () => {
    assert.equal(isValidStagedS3Key("uploads/demo/claude/upl_01ABC/package-lock.json"), true);
    assert.equal(isValidStagedS3Key("backups/assets/art_01XYZ.mp4"), true);
    assert.equal(isValidStagedS3Key("kb/demo/notes.md"), true);

    assert.equal(isValidStagedS3Key(""), false);
    assert.equal(isValidStagedS3Key("/uploads/demo/a.json"), false);
    assert.equal(isValidStagedS3Key("uploads/demo/../secret.json"), false);
    assert.equal(isValidStagedS3Key("private/credentials.json"), false);
    assert.equal(isValidStagedS3Key("uploads/bad space.json"), false);
    assert.equal(isValidStagedS3Key(`uploads/${"a".repeat(520)}.json`), false);
  });
});
