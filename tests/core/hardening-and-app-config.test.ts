import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { errorResponse } from "@/core/http";
import {
  buildAmplifyVarCommand,
  getAppUserAgent,
  getCognitoCallbackUrl,
  getConfiguredAppOrigin,
  normalizeOrigin,
  resolvePublicOrigin,
  sanitizeHostHeader,
} from "@/core/app-config";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  resetMcpAuthCachesForTests,
  verifyRefreshTokenClientId,
} from "@/mcp/auth";

function withEnv(overrides: Record<string, string | undefined>, fn: () => void) {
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

describe("app-config multi-app portability & origin hardening", () => {
  it("sanitizes Host headers and blocks spoofing payloads", () => {
    assert.equal(sanitizeHostHeader("my-shim.amplify.app"), "my-shim.amplify.app");
    assert.equal(sanitizeHostHeader("localhost:4000"), "localhost:4000");
    assert.equal(sanitizeHostHeader("[::1]:4000"), "[::1]:4000");
    assert.equal(sanitizeHostHeader("good.example.com, evil.example.com"), "good.example.com");
    assert.equal(sanitizeHostHeader("evil.com@good.com"), null);
    assert.equal(sanitizeHostHeader("good.com/path"), null);
    assert.equal(sanitizeHostHeader("good.com\r\nX-Injected: 1"), null);
    assert.equal(sanitizeHostHeader("good.com:99999"), null);
    assert.equal(sanitizeHostHeader("bad host"), null);
    assert.equal(sanitizeHostHeader(""), null);
  });

  it("normalizes origins strictly (https except localhost)", () => {
    assert.equal(normalizeOrigin("https://custom.example.com/"), "https://custom.example.com");
    assert.equal(normalizeOrigin("http://localhost:4000"), "http://localhost:4000");
    assert.equal(normalizeOrigin("http://127.0.0.1:4000/foo"), "http://127.0.0.1:4000");
    assert.equal(normalizeOrigin("http://evil.example.com"), null);
    assert.equal(normalizeOrigin("https://user:pass@example.com"), null);
    assert.equal(normalizeOrigin("https://example.com#frag"), null);
    assert.equal(normalizeOrigin("javascript:alert(1)"), null);
  });

  it("resolves origin precedence: AMPLIFY_APP_ORIGIN > sanitized host > AMPLIFY_APP_NAME", () => {
    withEnv(
      {
        AMPLIFY_APP_ORIGIN: "https://override.example.com/",
        AMPLIFY_APP_NAME: "my-custom-app",
        AMPLIFY_ENVIRONMENT_NAME: "production",
        SHIMSHIMMA_APP_NAME: undefined,
      },
      () => {
        const h = new Headers({ "x-forwarded-host": "other.amplify.app", "x-forwarded-proto": "http" });
        assert.equal(resolvePublicOrigin(h), "https://override.example.com");
      },
    );

    withEnv(
      {
        AMPLIFY_APP_ORIGIN: undefined,
        AMPLIFY_APP_NAME: "my-custom-app",
        AMPLIFY_ENVIRONMENT_NAME: "production",
        SHIMSHIMMA_APP_NAME: undefined,
      },
      () => {
        assert.equal(getConfiguredAppOrigin(), "https://my-custom-app.amplify.app");
        // Non-localhost forces https even if x-forwarded-proto is http
        const h = new Headers({ "x-forwarded-host": "my-custom-app.amplify.app", "x-forwarded-proto": "http" });
        assert.equal(resolvePublicOrigin(h), "https://my-custom-app.amplify.app");
        // Spoofed host falls back to AMPLIFY_APP_NAME
        const spoof = new Headers({ host: "evil.com@shim.amplify.app" });
        assert.equal(resolvePublicOrigin(spoof), "https://my-custom-app.amplify.app");
        // Localhost allows http
        const local = new Headers({ host: "localhost:4000", "x-forwarded-proto": "http" });
        assert.equal(resolvePublicOrigin(local), "http://localhost:4000");
      },
    );
  });

  it("formats Cognito callback URL, User-Agent, and Amplify var commands for custom app names", () => {
    withEnv(
      {
        AMPLIFY_APP_ORIGIN: "https://demo-hub.amplify.app",
        SHIMSHIMMA_APP_NAME: "demo-hub",
        SHIMSHIMMA_BRAND_NAME: "DemoHub",
        AMPLIFY_ENVIRONMENT_NAME: "staging",
      },
      () => {
        assert.equal(
          getCognitoCallbackUrl("https://demo-hub.amplify.app/"),
          "https://demo-hub.amplify.app/api/mcp/oauth/cognito/callback",
        );
        assert.equal(getAppUserAgent("LinkCheck"), "DemoHub-LinkCheck/1.0 (+https://demo-hub.amplify.app)");
        assert.equal(
          buildAmplifyVarCommand("MCP_OAUTH_SECRET", { secret: true }),
          "aws amplifygen3 var set MCP_OAUTH_SECRET --secret -e staging --app demo-hub",
        );
      },
    );
  });

  it("extracts client_id from valid refresh tokens for disabled-client enforcement", () => {
    resetMcpAuthCachesForTests();
    withEnv({ MCP_OAUTH_SECRET: "test-hardening-secret-0123456789abcdef" }, () => {
      const verifier = crypto.randomBytes(32).toString("base64url");
      const challenge = crypto.createHash("sha256").update(verifier, "utf-8").digest("base64url");
      const code = createAuthorizationCode({
        clientId: "cs_cid_test_client",
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        chatClientId: "claude",
      });
      assert.ok(code);
      const exchanged = exchangeAuthorizationCode({
        code,
        clientId: "cs_cid_test_client",
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeVerifier: verifier,
      });
      assert.equal(exchanged.ok, true);
      if (!exchanged.ok) return;
      assert.equal(verifyRefreshTokenClientId(exchanged.tokens.refresh_token), "cs_cid_test_client");
      assert.equal(verifyRefreshTokenClientId(`${exchanged.tokens.refresh_token}x`), null);
      assert.equal(verifyRefreshTokenClientId(exchanged.tokens.access_token), null);
    });
  });
});

describe("HTTP & security header hardening", () => {
  it("sets Cache-Control: no-store and redacts 5xx messages in production", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    try {
      const res = errorResponse(new Error("relation public.secret_table does not exist"));
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = (await res.json()) as { status: string; error: string };
      assert.equal(body.status, "error");
      assert.equal(body.error, "Internal server error");
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
    }
  });

  it("enforces HSTS, conditional Basic Auth, sandboxed ZIP downloads, and artifact ETags", () => {
    const root = process.cwd();
    const mw = fs.readFileSync(path.join(root, "src", "middleware.ts"), "utf-8");
    const zipDl = fs.readFileSync(path.join(root, "src", "app", "api", "shims", "[id]", "download", "route.ts"), "utf-8");
    const zipUp = fs.readFileSync(path.join(root, "src", "app", "api", "shims", "upload", "route.ts"), "utf-8");
    const artDl = fs.readFileSync(path.join(root, "src", "app", "api", "artifacts", "[id]", "download", "route.ts"), "utf-8");
    const health = fs.readFileSync(path.join(root, "src", "app", "health", "route.ts"), "utf-8");

    assert.ok(mw.includes("Strict-Transport-Security"));
    assert.ok(mw.includes("if (isPasswordAuthEnabledEnv())"));
    assert.ok(zipDl.includes('"Content-Security-Policy": "sandbox"'));
    assert.ok(zipDl.includes("isOperatorPasswordAuthEnabled()"));
    assert.ok(zipUp.includes("content-length"));
    assert.ok(zipUp.includes("isOperatorPasswordAuthEnabled()"));
    assert.ok(artDl.includes("if-none-match") && artDl.includes("status: 304"));
    assert.ok(artDl.includes("totalLength <= 0"));
    assert.ok(health.includes('"Cache-Control": "no-store"'));
  });
});
