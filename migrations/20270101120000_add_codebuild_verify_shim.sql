-- Migration: 20270101120000_add_codebuild_verify_shim.sql
-- Seed the built-in AWS CodeBuild zip verification shim (codebuild-verify@1.0.0).

INSERT INTO public.shim_versions (
  shim_version_id, tenant_id, shim_name, version, zip_sha256, ai_policy, status,
  manifest_json, permission_diff_json, published_at,
  origin, is_customized, baseline_sha256, revision, last_modified_by, last_diff_json, modified_at,
  readiness_status, readiness_report_json
)
VALUES (
  'codebuild-verify@1.0.0',
  'default',
  'codebuild-verify',
  '1.0.0',
  'builtin:codebuild-verify@1.0.0',
  'none',
  'published',
  $json$
{
  "schema_version": "2.0",
  "name": "codebuild-verify",
  "version": "1.0.0",
  "runtime": "aws_bridge",
  "ai_policy": "none",
  "cost_class": "low",
  "approval_rule": "auto",
  "description": "Run isolated npm install and npm run verify on an uploaded repository .zip inside AWS CodeBuild and return pass/fail reports and logs.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks CODEBUILD_PROJECT_NAME, S3 bucket, and IAM role or CodeBuild bridge credentials."
  },
  "aws_bridge": {
    "service": "codebuild"
  },
  "network": [],
  "secrets": [],
  "tasks": [
    {
      "name": "verify_zip",
      "description": "Run npm ci/install and npm run verify on a staged S3 .zip archive inside an isolated AWS CodeBuild container and return a Markdown verification report.",
      "when_to_use": "Use to validate a repository .zip archive (typecheck, lint, unit tests, and build) in an isolated AWS CodeBuild container.",
      "example_inputs": [
        {
          "name": "s3_key",
          "mode": "inline",
          "value": "uploads/demo/repo.zip"
        },
        {
          "name": "skip_build",
          "mode": "inline",
          "value": false
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "s3_key": {
            "type": "string",
            "description": "Staged S3 object key for the .zip archive (returned by upload_file)."
          },
          "artifact_id": {
            "type": "string",
            "description": "Optional artifact_id of an uploaded .zip archive (resolved to its S3 key automatically)."
          },
          "skip_build": {
            "type": "boolean",
            "default": false,
            "description": "When true, sets SKIP_BUILD=1 to run fast hygiene/tests/typecheck/lint without a full Next.js build."
          },
          "wait_for_completion": {
            "type": "boolean",
            "default": true,
            "description": "Wait for CodeBuild to finish and return the full report (default true)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "build_id",
          "status",
          "passed"
        ]
      }
    },
    {
      "name": "check_build",
      "description": "Fetch the latest status, phase timings, and CloudWatch log tail for an AWS CodeBuild verification run.",
      "when_to_use": "Use to check progress or retrieve logs for an existing CodeBuild build_id.",
      "example_inputs": [
        {
          "name": "build_id",
          "mode": "inline",
          "value": "shim-verify:00000000-0000-0000-0000-000000000000"
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "build_id"
        ],
        "properties": {
          "build_id": {
            "type": "string",
            "minLength": 3,
            "description": "AWS CodeBuild build_id returned by verify_zip."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "build_id",
          "status",
          "passed"
        ]
      }
    }
  ]
}
$json$::jsonb,
  '{"aws_bridge_changed":true}'::jsonb,
  now(),
  'builtin',
  false,
  'builtin:codebuild-verify@1.0.0',
  1,
  'system',
  '{"summary":"Seeded codebuild-verify@1.0.0"}'::jsonb,
  now(),
  'needs_secrets',
  '{"state":"needs_secrets","summary":"Run ./setup.sh codebuild to configure CODEBUILD_PROJECT_NAME."}'::jsonb
)
ON CONFLICT (shim_version_id) DO UPDATE SET
  manifest_json = EXCLUDED.manifest_json,
  status = 'published',
  modified_at = now();

INSERT INTO public.shim_permissions (
  tenant_id, shim_name, access_class, min_role, allow_anonymous, required_scopes, notes, updated_by
)
VALUES (
  'default',
  'codebuild-verify',
  'protected',
  'admin',
  false,
  ARRAY['mcp:tools']::text[],
  'Isolated AWS CodeBuild repository verification (admin only by default)',
  'system'
)
ON CONFLICT (tenant_id, shim_name) DO NOTHING;
