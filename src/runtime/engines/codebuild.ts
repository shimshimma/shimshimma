// src/runtime/engines/codebuild.ts
// Server-side AWS CodeBuild + CloudWatch Logs runner for isolated zip verification
// (`npm ci` / `npm install` + `npm run verify`) outside Amplify SSR compute.
import {
  BatchGetBuildsCommand,
  CodeBuildClient,
  StartBuildCommand,
  type Build,
} from "@aws-sdk/client-codebuild";
import {
  CloudWatchLogsClient,
  GetLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { getS3BucketName } from "@/aws/s3";
import { getAppRegion } from "@/core/app-config";
import { withSmartRetry } from "@/core/retry";
import { getResolvedSecretSync } from "@/core/secrets-store";

const isMock = () => process.env.MOCK_AWS_BRIDGE === "true";

function codeBuildCreds() {
  const accessKeyId = getResolvedSecretSync("CODEBUILD_BRIDGE_ACCESS_KEY_ID");
  const secretAccessKey = getResolvedSecretSync("CODEBUILD_BRIDGE_SECRET_ACCESS_KEY");
  return accessKeyId && secretAccessKey
    ? { credentials: { accessKeyId, secretAccessKey } }
    : {};
}

export function getCodeBuildProjectName(): string {
  return process.env.CODEBUILD_PROJECT_NAME?.trim() || "";
}

export function isCodeBuildConfigured(): boolean {
  if (isMock()) return true;
  if (!getCodeBuildProjectName()) return false;
  if (process.env.CODEBUILD_USE_IAM_ROLE === "true") return true;
  const hasKeys = Boolean(
    getResolvedSecretSync("CODEBUILD_BRIDGE_ACCESS_KEY_ID") &&
      getResolvedSecretSync("CODEBUILD_BRIDGE_SECRET_ACCESS_KEY"),
  );
  return hasKeys || Boolean(process.env.AWS_EXECUTION_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

export function getMissingCodeBuildVars(): string[] {
  if (isMock()) return [];
  const missing: string[] = [];
  if (!getCodeBuildProjectName()) missing.push("CODEBUILD_PROJECT_NAME");
  if (!getS3BucketName()) missing.push("BUCKET_NAME");
  if (
    process.env.CODEBUILD_USE_IAM_ROLE !== "true" &&
    !process.env.AWS_EXECUTION_ENV &&
    !process.env.AWS_LAMBDA_FUNCTION_NAME
  ) {
    if (!getResolvedSecretSync("CODEBUILD_BRIDGE_ACCESS_KEY_ID")) {
      missing.push("CODEBUILD_BRIDGE_ACCESS_KEY_ID");
    }
    if (!getResolvedSecretSync("CODEBUILD_BRIDGE_SECRET_ACCESS_KEY")) {
      missing.push("CODEBUILD_BRIDGE_SECRET_ACCESS_KEY");
    }
  }
  return missing;
}

function getCodeBuildClient(): CodeBuildClient {
  return new CodeBuildClient({
    region: getAppRegion(),
    ...codeBuildCreds(),
  });
}

function getLogsClient(): CloudWatchLogsClient {
  return new CloudWatchLogsClient({
    region: getAppRegion(),
    ...codeBuildCreds(),
  });
}

export function buildVerifyBuildspec(opts: {
  skipBuild?: boolean;
  installCmd?: string;
  verifyCmd?: string;
}): string {
  const skipBuildEnv = opts.skipBuild ? "1" : "0";
  const installCmd = (opts.installCmd || "npm ci || npm install").replace(/[\r\n]/g, " ");
  const verifyCmd = (opts.verifyCmd || "npm run verify").replace(/[\r\n]/g, " ");
  return [
    "version: 0.2",
    "phases:",
    "  install:",
    "    runtime-versions:",
    "      nodejs: 22",
    "    commands:",
    "      - |",
    "        set -euo pipefail",
    "        if [ ! -f package.json ]; then",
    "          SUB=$(find . -maxdepth 2 -name package.json -printf '%h\\n' | head -n 1)",
    '          if [ -n "$SUB" ]; then cd "$SUB"; fi',
    "        fi",
    "        pwd && ls -la",
    `        ${installCmd}`,
    "  build:",
    "    commands:",
    "      - |",
    "        set -euo pipefail",
    "        if [ ! -f package.json ]; then",
    "          SUB=$(find . -maxdepth 2 -name package.json -printf '%h\\n' | head -n 1)",
    '          if [ -n "$SUB" ]; then cd "$SUB"; fi',
    "        fi",
    `        SKIP_BUILD=${skipBuildEnv} ${verifyCmd}`,
  ].join("\n");
}

export interface CodeBuildPhaseSummary {
  phase: string;
  status: string;
  duration_sec?: number;
}

export interface CodeBuildRunSummary {
  build_id: string;
  project_name: string;
  status: string;
  passed: boolean;
  in_progress: boolean;
  current_phase: string | null;
  duration_ms: number | null;
  phases: CodeBuildPhaseSummary[];
  log_tail: string;
  console_url: string | null;
}

function formatBuildSummary(build: Build, logTail: string): CodeBuildRunSummary {
  const status = String(build.buildStatus ?? "UNKNOWN");
  const startMs = build.startTime ? build.startTime.getTime() : null;
  const endMs = build.endTime ? build.endTime.getTime() : null;
  const durationMs =
    startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : null;
  const phases: CodeBuildPhaseSummary[] = (build.phases ?? []).map((p) => ({
    phase: String(p.phaseType ?? "UNKNOWN"),
    status: String(p.phaseStatus ?? "IN_PROGRESS"),
    ...(typeof p.durationInSeconds === "number" ? { duration_sec: p.durationInSeconds } : {}),
  }));
  return {
    build_id: String(build.id ?? ""),
    project_name: String(build.projectName ?? getCodeBuildProjectName()),
    status,
    passed: status === "SUCCEEDED",
    in_progress: status === "IN_PROGRESS",
    current_phase: build.currentPhase ?? null,
    duration_ms: durationMs,
    phases,
    log_tail: logTail,
    console_url: build.logs?.deepLink ?? null,
  };
}

async function fetchBuildLogTail(build: Build, maxLines = 120): Promise<string> {
  const groupName = build.logs?.groupName;
  const streamName = build.logs?.streamName;
  if (!groupName || !streamName) return "";
  try {
    const client = getLogsClient();
    const res = await withSmartRetry(
      () =>
        client.send(
          new GetLogEventsCommand({
            logGroupName: groupName,
            logStreamName: streamName,
            limit: maxLines,
            startFromHead: false,
          }),
        ),
      { maxAttempts: 2, baseDelayMs: 250, label: "codebuild.logs" },
    );
    const lines = (res.events ?? [])
      .map((ev) => (ev.message ?? "").replace(/\r?\n$/, ""))
      .filter(Boolean);
    return lines.join("\n").slice(-16_000);
  } catch {
    return "";
  }
}

export async function startCodeBuildVerify(args: {
  s3Key: string;
  skipBuild?: boolean;
  installCmd?: string;
  verifyCmd?: string;
}): Promise<{ build_id: string; project_name: string; status: string }> {
  if (isMock()) {
    return {
      build_id: `mock-verify:${Date.now()}`,
      project_name: getCodeBuildProjectName() || "mock-verify",
      status: "SUCCEEDED",
    };
  }
  const projectName = getCodeBuildProjectName();
  const bucket = getS3BucketName();
  if (!projectName) throw new Error("CODEBUILD_PROJECT_NAME is not configured.");
  if (!bucket) throw new Error("S3 bucket (BUCKET_NAME) is not configured.");

  const cleanKey = args.s3Key.replace(/^\/+/, "");
  const client = getCodeBuildClient();
  const res = await withSmartRetry(
    () =>
      client.send(
        new StartBuildCommand({
          projectName,
          sourceTypeOverride: "S3",
          sourceLocationOverride: `${bucket}/${cleanKey}`,
          buildspecOverride: buildVerifyBuildspec({
            skipBuild: args.skipBuild,
            installCmd: args.installCmd,
            verifyCmd: args.verifyCmd,
          }),
          timeoutInMinutesOverride: 10,
        }),
      ),
    { maxAttempts: 3, baseDelayMs: 400, label: "codebuild.start" },
  );
  const build = res.build;
  if (!build?.id) {
    throw new Error("AWS CodeBuild did not return a build ID.");
  }
  return {
    build_id: build.id,
    project_name: build.projectName ?? projectName,
    status: String(build.buildStatus ?? "IN_PROGRESS"),
  };
}

export async function getCodeBuildStatusAndLogs(buildId: string): Promise<CodeBuildRunSummary> {
  if (isMock()) {
    return {
      build_id: buildId,
      project_name: getCodeBuildProjectName() || "mock-verify",
      status: "SUCCEEDED",
      passed: true,
      in_progress: false,
      current_phase: "COMPLETED",
      duration_ms: 1200,
      phases: [
        { phase: "INSTALL", status: "SUCCEEDED", duration_sec: 1 },
        { phase: "BUILD", status: "SUCCEEDED", duration_sec: 1 },
      ],
      log_tail: "PASS: Clean-room verification complete! (mock)",
      console_url: null,
    };
  }
  const client = getCodeBuildClient();
  const res = await withSmartRetry(
    () => client.send(new BatchGetBuildsCommand({ ids: [buildId] })),
    { maxAttempts: 3, baseDelayMs: 300, label: "codebuild.status" },
  );
  const build = res.builds?.[0];
  if (!build) {
    throw new Error(`CodeBuild build not found: ${buildId}`);
  }
  const logTail = await fetchBuildLogTail(build);
  return formatBuildSummary(build, logTail);
}

export async function runCodeBuildVerifyAndWait(args: {
  s3Key: string;
  skipBuild?: boolean;
  installCmd?: string;
  verifyCmd?: string;
  waitForCompletion?: boolean;
  maxWaitMs?: number;
}): Promise<CodeBuildRunSummary> {
  const started = await startCodeBuildVerify(args);
  if (isMock()) {
    return getCodeBuildStatusAndLogs(started.build_id);
  }
  if (args.waitForCompletion === false) {
    return getCodeBuildStatusAndLogs(started.build_id);
  }

  const deadline = Date.now() + Math.min(Math.max(args.maxWaitMs ?? 240_000, 10_000), 540_000);
  while (true) {
    const current = await getCodeBuildStatusAndLogs(started.build_id);
    if (!current.in_progress || Date.now() >= deadline) {
      return current;
    }
    await new Promise((r) => setTimeout(r, 4_000));
  }
}
