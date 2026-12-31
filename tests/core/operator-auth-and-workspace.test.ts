import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateShimSecretsPolicy } from "@/runtime/js-runner";
import type { LibraryAsset } from "@/core/library";
import {
  LOGIN_LOCKOUT_MS,
  checkLoginRateLimit,
  clearLoginFailures,
  recordLoginFailure,
  resetLoginRateLimiterForTests,
} from "@/core/login-rate-limit";
import {
  SESSION_COOKIE_NAME,
  completeOperatorPasswordChange,
  createOperatorCognitoStateToken,
  createOperatorSessionToken,
  createPasswordChangeChallengeToken,
  extractCookieValue,
  isHeaderStoreOperatorAuthorized,
  isOperatorAuthConfigured,
  isOperatorCognitoAuthConfigured,
  isOperatorPasswordAuthEnabled,
  isOperatorPasswordChangeRequired,
  resetOperatorPasswordOverrideForTests,
  validateNewPassword,
  verifyBasicAuthHeader,
  verifyOperatorCognitoStateToken,
  verifyOperatorCredentials,
  verifyOperatorSessionToken,
  verifyPasswordChangeChallengeToken,
} from "@/core/operator-auth";
import type { RunsSummaryResponse } from "@/core/runs-summary";
import type { InstalledShim } from "@/runtime/store";
import { formatMemoryBytes, formatUptime } from "@/core/ui-labels";
import {
  buildAdminCloudConsoleData,
  buildWorkspaceChecks,
  encodeCloudWatchLogGroup,
  getControlPanelShareLinks,
  getRuntimeSystemInfo,
  isZeroCredentialShim,
  parseSafeHttpsUrl,
  redactForReadOnlyView,
} from "@/core/workspace-status";

function withEnvVars(overrides: Record<string, string | undefined>, fn: () => void) {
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

function withAuthEnv(
  env: { username?: string; password?: string; requireAuth?: string; passwordAuthEnabled?: string },
  fn: () => void,
) {
  const enableFlag =
    env.passwordAuthEnabled !== undefined
      ? env.passwordAuthEnabled
      : env.password !== undefined
        ? "true"
        : undefined;
  withEnvVars(
    {
      OPERATOR_AUTH_USERNAME: env.username,
      OPERATOR_AUTH_PASSWORD: env.password,
      OPERATOR_PASSWORD_AUTH_ENABLED: enableFlag,
      REQUIRE_OPERATOR_AUTH: env.requireAuth,
    },
    fn,
  );
}

describe("operator session auth", () => {
  it("verifies operator credentials in constant time and fails closed when unset", () => {
    withAuthEnv({ password: undefined, requireAuth: undefined }, () => {
      assert.equal(verifyOperatorCredentials("admin", "anything"), false);
      assert.equal(createOperatorSessionToken("admin"), null);
    });

    withAuthEnv({ username: "ops", password: "studio-secret-password" }, () => {
      assert.equal(verifyOperatorCredentials("ops", "studio-secret-password"), true);
      assert.equal(verifyOperatorCredentials("ops", "wrong-password"), false);
      assert.equal(verifyOperatorCredentials("admin", "studio-secret-password"), false);
    });
  });

  it("creates and validates signed session tokens and rejects tampering or rotation", () => {
    let token = "";
    withAuthEnv({ username: "ops", password: "first-password" }, () => {
      token = createOperatorSessionToken("ops", 300) ?? "";
      assert.ok(token.includes("."));
      const ok = verifyOperatorSessionToken(token);
      assert.equal(ok.valid, true);
      assert.equal(ok.username, "ops");

      const parts = token.split(".");
      const tampered = `${parts[0]}.${parts[1]}.${"0".repeat(64)}`;
      assert.equal(verifyOperatorSessionToken(tampered).valid, false);
      assert.equal(verifyOperatorSessionToken("malformed").valid, false);

      const expired = createOperatorSessionToken("ops", -10);
      assert.ok(expired);
      // Helper clamps min ttl to 60s; simulate an expired timestamp directly
      const manualExpired = `1.${parts[1]}.${parts[2]}`;
      assert.equal(verifyOperatorSessionToken(manualExpired).valid, false);
    });

    // Rotating password invalidates previously issued cookies
    withAuthEnv({ username: "ops", password: "rotated-password" }, () => {
      assert.equal(verifyOperatorSessionToken(token).valid, false);
    });
  });

  it("extracts and authorizes shimshimma_session cookies from header stores", () => {
    withAuthEnv({ username: "ops", password: "cookie-password" }, () => {
      const tok = createOperatorSessionToken("ops", 600)!;
      const cookieHeader = `foo=bar; ${SESSION_COOKIE_NAME}=${encodeURIComponent(tok)}; theme=dark`;
      assert.equal(extractCookieValue(cookieHeader, SESSION_COOKIE_NAME), tok);
      assert.equal(extractCookieValue(cookieHeader, "missing"), null);

      const authedHeaders = new Headers({ cookie: cookieHeader });
      const guestHeaders = new Headers({ cookie: "theme=dark" });
      assert.equal(isHeaderStoreOperatorAuthorized(authedHeaders), true);
      assert.equal(isHeaderStoreOperatorAuthorized(guestHeaders), false);
    });
  });

  it("enforces forced password change flow, validates new password policy, and rotates credentials", () => {
    const prevForce = process.env.OPERATOR_AUTH_FORCE_PASSWORD_CHANGE;
    process.env.OPERATOR_AUTH_FORCE_PASSWORD_CHANGE = "true";
    resetOperatorPasswordOverrideForTests();
    try {
      withAuthEnv({ username: "ops", password: "initial-temp-password" }, () => {
        assert.equal(isOperatorPasswordChangeRequired(), true);
        assert.equal(validateNewPassword("short", "initial-temp-password").ok, false);
        assert.equal(validateNewPassword("initial-temp-password", "initial-temp-password").ok, false);
        assert.equal(validateNewPassword("FreshStrongPass2026!", "initial-temp-password").ok, true);

        const challenge = createPasswordChangeChallengeToken({ username: "ops", clientId: "gemini" });
        assert.ok(challenge);
        const verified = verifyPasswordChangeChallengeToken(challenge);
        assert.equal(verified?.username, "ops");
        assert.equal(verified?.clientId, "gemini");
        assert.equal(verifyPasswordChangeChallengeToken(`${challenge}tamper`), null);

        const wrongCurrent = completeOperatorPasswordChange("ops", "wrong-pass", "FreshStrongPass2026!");
        assert.equal(wrongCurrent.ok, false);

        const rotated = completeOperatorPasswordChange(
          "ops",
          "initial-temp-password",
          "FreshStrongPass2026!",
        );
        assert.equal(rotated.ok, true);
        assert.equal(isOperatorPasswordChangeRequired(), false);
        assert.equal(verifyOperatorCredentials("ops", "initial-temp-password"), false);
        assert.equal(verifyOperatorCredentials("ops", "FreshStrongPass2026!"), true);
      });
    } finally {
      resetOperatorPasswordOverrideForTests();
      if (prevForce === undefined) delete process.env.OPERATOR_AUTH_FORCE_PASSWORD_CHANGE;
      else process.env.OPERATOR_AUTH_FORCE_PASSWORD_CHANGE = prevForce;
    }
  });

  it("disables password and Basic Auth by default unless OPERATOR_PASSWORD_AUTH_ENABLED=true", () => {
    withEnvVars(
      {
        OPERATOR_AUTH_USERNAME: "admin",
        OPERATOR_AUTH_PASSWORD: "configured-but-disabled-password",
        OPERATOR_PASSWORD_AUTH_ENABLED: undefined,
        COGNITO_USER_POOL_ID: undefined,
        COGNITO_CLIENT_ID: undefined,
        COGNITO_DOMAIN: undefined,
        REQUIRE_OPERATOR_AUTH: undefined,
      },
      () => {
        assert.equal(isOperatorPasswordAuthEnabled(), false);
        assert.equal(verifyOperatorCredentials("admin", "configured-but-disabled-password"), false);
        const basic = `Basic ${Buffer.from("admin:configured-but-disabled-password").toString("base64")}`;
        assert.equal(verifyBasicAuthHeader(basic), false);
        assert.equal(createOperatorSessionToken("admin"), null);
        assert.equal(
          completeOperatorPasswordChange("admin", "configured-but-disabled-password", "NewStrongPass2026!").ok,
          false,
        );
      },
    );

    // Mint while opted in, then verify it stops working when the opt-in flag is turned off
    let passwordToken = "";
    withAuthEnv({ username: "admin", password: "opt-in-password", passwordAuthEnabled: "true" }, () => {
      passwordToken = createOperatorSessionToken("admin", 300) ?? "";
      assert.equal(verifyOperatorSessionToken(passwordToken).valid, true);
    });
    withAuthEnv({ username: "admin", password: "opt-in-password", passwordAuthEnabled: "false" }, () => {
      assert.equal(verifyOperatorSessionToken(passwordToken).valid, false);
    });
  });

  it("enables Cognito operator auth by default without OPERATOR_AUTH_PASSWORD and signs cognito session & state tokens", () => {
    withEnvVars(
      {
        COGNITO_USER_POOL_ID: "us-east-1_TestPool",
        COGNITO_CLIENT_ID: "test-client-id",
        COGNITO_DOMAIN: "https://test.auth.us-east-1.amazoncognito.com",
        MCP_OAUTH_SECRET: "test-mcp-secret-for-cognito-session",
        OPERATOR_SESSION_SECRET: undefined,
        OPERATOR_AUTH_PASSWORD: undefined,
        OPERATOR_PASSWORD_AUTH_ENABLED: undefined,
        REQUIRE_OPERATOR_AUTH: undefined,
      },
      () => {
        assert.equal(isOperatorPasswordAuthEnabled(), false);
        assert.equal(isOperatorCognitoAuthConfigured(), true);
        assert.equal(isOperatorAuthConfigured(), true);

        const tok = createOperatorSessionToken("ops@example.com", 300, { provider: "cognito" }) ?? "";
        assert.ok(tok.startsWith("cog."));
        const verified = verifyOperatorSessionToken(tok);
        assert.equal(verified.valid, true);
        assert.equal(verified.provider, "cognito");
        assert.equal(verified.username, "ops@example.com");

        assert.equal(verifyOperatorSessionToken(`${tok}x`).valid, false);
        const parts = tok.split(".");
        assert.equal(verifyOperatorSessionToken(`cog.1.${parts[2]}.${parts[3]}`).valid, false);

        const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(tok)}` });
        assert.equal(isHeaderStoreOperatorAuthorized(headers), true);

        const stateTok = createOperatorCognitoStateToken({
          cog_redirect_uri: "https://shim.amplify.app/api/mcp/oauth/cognito/callback",
          cog_code_verifier: "verifier-123",
          nonce_hash: "nonce-hash-abc",
          return_to: "/?tab=shims",
        });
        assert.ok(stateTok?.startsWith("cs_opst_"));
        const parsedState = verifyOperatorCognitoStateToken(stateTok);
        assert.equal(parsedState?.nonce_hash, "nonce-hash-abc");
        assert.equal(parsedState?.return_to, "/?tab=shims");
        assert.equal(verifyOperatorCognitoStateToken(`${stateTok}tamper`), null);
      },
    );
  });

  it("blocks OPERATOR_SESSION_SECRET from custom JS shim declarations", () => {
    const check = validateShimSecretsPolicy(["OPERATOR_SESSION_SECRET"]);
    assert.equal(check.valid, false);
    assert.deepEqual(check.deniedSecrets, ["OPERATOR_SESSION_SECRET"]);
  });
});

describe("workspace-status helpers", () => {
  it("sanitizes guest checks when includeSetupCommands is false (zero env vars, callback URLs, regions, or test hints)", () => {
    const guestChecks = buildWorkspaceChecks({
      includeSetupCommands: false,
      origin: "https://shim.amplify.app",
    });
    assert.ok(guestChecks.length > 5);
    assert.ok(guestChecks.every((c) => c.setupCmd === undefined));
    const allowedDetails = new Set(["Connected", "Optional", "Unavailable"]);
    for (const item of guestChecks) {
      assert.ok(
        allowedDetails.has(item.detail),
        `Guest check '${item.label}' leaked non-sanitized detail: ${item.detail}`,
      );
      assert.ok(
        !/MCP_OAUTH_SECRET|COGNITO_|BUCKET_NAME|S3_BUCKET|SHIMSHIMMA_MODE|callback|us-east-|Open mode|Test mode/i.test(
          item.detail,
        ),
      );
      assert.ok(!/\b(MCP|OAuth|RBAC|PKCE|JWT|Bearer)\b/.test(item.label), `Label leaked jargon: ${item.label}`);
    }
    const adminChecks = buildWorkspaceChecks({
      includeSetupCommands: true,
      origin: "https://shim.amplify.app",
    });
    for (const item of adminChecks) {
      assert.ok(!/\b(MCP|OAuth|RBAC|PKCE|JWT|Bearer)\b/.test(item.label), `Admin label leaked jargon: ${item.label}`);
      assert.ok(!/\b(OAuth 2\.1|PKCE|RS256|JWTs?|RBAC|Bearer)\b/.test(item.detail), `Admin detail leaked jargon: ${item.detail}`);
    }
    assert.equal(isZeroCredentialShim("playwright@1.0.0"), true);
    assert.equal(isZeroCredentialShim("openrouter@1.0.0"), false);
  });

  it("redacts sensitive run, spend, client, held_job, shim, and asset fields for read-only guests", () => {
    const runsData = {
      held_jobs: [
        {
          job_id: "job_1",
          shim_version_id: "polly@1.0.0",
          task_name: "synthesize",
          client_id: "gemini",
          namespace: "demo",
          created_at: "2026-12-26T00:00:00Z",
        },
      ],
      runs: [
        {
          job_id: "job_2",
          request_id: "req_2",
          shim_version_id: "playwright@1.0.0",
          task_name: "record_url",
          client_id: "muse",
          target_client_id: "claude",
          namespace: "demo",
          state: "failed",
          summary: "Private user summary text",
          error_code: "UPSTREAM_ERROR",
          error_message: "Raw secret stacktrace",
          error_hint: "Private operator tip",
          output_preview: "Sensitive output text",
          logs: ["line 1"],
          missing_inputs: ["url"],
          artifact_id: "art_secret",
          download_url: "/api/artifacts/art_secret/download",
          watch_url: "https://youtube.com/watch?v=123",
          created_at: "2026-12-26T00:00:00Z",
          updated_at: "2026-12-26T00:00:00Z",
        },
      ],
      clients: [
        {
          client_id: "muse-internal",
          display_name: "Muse",
          status: "online",
          role: "both",
          tier: "paid",
          accepts_delegations: true,
          can_request: true,
          accepted_action_types: ["prompt"],
          capabilities: ["image_gen"],
          last_seen_at: "2026-12-26T00:00:00Z",
        },
      ],
      counts: { total: 1, succeeded: 0, delegated: 0, failed: 1, active: 0, expired: 0, last_24h: 1 },
      spend: { daily_usd: 3.14, daily_cap_usd: 5, monthly_usd: 19.5, monthly_cap_usd: 25 },
    } as unknown as RunsSummaryResponse;

    const shims = [
      {
        shim_version_id: "playwright@1.0.0",
        shim_name: "playwright",
        version: "1.0.0",
        status: "published",
        runtime: "aws_bridge",
        ai_policy: "none",
        description: "Record pages",
        readiness_status: "ready",
        readiness_report: { setup_commands: ["secret cmd"] },
        manifest_json: { secret_field: true },
        recent_revisions: [{ revision: 1, action: "publish", diff_summary: "init", created_at: "2026-12-26T00:00:00Z" }],
        tasks: [{ name: "record_url", description: "Record URL" }],
        revision: 1,
      },
    ] as unknown as InstalledShim[];

    const assets: LibraryAsset[] = [
      {
        artifact_id: "art_01TEST",
        title: "Private Quarterly Board Deck",
        category: "document",
        mime_type: "application/pdf",
        byte_size: 1234,
        retention_class: "standard",
        created_at: "2026-12-26T00:00:00Z",
        source_tool: "Typst Preparation",
        source_task: "render_template",
        source_client: "Studio",
        target_client: null,
        summary: "Quarterly report",
        download_url: "/api/artifacts/art_01TEST/download",
        inline_url: "/api/artifacts/art_01TEST/download?inline=1",
        watch_url: "https://youtube.com/watch?v=abc",
      },
    ];

    const redacted = redactForReadOnlyView({ runsData, shims, assets });
    assert.ok(redacted.runsData);
    assert.equal("spend" in redacted.runsData, false);
    assert.deepEqual(redacted.runsData.held_jobs, []);
    assert.deepEqual(redacted.runsData.clients, []);

    const run = redacted.runsData.runs[0];
    assert.equal(run?.summary, null);
    assert.equal(run?.client_id, "assistant");
    assert.equal(run?.target_client_id, null);
    assert.equal(run?.error_code, null);
    assert.equal(run?.error_message, null);
    assert.equal(run?.error_hint, null);
    assert.equal(run?.output_preview, null);
    assert.deepEqual(run?.logs, []);
    assert.equal(run?.download_url, null);
    assert.equal(run?.watch_url, null);
    assert.equal(run?.artifact_id, null);

    assert.deepEqual(redacted.shims[0]?.manifest_json, {});
    assert.deepEqual(redacted.shims[0]?.readiness_report, {});
    assert.deepEqual(redacted.shims[0]?.recent_revisions, []);

    // By default guests receive zero private assets
    assert.deepEqual(redacted.assets, []);

    // When public showcase is explicitly enabled, titles and URLs are still stripped
    const showcase = redactForReadOnlyView({
      runsData,
      shims,
      assets,
      allowPublicShowcaseAssets: true,
    });
    assert.equal(showcase.assets.length, 1);
    assert.equal(showcase.assets[0]?.title, "Typst Preparation output");
    assert.equal(showcase.assets[0]?.download_url, "");
    assert.equal(showcase.assets[0]?.inline_url, "");
    assert.equal(showcase.assets[0]?.watch_url, null);
  });
});

describe("login rate limiter", () => {
  it("locks after 5 failed attempts, clears on success, and expires after lockout", () => {
    resetLoginRateLimiterForTests();
    const key = "127.0.0.1:admin";
    const t0 = 1_700_000_000_000;

    for (let i = 1; i <= 4; i += 1) {
      const r = recordLoginFailure(key, t0 + i * 1000);
      assert.equal(r.locked, false);
      assert.equal(r.remainingAttempts, 5 - i);
      assert.equal(checkLoginRateLimit(key, t0 + i * 1000).allowed, true);
    }

    const fifth = recordLoginFailure(key, t0 + 5000);
    assert.equal(fifth.locked, true);
    assert.equal(checkLoginRateLimit(key, t0 + 6000).allowed, false);

    // After lockout window expires, access is restored
    assert.equal(checkLoginRateLimit(key, t0 + 5000 + LOGIN_LOCKOUT_MS + 10).allowed, true);

    // Clearing failures resets remaining attempts immediately
    recordLoginFailure(key, t0 + 10000);
    clearLoginFailures(key);
    assert.equal(checkLoginRateLimit(key, t0 + 11000).remainingAttempts, 5);
  });
});

function withShareEnv(
  env: { publicShare?: string },
  fn: () => void,
) {
  const prevPublic = process.env.PUBLIC_SHARE_LINKS;
  if (env.publicShare === undefined) delete process.env.PUBLIC_SHARE_LINKS;
  else process.env.PUBLIC_SHARE_LINKS = env.publicShare;
  try {
    fn();
  } finally {
    if (prevPublic === undefined) delete process.env.PUBLIC_SHARE_LINKS;
    else process.env.PUBLIC_SHARE_LINKS = prevPublic;
  }
}

describe("control panel share links", () => {
  it("accepts only safe https URLs without credentials or control characters", () => {
    assert.equal(
      parseSafeHttpsUrl("  https://shim.amplify.app/api/mcp  "),
      "https://shim.amplify.app/api/mcp",
    );
    assert.equal(parseSafeHttpsUrl(undefined), null);
    assert.equal(parseSafeHttpsUrl("   "), null);
    assert.equal(parseSafeHttpsUrl("http://shim.amplify.app/api/mcp"), null);
    assert.equal(parseSafeHttpsUrl("javascript:alert(1)"), null);
    assert.equal(parseSafeHttpsUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(parseSafeHttpsUrl("https://user:pass@example.com/folder"), null);
    assert.equal(parseSafeHttpsUrl("https://example.com/has space"), null);
    assert.equal(parseSafeHttpsUrl("https://example.com/bad\u0000path"), null);
    assert.equal(parseSafeHttpsUrl(`https://example.com/${"a".repeat(2050)}`), null);
  });

  it("exposes MCP share link to viewers only when PUBLIC_SHARE_LINKS=true", () => {
    withShareEnv({ publicShare: undefined }, () => {
      const viewer = getControlPanelShareLinks({ canEdit: false, origin: "https://shim.amplify.app" });
      assert.deepEqual(viewer, {
        visible: false,
        publicEnabled: false,
        mcpEnabled: viewer.mcpEnabled,
        mcpUrl: null,
      });

      const operator = getControlPanelShareLinks({ canEdit: true, origin: "https://shim.amplify.app" });
      assert.deepEqual(operator, {
        visible: true,
        publicEnabled: false,
        mcpEnabled: operator.mcpEnabled,
        mcpUrl: "https://shim.amplify.app/api/mcp",
      });
    });

    withShareEnv({ publicShare: "false" }, () => {
      const viewer = getControlPanelShareLinks({ canEdit: false, origin: "https://shim.amplify.app" });
      assert.equal(viewer.visible, false);
      assert.equal(viewer.mcpUrl, null);
    });

    withShareEnv({ publicShare: "TRUE" }, () => {
      const viewer = getControlPanelShareLinks({ canEdit: false, origin: "https://shim.amplify.app" });
      assert.deepEqual(viewer, {
        visible: true,
        publicEnabled: true,
        mcpEnabled: viewer.mcpEnabled,
        mcpUrl: "https://shim.amplify.app/api/mcp",
      });
    });
  });

  it("reports public share status in workspace checks", () => {
    withShareEnv({ publicShare: "true" }, () => {
      const checks = buildWorkspaceChecks({ includeSetupCommands: false });
      const shareCheck = checks.find((c) => c.label === "Share links & public demo");
      assert.ok(shareCheck);
      assert.equal(shareCheck.ok, true);
      assert.equal(shareCheck.optional, true);
      assert.equal(shareCheck.setupCmd, undefined);
    });

    withShareEnv({ publicShare: "false" }, () => {
      const opChecks = buildWorkspaceChecks({ includeSetupCommands: true });
      const shareCheck = opChecks.find((c) => c.label === "Share links & public demo");
      assert.ok(shareCheck);
      assert.equal(shareCheck.ok, false);
      assert.equal(shareCheck.optional, true);
      assert.ok(shareCheck.setupCmd?.includes("PUBLIC_SHARE_LINKS"));
    });
  });

  it("builds encoded admin AWS Console quick links and CLI shortcuts", () => {
    withEnvVars(
      {
        SHIMSHIMMA_APP_NAME: "shim",
        AMPLIFY_ENVIRONMENT_NAME: "production",
        AWS_REGION: "us-east-1",
        COGNITO_USER_POOL_ID: "us-east-1_tW5c16FNa",
        BUCKET_NAME: "my-shim-bucket",
        LOG_LEVEL: "debug",
      },
      () => {
        assert.equal(
          encodeCloudWatchLogGroup("/aws/amplifygen3/shim/production/runtime-logs.local"),
          "$252Faws$252Famplifygen3$252Fshim$252Fproduction$252Fruntime-logs.local",
        );
        const data = buildAdminCloudConsoleData();
        assert.equal(data.appName, "shim");
        assert.equal(data.environment, "production");
        assert.equal(data.region, "us-east-1");
        assert.equal(data.logLevel, "debug");

        const byId = new Map(data.links.map((l) => [l.id, l.href]));
        assert.ok(byId.get("amplify-app")?.includes("console.aws.amazon.com/amplify"));
        assert.ok(byId.get("cw-runtime")?.includes("$252Fruntime-logs.local"));
        assert.ok(byId.get("cw-access")?.includes("$252Faccess-logs"));
        assert.ok(byId.get("database-logs")?.includes("$252Fdatabase-logs"));
        assert.ok(byId.get("cw-build")?.includes("$252Fbuild"));
        assert.ok(byId.get("cw-waf")?.includes("$252Fwaf"));
        assert.ok(byId.get("cw-insights")?.includes("logs-insights"));
        assert.ok(byId.get("cw-metrics")?.includes("AWS/AmplifyGen3"));
        assert.ok(byId.get("cw-alarms")?.includes("alarmsV2"));
        assert.ok(byId.get("secrets-manager")?.includes("secretsmanager"));
        assert.ok(byId.get("cognito")?.includes("us-east-1_tW5c16FNa"));
        assert.ok(byId.get("s3")?.includes("my-shim-bucket"));
        assert.ok(byId.get("bedrock")?.includes("bedrock"));
        assert.ok(data.cliShortcuts.some((s) => s.command.includes("aws amplifygen3 logs get")));
      },
    );
  });

  it("denies custom shims from declaring auth or operator password secrets", () => {
    const result = validateShimSecretsPolicy([
      "MCP_OAUTH_SECRET",
      "OPERATOR_AUTH_PASSWORD",
      "COGNITO_CLIENT_SECRET",
    ]);
    assert.equal(result.valid, false);
    assert.deepEqual(result.deniedSecrets, [
      "MCP_OAUTH_SECRET",
      "OPERATOR_AUTH_PASSWORD",
      "COGNITO_CLIENT_SECRET",
    ]);
  });

  it("reports runtime OS, CPU, memory, and uptime safely without hostnames or secrets", () => {
    const info = getRuntimeSystemInfo();
    assert.ok(info.osLabel.length > 0);
    assert.ok(info.arch.length > 0);
    assert.ok(info.cpuCores >= 1);
    assert.ok(info.memoryTotalBytes > 0);
    assert.ok(info.memoryAvailableBytes >= 0);
    assert.ok(info.memoryAvailableBytes <= info.memoryTotalBytes);
    assert.ok(info.processRssBytes > 0);
    assert.match(info.nodeVersion, /^v\d+/);
    assert.ok(info.uptimeSec >= 0);
    assert.equal("hostname" in info, false);

    assert.equal(formatMemoryBytes(512 * 1024 * 1024), "512 MB");
    assert.equal(formatMemoryBytes(4 * 1024 * 1024 * 1024), "4.0 GB");
    assert.equal(formatUptime(42), "42s");
    assert.equal(formatUptime(180), "3m");
    assert.equal(formatUptime(3900), "1h 5m");
    assert.equal(formatUptime(90000), "1d 1h");
  });
});
