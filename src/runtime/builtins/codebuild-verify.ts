// src/runtime/builtins/codebuild-verify.ts
// Built-in AWS CodeBuild shim: takes a staged .zip in S3, runs isolated `npm ci` + `npm run verify`,
// and emits a Markdown verification report + structured JSON result.
import { pool } from "@/aws/db";
import { isValidStagedS3Key } from "@/aws/s3";
import {
  getCodeBuildProjectName,
  getCodeBuildStatusAndLogs,
  getMissingCodeBuildVars,
  isCodeBuildConfigured,
  runCodeBuildVerifyAndWait,
  type CodeBuildRunSummary,
} from "@/runtime/engines/codebuild";
import {
  ShimConfigError,
  ShimValidationError,
  type BuiltInShimDefinition,
} from "@/runtime/types";

function renderVerifyReportMarkdown(summary: CodeBuildRunSummary, s3Key?: string): string {
  const phaseLines =
    summary.phases.length > 0
      ? summary.phases.map(
          (p) =>
            `- **${p.phase}**: \`${p.status}\`${p.duration_sec !== undefined ? ` (${p.duration_sec}s)` : ""}`,
        )
      : ["- No phase details reported yet."];

  return [
    `# CodeBuild Verification Report — \`${summary.status}\``,
    "",
    `- **Build ID:** \`${summary.build_id}\``,
    `- **Project:** \`${summary.project_name}\``,
    ...(s3Key ? [`- **Source ZIP:** \`${s3Key}\``] : []),
    ...(summary.duration_ms !== null ? [`- **Duration:** ${(summary.duration_ms / 1000).toFixed(1)}s`] : []),
    ...(summary.console_url ? [`- **AWS Console:** ${summary.console_url}`] : []),
    "",
    "## Phases",
    ...phaseLines,
    "",
    "## Log Tail",
    "```text",
    summary.log_tail || "(No CloudWatch logs available yet)",
    "```",
    "",
  ].join("\n");
}

async function resolveZipS3Key(
  tenantId: string,
  s3KeyInput: unknown,
  artifactIdInput: unknown,
): Promise<string> {
  const rawKey = typeof s3KeyInput === "string" ? s3KeyInput.trim() : "";
  if (rawKey) {
    if (!isValidStagedS3Key(rawKey)) {
      throw new ShimValidationError(`Invalid staged S3 key '${rawKey}'.`, {
        fieldPath: "s3_key",
        hint: "Upload the .zip via MCP upload_file first and pass the returned s3_key.",
      });
    }
    return rawKey;
  }

  const artId = typeof artifactIdInput === "string" ? artifactIdInput.trim() : "";
  if (!artId || !artId.startsWith("art_")) {
    throw new ShimValidationError("Provide either 's3_key' or 'artifact_id' for the uploaded .zip.", {
      fieldPath: "s3_key",
      hint: "Upload the .zip via MCP upload_file first, then pass its s3_key or artifact_id.",
    });
  }

  const { rows } = await pool.query<{ s3_key: string | null; s3_backup_key: string | null }>(
    `SELECT s3_key, s3_backup_key FROM public.artifacts WHERE artifact_id = $1 AND tenant_id = $2 LIMIT 1`,
    [artId, tenantId],
  );
  const row = rows[0];
  const resolved =
    row?.s3_backup_key || (row?.s3_key && isValidStagedS3Key(row.s3_key) ? row.s3_key : null);
  if (!resolved) {
    throw new ShimValidationError(
      `Artifact '${artId}' is not backed by an S3 object key. Upload the .zip to S3 first.`,
      { fieldPath: "artifact_id" },
    );
  }
  return resolved;
}

export const codeBuildVerifyShim: BuiltInShimDefinition = {
  name: "codebuild-verify",
  tasks: ["verify_zip", "check_build"],
  timeoutMs: 300_000,

  async probeReadiness() {
    const missing = getMissingCodeBuildVars();
    const ok = isCodeBuildConfigured() && missing.length === 0;
    return {
      state: ok ? "ready" : "needs_secrets",
      summary: ok
        ? `AWS CodeBuild verifier ready (project '${getCodeBuildProjectName() || "mock"}').`
        : `Missing CodeBuild configuration: ${missing.join(", ")}. Run ./setup.sh codebuild.`,
      checks: [
        {
          name: "codebuild_project",
          ok,
          detail: ok
            ? `Project '${getCodeBuildProjectName()}' configured.`
            : `Missing: ${missing.join(", ")}`,
        },
      ],
      extraMissingSecrets: missing,
    };
  },

  async execute(ctx) {
    if (!isCodeBuildConfigured()) {
      const missing = getMissingCodeBuildVars();
      throw new ShimConfigError(
        `AWS CodeBuild is not configured (${missing.join(", ") || "CODEBUILD_PROJECT_NAME"}).`,
        {
          hint: "Run ./setup.sh codebuild to provision the isolated CodeBuild project and wire env vars.",
        },
      );
    }

    if (ctx.taskName === "check_build") {
      const buildId = typeof ctx.inputs.build_id === "string" ? ctx.inputs.build_id.trim() : "";
      if (!buildId) {
        throw new ShimValidationError("Missing required 'build_id'.", { fieldPath: "build_id" });
      }
      const summary = await getCodeBuildStatusAndLogs(buildId);
      const reportMd = renderVerifyReportMarkdown(summary);
      const mdArt = await ctx.saveArtifact({
        name: "verify-report.md",
        contentType: "text/markdown",
        bytes: Buffer.from(reportMd, "utf-8"),
      });
      const jsonArt = await ctx.saveJsonArtifact("result.json", summary);
      return {
        state: summary.status === "FAILED" || summary.status === "FAULT" || summary.status === "TIMED_OUT" ? "failed" : "succeeded",
        summary: `CodeBuild ${summary.build_id}: ${summary.status}`,
        result: {
          ...summary,
          artifact_id: mdArt.artifact_id,
          download_url: mdArt.download_url,
          inline_url: mdArt.inline_url,
          outputs: [mdArt, jsonArt],
        },
      };
    }

    if (ctx.taskName !== "verify_zip") {
      throw new ShimValidationError(`Unknown codebuild-verify task '${ctx.taskName}'.`);
    }

    const s3Key = await resolveZipS3Key(ctx.tenantId, ctx.inputs.s3_key, ctx.inputs.artifact_id);
    const skipBuild = ctx.inputs.skip_build === true;
    const waitForCompletion = ctx.inputs.wait_for_completion !== false;

    ctx.log(`Starting AWS CodeBuild verification for ${s3Key} (skip_build=${skipBuild})`);
    const summary = await runCodeBuildVerifyAndWait({
      s3Key,
      skipBuild,
      waitForCompletion,
      maxWaitMs: 240_000,
    });

    const reportMd = renderVerifyReportMarkdown(summary, s3Key);
    const mdArt = await ctx.saveArtifact({
      name: "verify-report.md",
      contentType: "text/markdown",
      bytes: Buffer.from(reportMd, "utf-8"),
    });
    const jsonArt = await ctx.saveJsonArtifact("result.json", summary);

    const isTerminalFail =
      !summary.in_progress && !summary.passed;

    return {
      state: isTerminalFail ? "failed" : "succeeded",
      summary: summary.in_progress
        ? `CodeBuild verification running (${summary.build_id}, phase: ${summary.current_phase ?? "STARTING"}). Call check_build to poll.`
        : summary.passed
          ? `Verification PASSED (${summary.build_id}${summary.duration_ms ? `, ${(summary.duration_ms / 1000).toFixed(1)}s` : ""}).`
          : `Verification FAILED (${summary.status}, ${summary.build_id}). See verify-report.md for logs.`,
      result: {
        ...summary,
        s3_key: s3Key,
        artifact_id: mdArt.artifact_id,
        download_url: mdArt.download_url,
        inline_url: mdArt.inline_url,
        outputs: [mdArt, jsonArt],
      },
    };
  },
};
