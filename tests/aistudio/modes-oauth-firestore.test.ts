import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  getAppEnvironment,
  getConfiguredAppOrigin,
  getRuntimeMode,
  getStorageBackendLabel,
  isAiStudioMode,
  isAmplifyMode,
} from "@/core/app-config";
import {
  executeAiStudioQuery,
  resetAiStudioStateForTests,
  restoreFirestoreSnapshotToAiStudioStore,
} from "@/aistudio/store";
import {
  getUnauthenticatedMcpRole,
  isMcpAuthRequired,
  isMcpEnabled,
  isMcpOAuthConfigured,
  isMcpOAuthEnabled,
  isMcpOpenAccessEnabled,
} from "@/mcp/auth";

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("runtime modes (amplify default vs aistudio)", () => {
  it("defaults to amplify mode when SHIMSHIMMA_MODE is unset", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: undefined,
        APP_URL: undefined,
        SHIMSHIMMA_ENV: undefined,
        AMPLIFY_APP_NAME: undefined,
        AMPLIFY_ENVIRONMENT_NAME: undefined,
        DATABASE_URL: undefined,
        AMPLIFY_DATABASE_URL: undefined,
        AMPLIFY_BACKEND_BRANCH_ARN: undefined,
        AMPLIFY_DATABASE_HOST: undefined,
        PGHOST: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
        assert.equal(isAmplifyMode(), true);
        assert.equal(isAiStudioMode(), false);
        assert.equal(getAppEnvironment(), "production");
        assert.equal(getStorageBackendLabel(), "postgres");
      },
    );
  });

  it("switches to aistudio mode and firestore_aistudio storage when configured", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: "aistudio",
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        SHIMSHIMMA_ENV: undefined,
        AMPLIFY_ENVIRONMENT_NAME: undefined,
        AMPLIFY_APP_ORIGIN: undefined,
        APP_URL: "https://preview.example.com/",
        DATABASE_URL: undefined,
        AMPLIFY_DATABASE_URL: undefined,
        AMPLIFY_BACKEND_BRANCH_ARN: undefined,
        AMPLIFY_DATABASE_HOST: undefined,
        PGHOST: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "aistudio");
        assert.equal(isAiStudioMode(), true);
        assert.equal(isAmplifyMode(), false);
        assert.equal(getAppEnvironment(), "aistudio");
        assert.equal(getStorageBackendLabel(), "firestore_aistudio");
        assert.equal(getConfiguredAppOrigin(), "https://preview.example.com");
      },
    );
  });

  it("keeps postgres storage label in aistudio mode when DATABASE_URL is explicitly set", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: "aistudio",
        DATABASE_URL: "postgres://localhost:5432/shim",
      },
      () => {
        assert.equal(getStorageBackendLabel(), "postgres");
      },
    );
  });

  it("auto-detects Cloud Run (K_SERVICE) without Postgres or Amplify settings as aistudio mode", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: "shimshimma-web",
        AMPLIFY_APP_NAME: undefined,
        AMPLIFY_BACKEND_BRANCH_ARN: undefined,
        AMPLIFY_DATABASE_HOST: undefined,
        DATABASE_URL: undefined,
        AMPLIFY_DATABASE_URL: undefined,
        DB_CONNECTION_STRING: undefined,
        PGHOST: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "aistudio");
        assert.equal(getStorageBackendLabel(), "firestore_aistudio");
      },
    );
  });

  it("stays in amplify mode on Cloud Run when Postgres, Amplify settings, or explicit override exist", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: "shimshimma-web",
        DATABASE_URL: "postgres://localhost:5432/shim",
        AMPLIFY_APP_NAME: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
        assert.equal(getStorageBackendLabel(), "postgres");
      },
    );
    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: "shimshimma-web",
        DATABASE_URL: undefined,
        AMPLIFY_DATABASE_URL: undefined,
        DB_CONNECTION_STRING: undefined,
        PGHOST: undefined,
        AMPLIFY_DATABASE_HOST: undefined,
        AMPLIFY_BACKEND_BRANCH_ARN: undefined,
        AMPLIFY_APP_NAME: "shim",
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
      },
    );
    withEnv(
      {
        SHIMSHIMMA_MODE: "amplify",
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: "shimshimma-web",
        DATABASE_URL: undefined,
        AMPLIFY_APP_NAME: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
      },
    );
  });

  it("auto-detects AI Studio preview APP_URL hosts as aistudio unless overridden or Postgres/Amplify is configured", () => {
    for (const appUrl of [
      "https://ais-dev-demo.us-west1.run.app",
      "https://demo.usercontent.goog",
    ]) {
      withEnv(
        {
          SHIMSHIMMA_MODE: undefined,
          NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
          K_SERVICE: undefined,
          APP_URL: appUrl,
          AMPLIFY_APP_NAME: undefined,
          AMPLIFY_BACKEND_BRANCH_ARN: undefined,
          AMPLIFY_DATABASE_HOST: undefined,
          DATABASE_URL: undefined,
          AMPLIFY_DATABASE_URL: undefined,
          DB_CONNECTION_STRING: undefined,
          PGHOST: undefined,
        },
        () => {
          assert.equal(getRuntimeMode(), "aistudio");
          assert.equal(getStorageBackendLabel(), "firestore_aistudio");
        },
      );
    }

    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: undefined,
        APP_URL: "https://ais-dev-demo.us-west1.run.app",
        DATABASE_URL: "postgres://localhost:5432/shim",
        AMPLIFY_APP_NAME: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
      },
    );

    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: undefined,
        APP_URL: "https://ais-dev-demo.us-west1.run.app",
        DATABASE_URL: undefined,
        AMPLIFY_APP_NAME: "shim",
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
      },
    );

    withEnv(
      {
        SHIMSHIMMA_MODE: "amplify",
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: undefined,
        APP_URL: "https://ais-dev-demo.us-west1.run.app",
        DATABASE_URL: undefined,
        AMPLIFY_APP_NAME: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
      },
    );
  });
});

describe("optional MCP OAuth via environment variables", () => {
  it("fails closed in amplify mode by default without secrets", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: undefined,
        AMPLIFY_APP_NAME: undefined,
        MCP_OAUTH_ENABLED: undefined,
        MCP_REQUIRE_AUTH: undefined,
        MCP_UNAUTHENTICATED_ROLE: undefined,
        MCP_OAUTH_SECRET: undefined,
        MCP_BEARER_TOKEN: undefined,
        COGNITO_USER_POOL_ID: undefined,
        COGNITO_REGION: undefined,
      },
      () => {
        assert.equal(isMcpOAuthEnabled(), true);
        assert.equal(isMcpOAuthConfigured(), false);
        assert.equal(isMcpAuthRequired(), true);
        assert.equal(isMcpOpenAccessEnabled(), false);
        assert.equal(isMcpEnabled(), false);
        assert.equal(getUnauthenticatedMcpRole(), "member");
      },
    );
  });

  it("allows disabling OAuth and enabling open access in amplify mode via env flags", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: "amplify",
        MCP_OAUTH_ENABLED: "false",
        MCP_REQUIRE_AUTH: "false",
        MCP_UNAUTHENTICATED_ROLE: "protected",
        MCP_OAUTH_SECRET: "super-secret-ignored-when-disabled",
        MCP_BEARER_TOKEN: undefined,
        COGNITO_USER_POOL_ID: undefined,
      },
      () => {
        assert.equal(isMcpOAuthEnabled(), false);
        assert.equal(isMcpOAuthConfigured(), false);
        assert.equal(isMcpAuthRequired(), false);
        assert.equal(isMcpOpenAccessEnabled(), true);
        assert.equal(isMcpEnabled(), true);
        assert.equal(getUnauthenticatedMcpRole(), "protected");
      },
    );
  });

  it("enables open access automatically in aistudio mode when no secrets are set, and tightens when secret is provided", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: "aistudio",
        MCP_OAUTH_ENABLED: undefined,
        MCP_REQUIRE_AUTH: undefined,
        MCP_UNAUTHENTICATED_ROLE: undefined,
        MCP_OAUTH_SECRET: undefined,
        MCP_BEARER_TOKEN: undefined,
        COGNITO_USER_POOL_ID: undefined,
      },
      () => {
        assert.equal(isMcpAuthRequired(), false);
        assert.equal(isMcpOpenAccessEnabled(), true);
        assert.equal(isMcpEnabled(), true);
        assert.equal(getUnauthenticatedMcpRole(), "admin");
      },
    );

    withEnv(
      {
        SHIMSHIMMA_MODE: "aistudio",
        MCP_OAUTH_ENABLED: "true",
        MCP_REQUIRE_AUTH: undefined,
        MCP_OAUTH_SECRET: "configured-secret",
        MCP_BEARER_TOKEN: undefined,
        COGNITO_USER_POOL_ID: undefined,
      },
      () => {
        assert.equal(isMcpOAuthConfigured(), true);
        assert.equal(isMcpAuthRequired(), true);
        assert.equal(isMcpOpenAccessEnabled(), false);
      },
    );
  });
});

describe("AI Studio in-process workspace store", () => {
  it("pre-seeds all 9 built-in shims and permissions with empty client_profiles (Postgres parity), and supports KB & job writes", async () => {
    const shims = await executeAiStudioQuery<{ shim_name: string }>(
      "SELECT * FROM public.shim_versions WHERE tenant_id = $1 ORDER BY shim_name ASC",
      ["default"],
    );
    assert.equal(shims.rows.length, 9);

    const clients = await executeAiStudioQuery<{ client_id: string }>(
      "SELECT * FROM public.client_profiles WHERE tenant_id = $1 ORDER BY client_id ASC",
      ["default"],
    );
    assert.equal(clients.rows.length, 0);

    const perms = await executeAiStudioQuery<{ shim_name: string }>(
      "SELECT * FROM public.shim_permissions WHERE tenant_id = $1",
      ["default"],
    );
    assert.equal(perms.rows.length, 9);

    // Regression check: Workshop Try/Run & shim-lifecycle lookup queries
    const quickRunLookup = await executeAiStudioQuery<{ shim_version_id: string; shim_name: string }>(
      `SELECT sv.shim_version_id, sv.shim_name, sv.version, sv.ai_policy, sv.manifest_json,
              sv.readiness_status, sb.entrypoint, sb.source_code
       FROM public.shim_versions sv
       LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
       WHERE sv.shim_version_id = $1 AND sv.tenant_id = 'default'
       LIMIT 1`,
      ["playwright@1.0.0"],
    );
    assert.equal(quickRunLookup.rows[0]?.shim_name, "playwright");

    const lifecycleLookup = await executeAiStudioQuery<{ shim_version_id: string; shim_name: string }>(
      `SELECT sv.*, sb.entrypoint, sb.source_code
       FROM public.shim_versions sv
       LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
       WHERE sv.shim_version_id = $1 AND sv.tenant_id = $2
       LIMIT 1`,
      ["claymation@1.0.0", "default"],
    );
    assert.equal(lifecycleLookup.rows[0]?.shim_name, "claymation");

    const kbInsert = await executeAiStudioQuery<{ doc_id: string; version: number }>(
      "INSERT INTO public.kb_documents (doc_id, tenant_id, namespace, slug, title, content, tags, metadata_json, sha256, byte_size, s3_backup_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING doc_id, version, created_at, updated_at",
      ["doc_1", "default", "test-ns", "hello-note", "Hello", "Test body", [], "{}", "abc", 9, null],
    );
    assert.equal(kbInsert.rows[0]?.doc_id, "doc_1");
    assert.equal(kbInsert.rows[0]?.version, 1);

    const kbRead = await executeAiStudioQuery<{ slug: string; title: string }>(
      "SELECT * FROM public.kb_documents WHERE tenant_id = $1 AND namespace = $2 AND slug = $3",
      ["default", "test-ns", "hello-note"],
    );
    assert.equal(kbRead.rows[0]?.title, "Hello");

    const kbDelete = await executeAiStudioQuery<{ slug: string }>(
      "DELETE FROM public.kb_documents WHERE tenant_id = $1 AND namespace = $2 AND slug = $3 RETURNING slug, s3_backup_key",
      ["default", "test-ns", "hello-note"],
    );
    assert.equal(kbDelete.rows[0]?.slug, "hello-note");
  });

  it("matches Postgres migration seed parity for shim_permissions, oauth_principals, and oauth_settings", async () => {
    const perms = await executeAiStudioQuery<{
      shim_name: string;
      access_class: string;
      min_role: string;
      allow_anonymous: boolean;
    }>("SELECT * FROM public.shim_permissions WHERE tenant_id = $1", ["default"]);
    const byName = new Map(perms.rows.map((p) => [p.shim_name, p]));

    const kbPerm = byName.get("amplify-knowledge-base");
    assert.equal(kbPerm?.access_class, "protected");
    assert.equal(kbPerm?.min_role, "protected");
    assert.equal(kbPerm?.allow_anonymous, false);

    const cfPerm = byName.get("cloudflare-ai");
    assert.equal(cfPerm?.access_class, "open");
    assert.equal(cfPerm?.min_role, "member");
    assert.equal(cfPerm?.allow_anonymous, false);

    const openrouterPerm = byName.get("openrouter");
    assert.equal(openrouterPerm?.access_class, "open");
    assert.equal(openrouterPerm?.min_role, "member");
    assert.equal(openrouterPerm?.allow_anonymous, false);

    const clayPerm = byName.get("claymation");
    assert.equal(clayPerm?.access_class, "open");
    assert.equal(clayPerm?.allow_anonymous, false);

    const principals = await executeAiStudioQuery<{
      principal_id: string;
      match_type: string;
      match_value: string;
      role: string;
    }>("SELECT * FROM public.oauth_principals WHERE tenant_id = $1", ["default"]);
    assert.equal(principals.rows.length, 6);
    const defaultRule = principals.rows.find((p) => p.principal_id === "prin_default_viewer");
    assert.equal(defaultRule?.match_type, "default");
    assert.equal(defaultRule?.role, "viewer");
    assert.ok(principals.rows.some((p) => p.principal_id === "prin_group_viewer"));
    assert.ok(principals.rows.some((p) => p.principal_id === "prin_group_protected"));

    const settings = await executeAiStudioQuery<{
      allowed_redirect_origins: string[];
      scopes_supported: string[];
    }>("SELECT * FROM public.oauth_settings WHERE tenant_id = $1", ["default"]);
    assert.deepEqual(settings.rows[0]?.scopes_supported, ["mcp:tools"]);
    assert.equal(settings.rows[0]?.allowed_redirect_origins.length, 6);
    assert.deepEqual(settings.rows[0]?.allowed_redirect_origins, [
      "https://agent.meta.ai",
      "https://claude.ai",
      "https://oauth-redirect.googleusercontent.com",
      "https://oauth-redirect-sandbox.googleusercontent.com",
      "https://oauth-redirect-test.googleusercontent.com",
      "https://quick.aws.com",
    ]);
  });

  it("supports client_profiles COUNT(*), shim-level quarantine queries, atomic held jobs, and stale delegation expiry", async () => {
    const countRes = await executeAiStudioQuery<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.client_profiles WHERE tenant_id = $1",
      ["default"],
    );
    assert.equal(Number(countRes.rows[0]?.cnt), 0);

    await executeAiStudioQuery(
      `INSERT INTO public.client_profiles (tenant_id, client_id, verified_capabilities, probe_results_json, last_probed_at)
       VALUES ($1, $2, $3::text[], $4::jsonb, now())
       ON CONFLICT (tenant_id, client_id) DO UPDATE SET last_probed_at = now()`,
      ["default", "gemini", ["prompt"], JSON.stringify({ display_name: "Gemini", status: "online" })],
    );
    const afterConnect = await executeAiStudioQuery<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.client_profiles WHERE tenant_id = $1",
      ["default"],
    );
    assert.equal(Number(afterConnect.rows[0]?.cnt), 1);

    // Shim-level quarantine query parity (health route + shim-quarantine)
    await executeAiStudioQuery(
      `UPDATE public.shim_versions
       SET readiness_status = $3, readiness_report_json = $4::jsonb, readiness_checked_at = now()
       WHERE tenant_id = $1 AND shim_version_id = $2`,
      [
        "default",
        "openrouter@1.0.0",
        "quarantined",
        JSON.stringify({
          state: "quarantined",
          quarantine: {
            quarantine_until: new Date(Date.now() + 3600_000).toISOString(),
            reason: "Rate limit hit",
            error_code: "RATE_LIMITED",
          },
        }),
      ],
    );
    try {
      const quarantined = await executeAiStudioQuery<{ shim_version_id: string }>(
        `SELECT shim_version_id, shim_name, readiness_status, readiness_report_json
         FROM public.shim_versions
         WHERE tenant_id = $1
           AND readiness_status = 'quarantined'`,
        ["default"],
      );
      assert.ok(quarantined.rows.some((r) => r.shim_version_id === "openrouter@1.0.0"));
    } finally {
      await executeAiStudioQuery(
        `UPDATE public.shim_versions
         SET readiness_status = $3, readiness_report_json = $4::jsonb, readiness_checked_at = now()
         WHERE tenant_id = $1 AND shim_version_id = $2`,
        ["default", "openrouter@1.0.0", "ready", JSON.stringify({ state: "ready", ready: true })],
      );
    }

    // Atomic held job approve/reject guard (second attempt must return rowCount 0)
    await executeAiStudioQuery(
      `INSERT INTO public.jobs
         (job_id, tenant_id, request_id, idempotency_key, client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json, result_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'aws_bridge', 'none', 'bridge_verified', 'held', $9::jsonb, '{}'::jsonb)`,
      ["job_held_parity", "default", "req_h1", "idem_h1", "claude", "default", "polly@1.0.0", "speak", "{}"],
    );
    const firstClaim = await executeAiStudioQuery(
      "UPDATE public.jobs SET state = 'running', updated_at = NOW() WHERE job_id = $1 AND tenant_id = $2 AND state = 'held'",
      ["job_held_parity", "default"],
    );
    const secondClaim = await executeAiStudioQuery(
      "UPDATE public.jobs SET state = 'running', updated_at = NOW() WHERE job_id = $1 AND tenant_id = $2 AND state = 'held'",
      ["job_held_parity", "default"],
    );
    assert.equal(firstClaim.rowCount, 1);
    assert.equal(secondClaim.rowCount, 0);

    // Bulk stale-delegation expiry
    await executeAiStudioQuery(
      `INSERT INTO public.jobs
         (job_id, tenant_id, request_id, idempotency_key, client_id, target_client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, input_json, result_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'client_shim', 'none', 'bridge_verified', 'delegated', '{}'::jsonb, '{}'::jsonb)`,
      ["job_stale_parity", "default", "req_s1", "idem_s1", "claude", "chatgpt", "default", "delegate@1.0.0", "delegate_task"],
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const expired = await executeAiStudioQuery<{ job_id: string; target_client_id: string }>(
      `UPDATE public.jobs
       SET state = 'expired', result_json = COALESCE(result_json, '{}'::jsonb) || $2::jsonb, updated_at = NOW()
       WHERE tenant_id = $1 AND state = 'delegated' AND updated_at < NOW() - ($3::int || ' hours')::interval
       RETURNING job_id, parent_job_id, client_id, target_client_id`,
      ["default", JSON.stringify({ expired_reason: "timeout" }), 0],
    );
    assert.ok(expired.rows.some((r) => r.job_id === "job_stale_parity" && r.target_client_id === "chatgpt"));
  });

  it("supports KB namespace/tag/multi-word search, artifact string byte_size & tenant isolation, and Firestore snapshot restore", async () => {
    await executeAiStudioQuery(
      "INSERT INTO public.kb_documents (doc_id, tenant_id, namespace, slug, title, content, tags, metadata_json, sha256, byte_size, s3_backup_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING doc_id, version, created_at, updated_at",
      [
        "doc_parity_1",
        "default",
        "docs-ns",
        "amplify-guide",
        "Amplify Deployment Guide",
        "Deploy Next.js with Postgres and Firestore parity notes.",
        ["ops", "deploy"],
        "{}",
        "sha1",
        55,
        null,
      ],
    );
    try {
      const searchHit = await executeAiStudioQuery<{ slug: string; score: number }>(
        `SELECT slug, title, ts_rank_cd(search_tsv, plainto_tsquery('english', $2)) AS score
         FROM public.kb_documents
         WHERE tenant_id = $1 AND namespace = $3 AND tags && $4::text[]
         ORDER BY score DESC
         LIMIT $5`,
        ["default", "amplify parity", "docs-ns", ["deploy"], 5],
      );
      assert.equal(searchHit.rows[0]?.slug, "amplify-guide");

      const searchMiss = await executeAiStudioQuery<{ slug: string }>(
        `SELECT slug, title, ts_rank_cd(search_tsv, plainto_tsquery('english', $2)) AS score
         FROM public.kb_documents
         WHERE tenant_id = $1 AND namespace = $3 AND tags && $4::text[]
         ORDER BY score DESC
         LIMIT $5`,
        ["default", "amplify parity", "other-ns", ["deploy"], 5],
      );
      assert.equal(searchMiss.rows.length, 0);

      const listTagged = await executeAiStudioQuery<{ slug: string }>(
        `SELECT slug, title FROM public.kb_documents
         WHERE tenant_id = $1 AND namespace = $2 AND $3 = ANY(tags)
         ORDER BY updated_at DESC LIMIT $4`,
        ["default", "docs-ns", "ops", 10],
      );
      assert.equal(listTagged.rows[0]?.slug, "amplify-guide");
    } finally {
      await executeAiStudioQuery(
        "DELETE FROM public.kb_documents WHERE tenant_id = $1 AND namespace = $2 AND slug = $3",
        ["default", "docs-ns", "amplify-guide"],
      );
    }

    // Artifacts SOURCE_JOB_ID returns string byte_size & enforces tenant isolation on blob join
    await executeAiStudioQuery(
      `INSERT INTO public.artifacts
         (artifact_id, tenant_id, namespace, sha256, s3_key, s3_backup_key, mime_type, byte_size, attestation, source_job_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      ["art_parity_1", "default", "default", "sha_art", "s3://k", null, "text/plain", 42, "bridge_verified", "job_held_parity"],
    );
    await executeAiStudioQuery(
      "INSERT INTO public.artifact_blobs (artifact_id, tenant_id, content_type, data_base64) VALUES ($1,$2,$3,$4)",
      ["art_parity_1", "default", "text/plain", Buffer.from("hello").toString("base64")],
    );

    const jobArts = await executeAiStudioQuery<{ artifact_id: string; byte_size: string }>(
      "SELECT * FROM public.artifacts WHERE tenant_id = $1 AND source_job_id = $2 ORDER BY created_at ASC",
      ["default", "job_held_parity"],
    );
    assert.equal(jobArts.rows[0]?.artifact_id, "art_parity_1");
    assert.equal(typeof jobArts.rows[0]?.byte_size, "string");
    assert.equal(jobArts.rows[0]?.byte_size, "42");

    const wrongTenantBlob = await executeAiStudioQuery(
      `SELECT a.*, b.content_type, b.data_base64
       FROM public.artifacts a
       LEFT JOIN public.artifact_blobs b ON b.artifact_id = a.artifact_id
       WHERE a.artifact_id = $1 AND a.tenant_id = $2`,
      ["art_parity_1", "other-tenant"],
    );
    assert.equal(wrongTenantBlob.rows.length, 0);

    // Two-way Firestore snapshot restore hydrates custom shim (+ bundle), permission, client & run
    const restored = restoreFirestoreSnapshotToAiStudioStore({
      clients: [{ clientId: "claude", displayName: "Claude", role: "both" }],
      permissions: [
        {
          shimName: "custom-firestore-tool",
          accessClass: "open",
          minRole: "member",
          allowAnonymous: true,
        },
      ],
      shims: [
        {
          shimVersionId: "custom-firestore-tool@1.0.0",
          shimName: "custom-firestore-tool",
          version: "1.0.0",
          status: "published",
          runtime: "amplify_js",
          description: "Restored custom tool",
          sourceCode: "export async function run() { return { ok: true }; }",
        },
      ],
      runs: [
        {
          jobId: "job_restored_fs_1",
          shimVersionId: "custom-firestore-tool@1.0.0",
          taskName: "run",
          clientId: "claude",
          state: "succeeded",
          summary: "Restored run",
        },
      ],
    });
    assert.deepEqual(restored, { clients: 1, permissions: 1, shims: 1, runs: 1 });

    const restoredShim = await executeAiStudioQuery<{ shim_name: string; source_code: string }>(
      `SELECT sv.shim_name, sb.source_code
       FROM public.shim_versions sv
       LEFT JOIN public.shim_bundles sb ON sb.shim_version_id = sv.shim_version_id
       WHERE sv.shim_version_id = $1 AND sv.tenant_id = 'default'
       LIMIT 1`,
      ["custom-firestore-tool@1.0.0"],
    );
    assert.equal(restoredShim.rows[0]?.shim_name, "custom-firestore-tool");
    assert.match(restoredShim.rows[0]?.source_code ?? "", /export async function run/);
  });

  it("stores and resumes durable IoC ticket records in the AI Studio compatibility store", async () => {
    resetAiStudioStateForTests();
    await executeAiStudioQuery(
      `INSERT INTO public.ioc_runs
         (run_id, tenant_id, client_id, job_id, shim_name, shim_version_id,
          task_name, namespace, ai_mode, status, step_token, input_json,
          ticket_json, response_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb)`,
      [
        "run_ioc_store_test", "default", "gemini-test", "job_ioc_store_test",
        "openrouter", "openrouter@1.0.0", "ask_model", "demo", "custom_ai",
        "WAITING_AI", "tok_ioc_store_test", JSON.stringify({ prompt: "hi" }),
        JSON.stringify({ ticket_id: "tkt_1" }), JSON.stringify({ status: "NEEDS_AI" }),
      ],
    );
    const loaded = await executeAiStudioQuery<{ status: string; step_token: string; ticket_json: Record<string, unknown> }>(
      `SELECT run_id, tenant_id, client_id, job_id, shim_name, shim_version_id,
              task_name, namespace, ai_mode, status, step_token, resume_lease_until,
              input_json, answers_json, ticket_json, response_json, processed_tokens
       FROM public.ioc_runs WHERE run_id = $1 AND tenant_id = $2 FOR UPDATE`,
      ["run_ioc_store_test", "default"],
    );
    assert.equal(loaded.rows[0]?.status, "WAITING_AI");
    assert.equal(loaded.rows[0]?.step_token, "tok_ioc_store_test");
    assert.equal(loaded.rows[0]?.ticket_json.ticket_id, "tkt_1");
    await executeAiStudioQuery(
      `UPDATE public.ioc_runs SET answers_json = $3::jsonb, processed_tokens = $4::jsonb,
         status = 'RUNNING', step_token = NULL, ticket_json = NULL,
         resume_lease_until = now() + interval '55 seconds', updated_at = now()
       WHERE run_id = $1 AND tenant_id = $2`,
      ["run_ioc_store_test", "default", JSON.stringify(["answer"]), JSON.stringify(["tok_ioc_store_test"])],
    );
    const resumed = await executeAiStudioQuery<{ status: string; answers_json: string[]; processed_tokens: string[] }>(
      `SELECT run_id, tenant_id, client_id, job_id, shim_name, shim_version_id,
              task_name, namespace, ai_mode, status, step_token, resume_lease_until,
              input_json, answers_json, ticket_json, response_json, processed_tokens
       FROM public.ioc_runs WHERE run_id = $1 AND tenant_id = $2 LIMIT 1`,
      ["run_ioc_store_test", "default"],
    );
    assert.equal(resumed.rows[0]?.status, "RUNNING");
    assert.deepEqual(resumed.rows[0]?.answers_json, ["answer"]);
    assert.deepEqual(resumed.rows[0]?.processed_tokens, ["tok_ioc_store_test"]);
  });
});

describe("Cloud Firestore blueprint and hardened security rules contract", () => {
  it("defines all 6 entities in src/aistudio/firebase-blueprint.json and enforces verified owner isolation in src/aistudio/firestore.rules", () => {
    const root = process.cwd();
    const blueprint = JSON.parse(
      fs.readFileSync(path.join(root, "src", "aistudio", "firebase-blueprint.json"), "utf8"),
    ) as {
      entities: Record<string, unknown>;
      firestore: Record<string, unknown>;
    };

    const expectedEntities = [
      "UserProfile",
      "CustomShim",
      "StudioRun",
      "ShimPermission",
      "ChatCompanion",
      "LibraryAssetRecord",
    ];
    for (const entity of expectedEntities) {
      assert.ok(entity in blueprint.entities, `Missing blueprint entity: ${entity}`);
    }

    const rules = fs.readFileSync(path.join(root, "src", "aistudio", "firestore.rules"), "utf8");
    assert.match(rules, /rules_version\s*=\s*'2';/);
    assert.match(rules, /function isVerified\(\)/);
    assert.match(rules, /function isOwner\(userId\)/);
    assert.match(rules, /function parentUserExists\(userId\)/);
    assert.match(rules, /resource\.data\.ownerId\s*==\s*userId/);
    assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
  });
});
