import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildAmplifyVarCommand,
  getAppEnvironment,
  getAppName,
  getConfiguredAppOrigin,
  getRuntimeMode,
  getStorageBackendLabel,
  hasPostgresEnvConfig,
  isLocalMode,
  isAmplifyMode,
  isAmplifyRelayConfigured,
} from "@/core/app-config";
import { isBedrockConfigured, isPollyBridgeConfigured } from "@/aws/bridge";
import { isPostgresConfigured, isUsingMemoryStore } from "@/aws/db";
import { isMcpAuthRequired, isMcpOpenAccessEnabled } from "@/mcp/auth";
import { detectMissingShimEnvVars } from "@/runtime/store";
import {
  INITIAL_CONNECTION_ORIGINS,
  SHIM_CATEGORIES,
  ZERO_CREDENTIAL_SHIMS,
  friendlyReadinessLabel,
  isZeroCredentialShim,
} from "@/core/ui-labels";
import { getMissingYouTubeEnvVars, isYouTubeConfigured } from "@/runtime/engines/youtube";

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("Amplify Gen 3 configuration & runtime parity", () => {
  it("enforces amplify.jsonc, standalone Next.js output, and strict Amplify CSP contract", () => {
    const amplifyCfg = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "amplify.jsonc"), "utf-8"),
    ) as {
      name: string;
      deploy: { install: string; build: string; output_directory: string };
    };
    assert.equal(amplifyCfg.name, undefined);
    assert.equal(amplifyCfg.deploy.build, "npx @aws-amplifygen3/adapter-nextjs");
    assert.equal(amplifyCfg.deploy.output_directory, ".amplify");

    const nextConfigSrc = fs.readFileSync(path.join(process.cwd(), "next.config.ts"), "utf-8");
    const middlewareSrc = fs.readFileSync(path.join(process.cwd(), "src", "middleware.ts"), "utf-8");
    assert.ok(nextConfigSrc.includes('output: "standalone"'));
    assert.ok(middlewareSrc.includes("AMPLIFY_CSP_HEADER"));
    assert.ok(middlewareSrc.includes("object-src 'self' blob:"));
  });

  it("defaults to Amplify mode with fail-closed auth and Managed Postgres storage", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: undefined,
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: undefined,
        AMPLIFY_APP_NAME: "shim",
        AMPLIFY_ENVIRONMENT_NAME: "production",
        AMPLIFY_APP_ORIGIN: undefined,
        AMPLIFY_BACKEND_BRANCH_ARN: "arn:aws:amplify:us-east-1:123456789012:apps/app/branches/main",
        AMPLIFY_DATABASE_HOST: undefined,
        DATABASE_URL: undefined,
        AMPLIFY_DATABASE_URL: undefined,
        DB_CONNECTION_STRING: undefined,
        PGHOST: undefined,
        MCP_REQUIRE_AUTH: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "amplify");
        assert.equal(isAmplifyMode(), true);
        assert.equal(isLocalMode(), false);
        assert.equal(isAmplifyRelayConfigured(), true);
        assert.equal(hasPostgresEnvConfig(), true);
        assert.equal(isPostgresConfigured(), true);
        assert.equal(isUsingMemoryStore(), false);
        assert.equal(getStorageBackendLabel(), "postgres");
        assert.equal(getAppName(), "shim");
        assert.equal(getAppEnvironment(), "production");
        assert.equal(getConfiguredAppOrigin(), "https://shim.amplify.app");
        assert.equal(isMcpAuthRequired(), true);
        assert.equal(isMcpOpenAccessEnabled(), false);
        assert.equal(
          buildAmplifyVarCommand("OPENROUTER_API_KEY", { secret: true }),
          "aws amplifygen3 var set OPENROUTER_API_KEY --secret -e production --app shim",
        );
      },
    );
  });

  it("supports DB_CONNECTION_STRING and switches cleanly between local memory store and Postgres", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: "local",
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        AMPLIFY_BACKEND_BRANCH_ARN: undefined,
        AMPLIFY_DATABASE_HOST: undefined,
        DATABASE_URL: undefined,
        AMPLIFY_DATABASE_URL: undefined,
        DB_CONNECTION_STRING: undefined,
        PGHOST: undefined,
        MCP_REQUIRE_AUTH: undefined,
        MCP_OAUTH_SECRET: undefined,
        MCP_BEARER_TOKEN: undefined,
        COGNITO_USER_POOL_ID: undefined,
      },
      () => {
        assert.equal(getRuntimeMode(), "local");
        assert.equal(hasPostgresEnvConfig(), false);
        assert.equal(isUsingMemoryStore(), true);
        assert.equal(getStorageBackendLabel(), "memory");
        assert.equal(isMcpOpenAccessEnabled(), false);
      },
    );

    withEnv(
      {
        SHIMSHIMMA_MODE: "local",
        AMPLIFY_BACKEND_BRANCH_ARN: undefined,
        AMPLIFY_DATABASE_HOST: undefined,
        DATABASE_URL: undefined,
        AMPLIFY_DATABASE_URL: undefined,
        DB_CONNECTION_STRING: "postgres://user:pass@db.example.com:5432/shimshimma",
        PGHOST: undefined,
      },
      () => {
        assert.equal(hasPostgresEnvConfig(), true);
        assert.equal(isPostgresConfigured(), true);
        assert.equal(isUsingMemoryStore(), false);
        assert.equal(getStorageBackendLabel(), "postgres");
      },
    );
  });
});

describe("Missing environment key detection & AWS/YouTube bridge helpers", () => {
  it("reports missing keys for env-dependent built-in and custom shims, and clears when configured", () => {
    withEnv(
      {
        MOCK_AWS_BRIDGE: undefined,
        CLOUDFLARE_API_TOKEN: undefined,
        CLOUDFLARE_ACCOUNT_ID: undefined,
        OPENROUTER_API_KEY: undefined,
        BEDROCK_REGION: undefined,
        BEDROCK_BRIDGE_ACCESS_KEY_ID: undefined,
        BEDROCK_BRIDGE_SECRET_ACCESS_KEY: undefined,
        POLLY_USE_IAM_ROLE: undefined,
        POLLY_BRIDGE_ACCESS_KEY_ID: undefined,
        POLLY_BRIDGE_SECRET_ACCESS_KEY: undefined,
        YOUTUBE_CLIENT_ID: undefined,
        YOUTUBE_CLIENT_SECRET: undefined,
        YOUTUBE_REFRESH_TOKEN: undefined,
      },
      () => {
        assert.equal(friendlyReadinessLabel("needs_secrets"), "Needs key");
        assert.deepEqual(detectMissingShimEnvVars("cloudflare-ai"), [
          "CLOUDFLARE_API_TOKEN",
          "CLOUDFLARE_ACCOUNT_ID",
        ]);
        assert.deepEqual(detectMissingShimEnvVars("openrouter"), ["OPENROUTER_API_KEY"]);
        assert.deepEqual(detectMissingShimEnvVars("bedrock"), ["BEDROCK_REGION"]);
        assert.deepEqual(detectMissingShimEnvVars("polly"), [
          "POLLY_BRIDGE_ACCESS_KEY_ID",
          "POLLY_BRIDGE_SECRET_ACCESS_KEY",
        ]);
        assert.deepEqual(detectMissingShimEnvVars("youtube-upload"), [
          "YOUTUBE_CLIENT_ID",
          "YOUTUBE_CLIENT_SECRET",
          "YOUTUBE_REFRESH_TOKEN",
        ]);
        assert.deepEqual(getMissingYouTubeEnvVars(), [
          "YOUTUBE_CLIENT_ID",
          "YOUTUBE_CLIENT_SECRET",
          "YOUTUBE_REFRESH_TOKEN",
        ]);
        assert.equal(isYouTubeConfigured(), false);
        assert.equal(isBedrockConfigured(), false);
        assert.equal(isPollyBridgeConfigured(), false);

        // Zero-credential shims need no keys
        for (const zeroSlug of ["amplify-knowledge-base", "playwright"]) {
          assert.equal(isZeroCredentialShim(zeroSlug), true);
          assert.deepEqual(detectMissingShimEnvVars(zeroSlug), []);
        }

        // Custom shim with declared secret
        assert.deepEqual(detectMissingShimEnvVars("custom-crm", ["CUSTOM_CRM_TOKEN_TEST"]), [
          "CUSTOM_CRM_TOKEN_TEST",
        ]);
      },
    );

    // When configured (including POLLY_USE_IAM_ROLE=true on Amplify Gen 3), missing lists clear
    withEnv(
      {
        MOCK_AWS_BRIDGE: undefined,
        CLOUDFLARE_API_TOKEN: "dummy-cf-token-123",
        CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        OPENROUTER_API_KEY: "test-openrouter-val",
        BEDROCK_REGION: "us-east-1",
        POLLY_USE_IAM_ROLE: "true",
        YOUTUBE_CLIENT_ID: "yt-id",
        YOUTUBE_CLIENT_SECRET: "yt-secret",
        YOUTUBE_REFRESH_TOKEN: "yt-refresh",
        CUSTOM_CRM_TOKEN_TEST: "crm-ok",
      },
      () => {
        assert.equal(isBedrockConfigured(), true);
        assert.equal(isPollyBridgeConfigured(), true);
        assert.equal(isYouTubeConfigured(), true);
        assert.deepEqual(detectMissingShimEnvVars("cloudflare-ai"), []);
        assert.deepEqual(detectMissingShimEnvVars("openrouter"), []);
        assert.deepEqual(detectMissingShimEnvVars("bedrock"), []);
        assert.deepEqual(detectMissingShimEnvVars("polly"), []);
        assert.deepEqual(detectMissingShimEnvVars("youtube-upload"), []);
        assert.deepEqual(detectMissingShimEnvVars("custom-crm", ["CUSTOM_CRM_TOKEN_TEST"]), []);
      },
    );
  });
});

describe("Code cleanup, deduplication & UI contract invariants", () => {
  it("eliminates duplicated ZERO_CRED_SHIMS / allowed_redirect_origins in aistudio store and preserves Postgres empty client_profiles parity", () => {
    const storeSrc = fs.readFileSync(path.join(process.cwd(), "src", "aws", "memory-store.ts"), "utf-8");
    assert.ok(!storeSrc.includes("const ZERO_CRED_SHIMS"), "src/aistudio/store.ts must reuse isZeroCredentialShim");
    assert.ok(storeSrc.includes("INITIAL_CONNECTION_ORIGINS"), "src/aistudio/store.ts must reuse INITIAL_CONNECTION_ORIGINS");
    assert.ok(!storeSrc.includes("const canonicalClients"), "src/aistudio/store.ts must not pre-seed fake connected assistants");
    assert.ok(ZERO_CREDENTIAL_SHIMS.has("playwright"));
    assert.ok(ZERO_CREDENTIAL_SHIMS.has("amplify-knowledge-base"));
    assert.equal(INITIAL_CONNECTION_ORIGINS.length, 6);
    assert.deepEqual(INITIAL_CONNECTION_ORIGINS, [
      "https://agent.meta.ai",
      "https://claude.ai",
      "https://oauth-redirect.googleusercontent.com",
      "https://oauth-redirect-sandbox.googleusercontent.com",
      "https://oauth-redirect-test.googleusercontent.com",
      "https://quick.aws.com",
    ]);
  });

  it("keeps Shims categories alphabetical, gates Protected pills on authProtected, and removes Connector Tool Catalog copy", () => {
    const labels = SHIM_CATEGORIES.map((c) => c.label);
    assert.deepEqual(labels, [...labels].sort((a, b) => a.localeCompare(b)));

    const workshopSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "WorkshopPanel.tsx"),
      "utf-8",
    );
    assert.ok(!workshopSrc.includes("Connector Tool Catalog"));
    assert.ok(!workshopSrc.includes(">Workspace<"));
    assert.ok(!workshopSrc.includes("Connect assistant"));
    assert.ok(workshopSrc.includes('aria-label="Show active or all shims"'));
    assert.ok(workshopSrc.includes("Active <span"));
    assert.ok(workshopSrc.includes("All <span"));
    assert.ok(workshopSrc.includes("authProtected && effPerm?.access_class === \"protected\""));
    assert.ok(workshopSrc.includes('data-selected={isSelected ? "true" : undefined}'));

    const migrationSrc = fs.readFileSync(
      path.join(process.cwd(), "migrations", "20261227000000_init_shimshimma.sql"),
      "utf-8",
    );
    assert.ok(/ENABLE ROW LEVEL SECURITY/i.test(migrationSrc));
    assert.ok(migrationSrc.includes("https://amazon.com"));
    assert.ok(migrationSrc.includes("https://muse.amazon.com"));
    assert.ok(migrationSrc.includes("https://gemini.google.com"));
    assert.ok(migrationSrc.includes("https://quicksight.aws.amazon.com"));

    const setOriginsMigrationSrc = fs.readFileSync(
      path.join(process.cwd(), "migrations", "20261230050500_set_default_oauth_origins.sql"),
      "utf-8",
    );
    assert.ok(/ENABLE ROW LEVEL SECURITY/i.test(setOriginsMigrationSrc));
    assert.ok(setOriginsMigrationSrc.includes("https://agent.meta.ai"));
    assert.ok(setOriginsMigrationSrc.includes("https://claude.ai"));
    assert.ok(setOriginsMigrationSrc.includes("https://oauth-redirect.googleusercontent.com"));
    assert.ok(setOriginsMigrationSrc.includes("https://oauth-redirect-sandbox.googleusercontent.com"));
    assert.ok(setOriginsMigrationSrc.includes("https://oauth-redirect-test.googleusercontent.com"));
    assert.ok(setOriginsMigrationSrc.includes("https://quick.aws.com"));
  });

  it("validates top-level setup.sh syntax, help docs, and dry-run commands", () => {
    const setupPath = path.join(process.cwd(), "setup.sh");
    assert.ok(fs.existsSync(setupPath), "setup.sh must exist at repo root");
    execFileSync("bash", ["-n", setupPath]);

    const helpOut = execFileSync("bash", [setupPath, "--help"], { encoding: "utf-8" });
    for (const cmd of ["core", "s3", "cognito", "cognito-user", "bedrock", "cloudflare", "polly", "openrouter", "youtube", "status"]) {
      assert.ok(helpOut.includes(cmd), `setup.sh --help must document '${cmd}'`);
    }

    const dryEnv = {
      ...process.env,
      APP_PREFIX: "test-app",
      ADMIN_EMAIL: "admin@example.com",
      ADMIN_PASSWORD: "TestPassword123!",
    };
    const s3Out = execFileSync("bash", [setupPath, "s3", "--dry-run", "--non-interactive"], {
      encoding: "utf-8",
      env: dryEnv,
    });
    assert.ok(s3Out.includes("aws amplifygen3 integration connect s3"));

    const cfOut = execFileSync("bash", [setupPath, "cloudflare", "--dry-run", "--non-interactive"], {
      encoding: "utf-8",
      env: {
        ...dryEnv,
        CLOUDFLARE_API_TOKEN: "dummy-cf-token-123",
        CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      },
    });
    assert.ok(cfOut.includes("var set CLOUDFLARE_API_TOKEN --secret"));
    assert.ok(cfOut.includes("var set CLOUDFLARE_ACCOUNT_ID --secret"));
    assert.ok(!cfOut.includes("dummy-cf-token-123"), "dry-run must redact CLOUDFLARE_API_TOKEN");
    assert.ok(!cfOut.includes("0123456789abcdef0123456789abcdef"), "dry-run must redact CLOUDFLARE_ACCOUNT_ID");

    const bedrockOut = execFileSync("bash", [setupPath, "bedrock", "--dry-run", "--non-interactive"], {
      encoding: "utf-8",
      env: dryEnv,
    });
    assert.ok(bedrockOut.includes("aws amplifygen3 integration connect bedrock"));

    const pollyOut = execFileSync("bash", [setupPath, "polly", "--dry-run", "--non-interactive"], {
      encoding: "utf-8",
      env: dryEnv,
    });
    assert.ok(pollyOut.includes("POLLY_USE_IAM_ROLE"));
    assert.ok(!pollyOut.includes("create-access-key"), "default Polly setup must not create static IAM keys");

    const pollyKeysOut = execFileSync("bash", [setupPath, "polly", "--iam-user-keys", "--dry-run", "--non-interactive"], {
      encoding: "utf-8",
      env: dryEnv,
    });
    assert.ok(pollyKeysOut.includes("create-access-key"), "static Polly keys require explicit opt-in");
    assert.ok(pollyKeysOut.includes("POLLY_BRIDGE_ACCESS_KEY_ID"));

    const cogOut = execFileSync("bash", [setupPath, "cognito", "--dry-run", "--non-interactive"], {
      encoding: "utf-8",
      env: dryEnv,
    });
    assert.ok(cogOut.includes("aws cognito-idp create-user-pool"));
    assert.ok(cogOut.includes("admin-set-user-password"));
    assert.ok(cogOut.includes("MCP_OAUTH_SECRET"));
    assert.ok(!cogOut.includes("TestPassword123!"), "dry-run must redact ADMIN_PASSWORD");
    assert.ok(!cogOut.includes("COGNITO_REGION"), "cognito setup must omit redundant COGNITO_REGION");

    const addUserOut = execFileSync(
      "bash",
      [
        setupPath,
        "cognito-user",
        "--email",
        "user@example.com",
        "--group",
        "shim-protected",
        "--replace-groups",
        "--dry-run",
        "--non-interactive",
      ],
      {
        encoding: "utf-8",
        env: {
          ...dryEnv,
          USER_PASSWORD: "DummyUserPass123!",
        },
      },
    );
    assert.ok(addUserOut.includes("create-group"));
    assert.ok(addUserOut.includes("admin-create-user"));
    assert.ok(addUserOut.includes("admin-add-user-to-group"));
    assert.ok(addUserOut.includes("admin-set-user-password"));
    assert.ok(addUserOut.includes("--permanent"));
    assert.ok(!addUserOut.includes("DummyUserPass123!"), "dry-run must redact USER_PASSWORD");
  });

  it("includes append-only migration allowing python_venv in public.jobs jobs_runtime_check", () => {
    const migPath = path.join(
      process.cwd(),
      "migrations",
      "20270102013000_allow_python_venv_jobs_runtime.sql",
    );
    assert.ok(fs.existsSync(migPath), "Expected jobs_runtime_check migration to exist");
    const sql = fs.readFileSync(migPath, "utf-8");
    assert.ok(sql.includes("jobs_runtime_check"));
    for (const rt of ["'aws_bridge'", "'client_shim'", "'amplify_js'", "'python_venv'"]) {
      assert.ok(sql.includes(rt), `Expected migration to allow runtime ${rt}`);
    }
  });
});
