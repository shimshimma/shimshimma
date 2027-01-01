import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { classifyTaskPace } from "@/core/task-pace";
import { classifyShimCategory, friendlyShimName } from "@/core/ui-labels";
import { UploadShimManifestSchema } from "@/core/zod-schemas";
import { buildVerifyBuildspec } from "@/runtime/engines/codebuild";
import { codeBuildVerifyShim } from "@/runtime/builtins/codebuild-verify";
import { getBuiltInShim } from "@/runtime/registry";

describe("codebuild-verify built-in aws_bridge shim", () => {
  it("registers in builtin registry, validates manifest, classifies pace & category", () => {
    assert.equal(getBuiltInShim("codebuild-verify"), codeBuildVerifyShim);
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve("shims/codebuild-verify/shim.json"), "utf-8"),
    );
    assert.equal(UploadShimManifestSchema.safeParse(manifest).success, true);
    assert.equal(classifyShimCategory("codebuild-verify"), "web_research");
    assert.equal(friendlyShimName("codebuild-verify@1.0.0"), "CodeBuild Verify");
    assert.equal(
      classifyTaskPace({ shimName: "codebuild-verify", taskName: "verify_zip" }).pace,
      "medium",
    );
  });

  it("builds a clean Node 22 buildspec supporting nested zip folders and SKIP_BUILD", () => {
    const spec = buildVerifyBuildspec({ skipBuild: true });
    assert.ok(spec.includes("nodejs: 22"));
    assert.ok(spec.includes("SKIP_BUILD=1 npm run verify"));
    assert.ok(spec.includes("find . -maxdepth 2 -name package.json"));
  });

  it("runs verify_zip in MOCK_AWS_BRIDGE mode and emits verify-report.md + result.json", async () => {
    const prevMock = process.env.MOCK_AWS_BRIDGE;
    process.env.MOCK_AWS_BRIDGE = "true";
    try {
      const saved: Array<{ name: string; contentType: string }> = [];
      const outcome = await codeBuildVerifyShim.execute({
        tenantId: "default",
        clientId: "gemini",
        namespace: "demo",
        requestId: "req_cb_1",
        idempotencyKey: "00000000-0000-4000-8000-000000000001",
        jobId: "job_cb_1",
        shimVersionId: "codebuild-verify@1.0.0",
        shimName: "codebuild-verify",
        taskName: "verify_zip",
        runtime: "aws_bridge",
        aiPolicy: "none",
        manifest: {},
        rawInputs: [],
        inputs: { s3_key: "uploads/demo/repo.zip", skip_build: false },
        async saveArtifact(opts) {
          saved.push({ name: opts.name, contentType: opts.contentType });
          return {
            artifact_id: `art_${saved.length}`,
            name: opts.name,
            mime_type: opts.contentType,
            byte_size: opts.bytes.length,
            sha256: "abc",
            download_url: `/api/artifacts/art_${saved.length}/download`,
            inline_url: `/api/artifacts/art_${saved.length}/download?inline=1`,
            s3_backup_key: null,
          };
        },
        async saveJsonArtifact(name) {
          saved.push({ name, contentType: "application/json" });
          return {
            artifact_id: `art_${saved.length}`,
            name,
            mime_type: "application/json",
            byte_size: 10,
            sha256: "def",
            download_url: `/api/artifacts/art_${saved.length}/download`,
            inline_url: `/api/artifacts/art_${saved.length}/download?inline=1`,
            s3_backup_key: null,
          };
        },
        log() {},
      });

      assert.equal(outcome.state, "succeeded");
      assert.ok(outcome.summary.includes("Verification PASSED"));
      assert.equal(saved[0]?.name, "verify-report.md");
      assert.equal(saved[0]?.contentType, "text/markdown");
      assert.equal(saved[1]?.name, "result.json");
    } finally {
      if (prevMock === undefined) delete process.env.MOCK_AWS_BRIDGE;
      else process.env.MOCK_AWS_BRIDGE = prevMock;
    }
  });
});
