import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { normalizeClientIdAlias } from "@/core/envelope-normalizer";
import { validateShimSecretsPolicy } from "@/runtime/js-runner";
import {
  MCP_COGNITO_STATE_COOKIE,
  buildWwwAuthenticateHeader,
  createAuthorizationCode,
  createCognitoStateCookieBundle,
  createCognitoStateToken,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  createConsentCsrfToken,
  getCognitoStateCookieName,
  inferMcpChatClientId,
  isAllowedRedirectUri,
  isMcpEnabled,
  isMcpOAuthConfigured,
  registerDynamicClient,
  resetMcpAuthCachesForTests,
  verifyCognitoStateCookieBundle,
  verifyDynamicClientId,
  verifyMcpBearerRequest,
} from "@/mcp/auth";
import { GET as authorizeGet, POST as authorizePost } from "@/app/mcp/oauth/authorize/route";
import { GET as cognitoCallbackGet } from "@/app/mcp/oauth/cognito/callback/route";
import { POST as tokenPost } from "@/app/mcp/oauth/token/route";
import { resetPermissionsCacheForTests } from "@/mcp/permissions-store";
import { type MCP_TOOL_DEFINITIONS, handleMcpJsonRpcMessage } from "@/mcp/server";
import { friendlyClientName } from "@/core/ui-labels";

function withMcpEnv(
  env: { secret?: string; bearer?: string; extraOrigins?: string; opPassword?: string },
  fn: () => void | Promise<void>,
) {
  const prevSecret = process.env.MCP_OAUTH_SECRET;
  const prevBearer = process.env.MCP_BEARER_TOKEN;
  const prevExtra = process.env.MCP_ALLOWED_REDIRECT_ORIGINS;
  const prevOp = process.env.OPERATOR_AUTH_PASSWORD;

  const setOrDel = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };

  setOrDel("MCP_OAUTH_SECRET", env.secret);
  setOrDel("MCP_BEARER_TOKEN", env.bearer);
  setOrDel("MCP_ALLOWED_REDIRECT_ORIGINS", env.extraOrigins);
  setOrDel("OPERATOR_AUTH_PASSWORD", env.opPassword);

  const restore = () => {
    setOrDel("MCP_OAUTH_SECRET", prevSecret);
    setOrDel("MCP_BEARER_TOKEN", prevBearer);
    setOrDel("MCP_ALLOWED_REDIRECT_ORIGINS", prevExtra);
    setOrDel("OPERATOR_AUTH_PASSWORD", prevOp);
  };

  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

describe("mcp oauth 2.1 + pkce", () => {
  it("fails closed when unconfigured and accepts only allowed redirect origins", async () => {
    await withMcpEnv({ secret: undefined, bearer: undefined }, async () => {
      assert.equal(isMcpEnabled(), false);
      assert.equal(isMcpOAuthConfigured(), false);
      assert.equal(
        registerDynamicClient({ redirectUris: ["https://claude.ai/api/mcp/auth_callback"] }).ok,
        false,
      );
      const auth = await verifyMcpBearerRequest(new Request("https://shim.amplify.app/mcp"));
      assert.equal(auth.ok, false);
    });

    // Fail closed when zero allowed redirect origins are configured
    assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback"), false);

    const dbOrigins = [
      "https://claude.ai",
      "https://claude.com",
      "https://chatgpt.com",
      "https://gemini.google.com",
      "https://copilot.microsoft.com",
      "http://localhost",
    ];
    assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback", dbOrigins), true);
    assert.equal(isAllowedRedirectUri("https://claude.com/oauth/cb", dbOrigins), true);
    assert.equal(isAllowedRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect", dbOrigins), true);
    assert.equal(isAllowedRedirectUri("https://gemini.google.com/oauth/callback", dbOrigins), true);
    assert.equal(isAllowedRedirectUri("https://copilot.microsoft.com/oauth/callback", dbOrigins), true);
    assert.equal(isAllowedRedirectUri("http://localhost:3333/callback", dbOrigins), true);
    assert.equal(isAllowedRedirectUri("https://evil.example.com/cb", dbOrigins), false);
    assert.equal(isAllowedRedirectUri("http://claude.ai/cb", dbOrigins), false);
    assert.equal(isAllowedRedirectUri("https://claude.ai/cb#frag", dbOrigins), false);
  });

  it("completes dynamic registration, PKCE S256 code exchange, replay protection, and refresh rotation", async () => {
    resetMcpAuthCachesForTests();
    await withMcpEnv({ secret: "test-mcp-oauth-secret-key-0123456789" }, async () => {
      const reg = registerDynamicClient({
        clientName: "Claude",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        allowedRedirectOrigins: ["https://claude.ai"],
      });
      assert.equal(reg.ok, true);
      if (!reg.ok) return;

      const verifiedClient = verifyDynamicClientId(reg.clientId);
      assert.equal(verifiedClient?.name, "Claude");
      assert.equal(verifyDynamicClientId(`${reg.clientId}x`), null);

      const verifier = crypto.randomBytes(32).toString("base64url");
      const challenge = crypto.createHash("sha256").update(verifier, "utf-8").digest("base64url");

      const code = createAuthorizationCode({
        clientId: reg.clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        chatClientId: "claude-paid",
        scope: "mcp:tools",
      });
      assert.ok(code);

      // Wrong PKCE verifier fails
      const wrong = exchangeAuthorizationCode({
        code,
        clientId: reg.clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeVerifier: "x".repeat(48),
      });
      assert.equal(wrong.ok, false);

      // Correct PKCE verifier succeeds
      const exchanged = exchangeAuthorizationCode({
        code,
        clientId: reg.clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeVerifier: verifier,
      });
      assert.equal(exchanged.ok, true);
      if (!exchanged.ok) return;

      // Single-use replay is rejected
      const replay = exchangeAuthorizationCode({
        code,
        clientId: reg.clientId,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeVerifier: verifier,
      });
      assert.equal(replay.ok, false);

      // Access token authenticates MCP requests as claude-paid
      const bearerReq = new Request("https://shim.amplify.app/mcp", {
        headers: { Authorization: `Bearer ${exchanged.tokens.access_token}` },
      });
      const auth = await verifyMcpBearerRequest(bearerReq);
      assert.equal(auth.ok, true);
      if (auth.ok) {
        assert.equal(auth.clientId, "claude-paid");
        assert.equal(auth.authMethod, "oauth");
      }

      // Refresh token rotates cleanly
      const refreshed = exchangeRefreshToken({
        refreshToken: exchanged.tokens.refresh_token,
        clientId: reg.clientId,
      });
      assert.equal(refreshed.ok, true);
      assert.ok(
        buildWwwAuthenticateHeader("https://shim.amplify.app").includes(
          "/.well-known/oauth-protected-resource/mcp",
        ),
      );
    });
  });

  it("supports static MCP_BEARER_TOKEN and denies MCP secrets in custom shims", async () => {
    await withMcpEnv({ bearer: "static-test-bearer-999" }, async () => {
      assert.equal(isMcpEnabled(), true);
      const ok = await verifyMcpBearerRequest(
        new Request("https://shim.amplify.app/mcp", {
          headers: {
            Authorization: "Bearer static-test-bearer-999",
            "X-ShimShimma-Client-Id": "claude-web",
          },
        }),
      );
      assert.equal(ok.ok, true);
      if (ok.ok) {
        assert.equal(ok.clientId, "claude");
        assert.equal(ok.authMethod, "bearer");
      }
    });

    assert.equal(normalizeClientIdAlias("claude-web"), "claude");
    assert.equal(normalizeClientIdAlias("gemini-fuzzy-ferret"), "gemini-fuzzy-ferret");
    assert.equal(friendlyClientName("claude"), "Claude");
    assert.equal(friendlyClientName("gemini-fuzzy-ferret"), "Gemini · Fuzzy Ferret");

    const policy = validateShimSecretsPolicy(["MCP_OAUTH_SECRET", "MCP_BEARER_TOKEN"]);
    assert.equal(policy.valid, false);
    assert.deepEqual(policy.deniedSecrets, ["MCP_OAUTH_SECRET", "MCP_BEARER_TOKEN"]);
  });

  it("supports Gemini 6-URI DCR with client_secret_post, client_secret_basic /token, and strict OAuth gating", async () => {
    resetMcpAuthCachesForTests();
    resetPermissionsCacheForTests();
    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;
    const fakeQuery = async (sql: string) => {
      if (sql.includes("FROM public.oauth_clients")) return { rows: [] };
      if (sql.includes("FROM public.oauth_settings")) {
        return {
          rows: [
            {
              allowed_redirect_origins: [
                "https://agent.meta.ai",
                "https://claude.ai",
                "https://oauth-redirect.googleusercontent.com",
                "https://oauth-redirect-sandbox.googleusercontent.com",
                "https://oauth-redirect-test.googleusercontent.com",
                "https://quick.aws.com",
              ],
              scopes_supported: ["mcp:tools"],
              access_token_ttl_sec: 86400,
              refresh_token_ttl_sec: 2592000,
            },
          ],
        };
      }
      if (sql.includes("FROM public.oauth_principals")) return { rows: [] };
      if (sql.includes("FROM public.shim_permissions")) return { rows: [] };
      return { rows: [] };
    };
    g.__shimshimmaPgPool = {
      connect: async () => ({ query: fakeQuery, release() {} }),
      query: fakeQuery,
      end: async () => {},
    };
    g.__shimshimmaPgPoolCreatedAt = Date.now();

    try {
      await withMcpEnv({ secret: "test-gemini-oauth-secret-0123456789" }, async () => {
        const geminiOrigins = [
          "https://oauth-redirect.googleusercontent.com",
          "https://oauth-redirect-sandbox.googleusercontent.com",
          "https://oauth-redirect-test.googleusercontent.com",
        ];
        const geminiUris = [
          "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-test",
          "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-test",
          "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test",
          "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-test",
          "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-test",
          "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-test",
        ];

        // 1. client_secret_post registration & verification
        const regPost = registerDynamicClient({
          clientName: "Google",
          redirectUris: geminiUris,
          allowedRedirectOrigins: geminiOrigins,
          tokenEndpointAuthMethod: "client_secret_post",
        });
        assert.equal(regPost.ok, true);
        if (!regPost.ok) return;
        assert.equal(regPost.tokenEndpointAuthMethod, "client_secret_post");
        assert.equal(regPost.clientSecretExpiresAt, 0);
        assert.ok(regPost.clientSecret?.startsWith("cs_sec_"));
        assert.equal(verifyDynamicClientId(regPost.clientId)?.token_endpoint_auth_method, "client_secret_post");

        const verifier = crypto.randomBytes(32).toString("base64url");
        const challenge = crypto.createHash("sha256").update(verifier, "utf-8").digest("base64url");
        const code = createAuthorizationCode({
          clientId: regPost.clientId,
          redirectUri: geminiUris[2]!,
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          chatClientId: "gemini",
        });
        assert.ok(code);

        // Missing or wrong secret fails (code is NOT consumed)
        const noSecret = exchangeAuthorizationCode({
          code,
          clientId: regPost.clientId,
          redirectUri: geminiUris[2]!,
          codeVerifier: verifier,
        });
        assert.equal(noSecret.ok, false);
        if (!noSecret.ok) assert.equal(noSecret.error, "invalid_client");

        const badSecret = exchangeAuthorizationCode({
          code,
          clientId: regPost.clientId,
          clientSecret: "cs_sec_wrong",
          redirectUri: geminiUris[2]!,
          codeVerifier: verifier,
        });
        assert.equal(badSecret.ok, false);
        if (!badSecret.ok) assert.equal(badSecret.error, "invalid_client");

        // Correct secret succeeds
        const okExchange = exchangeAuthorizationCode({
          code,
          clientId: regPost.clientId,
          clientSecret: regPost.clientSecret,
          redirectUri: geminiUris[2]!,
          codeVerifier: verifier,
        });
        assert.equal(okExchange.ok, true);
        if (!okExchange.ok) return;

        // Refresh requires matching secret
        const badRefresh = exchangeRefreshToken({
          refreshToken: okExchange.tokens.refresh_token,
          clientId: regPost.clientId,
          clientSecret: "cs_sec_wrong",
        });
        assert.equal(badRefresh.ok, false);
        if (!badRefresh.ok) assert.equal(badRefresh.error, "invalid_client");

        const okRefresh = exchangeRefreshToken({
          refreshToken: okExchange.tokens.refresh_token,
          clientId: regPost.clientId,
          clientSecret: regPost.clientSecret,
        });
        assert.equal(okRefresh.ok, true);

        // 2. client_secret_basic registration + /mcp/oauth/token Authorization: Basic parsing
        const regBasic = registerDynamicClient({
          clientName: "Google Basic",
          redirectUris: [geminiUris[2]!],
          allowedRedirectOrigins: geminiOrigins,
          tokenEndpointAuthMethod: "client_secret_basic",
        });
        assert.equal(regBasic.ok, true);
        if (!regBasic.ok || !regBasic.clientSecret) return;

        const basicCode = createAuthorizationCode({
          clientId: regBasic.clientId,
          redirectUri: geminiUris[2]!,
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          chatClientId: "gemini",
        });
        assert.ok(basicCode);

        const wrongBasicHeader = `Basic ${Buffer.from(`${encodeURIComponent(regBasic.clientId)}:cs_sec_wrong`).toString("base64")}`;
        const wrongBasicRes = await tokenPost(
          new Request("https://shim.amplify.app/mcp/oauth/token", {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Authorization: wrongBasicHeader,
            },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code: basicCode,
              redirect_uri: geminiUris[2]!,
              code_verifier: verifier,
            }).toString(),
          }),
        );
        assert.equal(wrongBasicRes.status, 401);
        assert.equal(((await wrongBasicRes.json()) as { error?: string }).error, "invalid_client");

        const okBasicHeader = `Basic ${Buffer.from(`${encodeURIComponent(regBasic.clientId)}:${encodeURIComponent(regBasic.clientSecret)}`).toString("base64")}`;
        const okBasicRes = await tokenPost(
          new Request("https://shim.amplify.app/mcp/oauth/token", {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Authorization: okBasicHeader,
            },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code: basicCode,
              redirect_uri: geminiUris[2]!,
              code_verifier: verifier,
            }).toString(),
          }),
        );
        assert.equal(okBasicRes.status, 200);
        assert.ok(((await okBasicRes.json()) as { access_token?: string }).access_token?.startsWith("cs_at_"));

        // 3. Discovery metadata & strict OAuth gate contracts (no anonymous bypass)
        const asRoute = fs.readFileSync(
          path.join(process.cwd(), "src/app/.well-known/oauth-authorization-server/route.ts"),
          "utf8",
        );
        assert.ok(
          asRoute.includes(
            'token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"]',
          ),
        );
        const mcpRoute = fs.readFileSync(
          path.join(process.cwd(), "src/app/mcp/route.ts"),
          "utf8",
        );
        assert.equal(mcpRoute.includes("allow_anonymous"), false);
        assert.ok(mcpRoute.includes("Authentication required. Sign in via OAuth."));
      });
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
      resetPermissionsCacheForTests();
    }
  });
});

describe("mcp streamable http json-rpc server", () => {
  it("handles initialize, notifications, ping, and tools/list", async () => {
    const ctx = { tenantId: "default", clientId: "claude", origin: "https://shim.amplify.app" };

    const init = await handleMcpJsonRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      ctx,
    );
    assert.equal(init.status, 200);
    const initResult = init.body?.result as {
      serverInfo: { name: string; title: string };
      capabilities: { tools?: unknown; prompts?: unknown };
      instructions?: string;
    };
    assert.equal(initResult.serverInfo.name, "shimshimma");
    assert.equal(initResult.serverInfo.title, "Shim Shimma");

    const prmRoute = fs.readFileSync(
      path.join(process.cwd(), "src/app/.well-known/oauth-protected-resource/route.ts"),
      "utf8",
    );
    assert.ok(prmRoute.includes('resource_name: "Shim Shimma"'));
    assert.ok(prmRoute.includes('resource_documentation: "https://shimshimma.github.io/"'));

    const asRoute = fs.readFileSync(
      path.join(process.cwd(), "src/app/.well-known/oauth-authorization-server/route.ts"),
      "utf8",
    );
    assert.ok(asRoute.includes('service_documentation: "https://shimshimma.github.io/"'));
    const asMcpRoute = fs.readFileSync(
      path.join(process.cwd(), "src/app/.well-known/oauth-authorization-server/mcp/route.ts"),
      "utf8",
    );
    assert.ok(asMcpRoute.includes('export { GET, OPTIONS, dynamic } from "../route"'));
    assert.ok(initResult.capabilities.prompts);
    assert.ok(initResult.instructions?.includes("wait_seconds"));
    assert.ok(initResult.instructions?.includes("OAuth"));
    assert.equal(initResult.instructions?.includes("delegate_task"), false);
    assert.equal(initResult.instructions?.includes("list_tasks"), false);

    const promptsList = await handleMcpJsonRpcMessage(
      { jsonrpc: "2.0", id: 11, method: "prompts/list" },
      ctx,
    );
    assert.equal(promptsList.status, 200);
    const promptNames = (
      promptsList.body?.result as { prompts: Array<{ name: string }> }
    ).prompts.map((p) => p.name);
    assert.deepEqual(promptNames, ["shimshimma"]);

    const promptGet = await handleMcpJsonRpcMessage(
      { jsonrpc: "2.0", id: 12, method: "prompts/get", params: { name: "shimshimma" } },
      ctx,
    );
    assert.equal(promptGet.status, 200);
    const messages = (
      promptGet.body?.result as { messages: Array<{ role: string; content: { text: string } }> }
    ).messages;
    assert.equal(messages[0]?.role, "user");
    assert.ok(messages[0]?.content.text.includes("list_tools"));
    assert.ok(messages[0]?.content.text.includes("get_result"));
    assert.equal(messages[0]?.content.text.includes("list_tasks"), false);
    assert.equal(messages[0]?.content.text.includes("get_task"), false);
    assert.equal(messages[0]?.content.text.includes("complete_task"), false);

    const unknownPrompt = await handleMcpJsonRpcMessage(
      { jsonrpc: "2.0", id: 13, method: "prompts/get", params: { name: "missing" } },
      ctx,
    );
    assert.equal((unknownPrompt.body?.error as { code: number }).code, -32602);

    const notif = await handleMcpJsonRpcMessage(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      ctx,
    );
    assert.equal(notif.status, 202);
    assert.equal(notif.body, null);

    const list = await handleMcpJsonRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ctx,
    );
    assert.equal(list.status, 200);
    const toolNames = ((list.body?.result as { tools: typeof MCP_TOOL_DEFINITIONS }).tools).map(
      (t) => t.name,
    );
    assert.deepEqual(toolNames, [
      
      
      
      "list_tools",
      "upload_file",
      "step_run",
      "submit_task",
      
      "get_result",
      "get_shim_format",
      "get_shim_bundle",
      "try_shim_draft",
      "publish_shim",
      "clone_shim",
      "get_shim_history",
      "rollback_shim",
    ]);
  });


});

describe("CloudFront 2KB WAF fix: compact client_id, cookie-bound Cognito state, and client auto-detect", () => {
  const googleUris = [
    "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-2cf2773f7d44306a92575fe5",
    "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-2cf2773f7d44306a92575fe5",
    "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-2cf2773f7d44306a92575fe5",
    "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-2cf2773f7d44306a92575fe5",
    "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-2cf2773f7d44306a92575fe5",
    "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-2cf2773f7d44306a92575fe5",
  ];
  const googleOrigins = [
    "https://oauth-redirect.googleusercontent.com",
    "https://oauth-redirect-sandbox.googleusercontent.com",
    "https://oauth-redirect-test.googleusercontent.com",
  ];

  it("compresses 6 Google redirect URIs into compact cs_cidz_ client_id while supporting legacy cs_cid_", async () => {
    const secret = "test-mcp-oauth-secret-key-0123456789";
    await withMcpEnv({ secret }, () => {
      const reg = registerDynamicClient({
        clientName: "Google",
        redirectUris: googleUris,
        allowedRedirectOrigins: googleOrigins,
        tokenEndpointAuthMethod: "client_secret_post",
      });
      assert.equal(reg.ok, true);
      if (!reg.ok) return;

      assert.ok(reg.clientId.startsWith("cs_cidz_"));
      assert.ok(reg.clientId.length < 400, `expected <400 chars, got ${reg.clientId.length}`);

      const verified = verifyDynamicClientId(reg.clientId);
      assert.ok(verified);
      assert.equal(verified.name, "Gemini");
      assert.deepEqual(verified.redirect_uris, googleUris);
      assert.equal(verified.token_endpoint_auth_method, "client_secret_post");
      assert.equal(verifyDynamicClientId(`${reg.clientId}x`), null);

      // Legacy cs_cid_ client IDs continue to verify seamlessly
      const legacyPayload = Buffer.from(
        JSON.stringify({
          name: "Claude",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          iat: Math.floor(Date.now() / 1000),
        }),
        "utf-8",
      ).toString("base64url");
      const legacySig = crypto
        .createHmac("sha256", secret)
        .update(`cs_cid:${legacyPayload}`)
        .digest("base64url");
      const legacyVerified = verifyDynamicClientId(`cs_cid_${legacyPayload}.${legacySig}`);
      assert.equal(legacyVerified?.name, "Claude");
    });
  });

  it("keeps Cognito callback query string well under CloudFront 2KB limit and enforces cookie binding", async () => {
    const secret = "test-mcp-oauth-secret-key-0123456789";
    await withMcpEnv({ secret }, () => {
      const reg = registerDynamicClient({
        clientName: "Google",
        redirectUris: googleUris,
        allowedRedirectOrigins: googleOrigins,
      });
      assert.equal(reg.ok, true);
      if (!reg.ok) return;

      const bundle = createCognitoStateCookieBundle({
        mcp_client_id: reg.clientId,
        mcp_redirect_uri: googleUris[2]!,
        mcp_state: "AMskz5pL_yzCER68e0er67F0IoOa9q_4VQ__9dK4tTrcB0ChoCx-3O66ZHkDT4aCMaDd0TH0bFTGOqM",
        mcp_code_challenge: "ol5ly6DJ3JcHD42IrpVq8gDlSvXTXj--f836L2d06s0",
        mcp_code_challenge_method: "S256",
        mcp_scope: "mcp:tools",
        chat_client_id: "gemini",
        cog_redirect_uri: "https://shim.amplify.app/mcp/oauth/cognito/callback",
        cog_code_verifier: "verifier-0123456789abcdef0123456789abcdef0123456789",
      });
      assert.ok(bundle);
      assert.ok(bundle.stateNonce.startsWith("cs_cn_"));
      const callbackQs = `code=c6321e2a-e77b-403c-a95a-32989cae02cf&state=${bundle.stateNonce}`;
      assert.ok(Buffer.byteLength(callbackQs, "utf-8") < 150, `callback QS too large: ${callbackQs.length}`);

      const verified = verifyCognitoStateCookieBundle(bundle.stateNonce, bundle.cookieToken);
      assert.equal(verified?.chat_client_id, "gemini");
      assert.equal(verifyCognitoStateCookieBundle(bundle.stateNonce, null), null);
      assert.equal(verifyCognitoStateCookieBundle("cs_cn_wrong_nonce", bundle.cookieToken), null);
      // Cannot bypass cookie binding by sending cookieToken directly as ?state=
      assert.equal(verifyCognitoStateCookieBundle(bundle.cookieToken, null), null);

      // Legacy direct cs_cst_ state without state_nonce_hash still verifies
      const directState = createCognitoStateToken({
        mcp_client_id: reg.clientId,
        mcp_redirect_uri: googleUris[2]!,
        mcp_state: "s1",
        mcp_code_challenge: "ch1",
        mcp_code_challenge_method: "S256",
        mcp_scope: "mcp:tools",
        chat_client_id: "claude",
        cog_redirect_uri: "https://shim.amplify.app/mcp/oauth/cognito/callback",
        cog_code_verifier: "verifier-legacy",
      });
      assert.ok(directState);
      assert.equal(verifyCognitoStateCookieBundle(directState, null)?.chat_client_id, "claude");
    });
  });

  it("auto-detects assistant profile from redirect URI and client name", () => {
    assert.equal(
      inferMcpChatClientId({ redirectUri: "https://oauth-redirect.googleusercontent.com/r/abc", clientName: "Google" }),
      "gemini",
    );
    assert.equal(
      inferMcpChatClientId({ redirectUri: "https://claude.ai/api/mcp/auth_callback" }),
      "claude",
    );
    assert.equal(
      inferMcpChatClientId({ redirectUri: "https://quick.aws.com/callback" }),
      "quick",
    );
    assert.equal(
      inferMcpChatClientId({ redirectUri: "https://agent.meta.ai/callback" }),
      "meta",
    );
    assert.equal(
      inferMcpChatClientId({ redirectUri: "https://chatgpt.com/connector/oauth" }),
      "chatgpt",
    );
    assert.equal(
      inferMcpChatClientId({ redirectUri: "https://evil-google.com/cb", clientName: "Claude" }),
      "claude",
    );
    assert.equal(
      inferMcpChatClientId({ redirectUri: "http://127.0.0.1:8787/cb", clientName: "Claude" }),
      "claude",
    );
  });

  it("hides manual assistant input on Cognito authorize screen and sets cookie-bound short state on POST", async () => {
    const prevPoolId = process.env.COGNITO_USER_POOL_ID;
    const prevCid = process.env.COGNITO_CLIENT_ID;
    const prevDomain = process.env.COGNITO_DOMAIN;
    const prevRegion = process.env.COGNITO_REGION;
    const prevDbPool = (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool;
    const prevCreated = (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt;

    resetPermissionsCacheForTests();
    (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt = Date.now();
    (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool = {
      query: async (sql: string) => {
        if (sql.includes("FROM public.oauth_settings")) {
          return {
            rows: [
              {
                allowed_redirect_origins: googleOrigins,
                scopes_supported: ["mcp:tools"],
                access_token_ttl_sec: 86400,
                refresh_token_ttl_sec: 2592000,
                updated_by: "system",
                updated_at: new Date().toISOString(),
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    process.env.COGNITO_USER_POOL_ID = "us-east-1_TestPool123";
    process.env.COGNITO_CLIENT_ID = "test-cognito-client-id";
    process.env.COGNITO_DOMAIN = "test-pool.auth.us-east-1.amazoncognito.com";
    process.env.COGNITO_REGION = "us-east-1";

    try {
      await withMcpEnv({ secret: "test-mcp-oauth-secret-key-0123456789" }, async () => {
        const reg = registerDynamicClient({
          clientName: "Google",
          redirectUris: googleUris,
          allowedRedirectOrigins: googleOrigins,
          tokenEndpointAuthMethod: "client_secret_post",
        });
        assert.equal(reg.ok, true);
        if (!reg.ok) return;

        const challenge = crypto.createHash("sha256").update("v".repeat(48)).digest("base64url");
        const authUrl = new URL("https://shim.amplify.app/mcp/oauth/authorize");
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", reg.clientId);
        authUrl.searchParams.set("redirect_uri", googleUris[2]!);
        authUrl.searchParams.set("scope", "mcp:tools");
        authUrl.searchParams.set("code_challenge", challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("state", "google-state-xyz");

        const getRes = await authorizeGet(new Request(authUrl.toString()));
        assert.equal(getRes.status, 200);
        const cspHeader = getRes.headers.get("content-security-policy") ?? "";
        assert.ok(
          cspHeader.includes("form-action 'self' https://test-pool.auth.us-east-1.amazoncognito.com"),
          `expected Cognito origin in CSP form-action, got: ${cspHeader}`,
        );
        const html = await getRes.text();
        assert.ok(html.includes(`<input type="hidden" name="chat_client_id" value="gemini-${reg.alias}" />`));
        assert.equal(html.includes(`<input name="chat_client_id"`), false);
        assert.ok(html.includes("Connect Gemini"));
        assert.equal(html.includes("Connect Google"), false);
        assert.ok(html.includes("Gemini"));

        const csrfMatch = html.match(/name="csrf"\s+value="([^"]+)"/);
        assert.ok(csrfMatch?.[1]);

        const form = new URLSearchParams();
        form.set("step", "authorize");
        form.set("decision", "allow");
        form.set("client_id", reg.clientId);
        form.set("redirect_uri", googleUris[2]!);
        form.set("state", "google-state-xyz");
        form.set("code_challenge", challenge);
        form.set("code_challenge_method", "S256");
        form.set("scope", "mcp:tools");
        form.set("csrf", csrfMatch[1]);
        form.set("chat_client_id", "gemini");

        const postRes = await authorizePost(
          new Request("https://shim.amplify.app/mcp/oauth/authorize", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: form.toString(),
          }),
        );
        assert.equal(postRes.status, 302);
        const location = postRes.headers.get("location") ?? "";
        const cognitoUrl = new URL(location);
        const cogState = cognitoUrl.searchParams.get("state") ?? "";
        assert.ok(cogState.startsWith("cs_cn_"));
        assert.ok(cogState.length < 64, `state too long: ${cogState.length}`);

        const setCookie = postRes.headers.get("set-cookie") ?? "";
        const perStateCookieName = getCognitoStateCookieName(cogState);
        assert.notEqual(perStateCookieName, MCP_COGNITO_STATE_COOKIE);
        assert.ok(setCookie.includes(`${perStateCookieName}=`));
        assert.ok(setCookie.includes(`${MCP_COGNITO_STATE_COOKIE}=`));
        assert.match(setCookie, /HttpOnly/i);
        assert.match(setCookie, /SameSite=Lax/i);
        assert.ok(setCookie.includes("Path=/mcp/oauth/cognito/callback"));

        // Invalid state on callback clears cookie cleanly
        const badCb = await cognitoCallbackGet(
          new Request("https://shim.amplify.app/mcp/oauth/cognito/callback?code=abc&state=cs_cn_invalid"),
        );
        assert.equal(badCb.status, 400);
        const clearCookie = badCb.headers.get("set-cookie") ?? "";
        assert.ok(clearCookie.includes(`${MCP_COGNITO_STATE_COOKIE}=;`));
        assert.match(clearCookie, /Max-Age=0/i);
      });
    } finally {
      resetPermissionsCacheForTests();
      (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool = prevDbPool;
      (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevPoolId === undefined) delete process.env.COGNITO_USER_POOL_ID;
      else process.env.COGNITO_USER_POOL_ID = prevPoolId;
      if (prevCid === undefined) delete process.env.COGNITO_CLIENT_ID;
      else process.env.COGNITO_CLIENT_ID = prevCid;
      if (prevDomain === undefined) delete process.env.COGNITO_DOMAIN;
      else process.env.COGNITO_DOMAIN = prevDomain;
      if (prevRegion === undefined) delete process.env.COGNITO_REGION;
      else process.env.COGNITO_REGION = prevRegion;
    }
  });

  it("isolates concurrent Cognito /authorize popups with per-attempt state cookies", async () => {
    const prevPoolId = process.env.COGNITO_USER_POOL_ID;
    const prevCid = process.env.COGNITO_CLIENT_ID;
    const prevDomain = process.env.COGNITO_DOMAIN;
    const prevRegion = process.env.COGNITO_REGION;
    const prevDbPool = (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool;
    const prevCreated = (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt;

    resetPermissionsCacheForTests();
    (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt = Date.now();
    (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool = {
      query: async (sql: string) => {
        if (sql.includes("FROM public.oauth_settings")) {
          return {
            rows: [
              {
                allowed_redirect_origins: googleOrigins,
                scopes_supported: ["mcp:tools"],
                access_token_ttl_sec: 86400,
                refresh_token_ttl_sec: 2592000,
                updated_by: "system",
                updated_at: new Date().toISOString(),
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    process.env.COGNITO_USER_POOL_ID = "us-east-1_TestPoolConcurrent";
    process.env.COGNITO_CLIENT_ID = "test-cognito-client-concurrent";
    process.env.COGNITO_DOMAIN = "test-concurrent.auth.us-east-1.amazoncognito.com";
    process.env.COGNITO_REGION = "us-east-1";

    try {
      await withMcpEnv({ secret: "test-mcp-oauth-secret-concurrent-0123456789" }, async () => {
        const reg = registerDynamicClient({
          clientName: "Gemini",
          redirectUris: googleUris,
          allowedRedirectOrigins: googleOrigins,
          tokenEndpointAuthMethod: "client_secret_post",
        });
        assert.equal(reg.ok, true);
        if (!reg.ok) return;

        const challenge = crypto.createHash("sha256").update("v".repeat(48)).digest("base64url");
        const csrf = createConsentCsrfToken() ?? "";
        assert.ok(csrf);

        const buildForm = (mcpState: string) => {
          const form = new URLSearchParams();
          form.set("step", "authorize");
          form.set("decision", "allow");
          form.set("client_id", reg.clientId);
          form.set("redirect_uri", googleUris[2]!);
          form.set("state", mcpState);
          form.set("code_challenge", challenge);
          form.set("code_challenge_method", "S256");
          form.set("scope", "mcp:tools");
          form.set("csrf", csrf);
          form.set("chat_client_id", "gemini");
          return form.toString();
        };

        const post1 = await authorizePost(
          new Request("https://shim.amplify.app/mcp/oauth/authorize", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: buildForm("state-1"),
          }),
        );
        const post2 = await authorizePost(
          new Request("https://shim.amplify.app/mcp/oauth/authorize", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: buildForm("state-2"),
          }),
        );
        assert.equal(post1.status, 302);
        assert.equal(post2.status, 302);

        const state1 = new URL(post1.headers.get("location") ?? "").searchParams.get("state") ?? "";
        const state2 = new URL(post2.headers.get("location") ?? "").searchParams.get("state") ?? "";
        assert.notEqual(state1, state2);

        const name1 = getCognitoStateCookieName(state1);
        const name2 = getCognitoStateCookieName(state2);
        assert.notEqual(name1, name2);

        const extractSetCookieValue = (res: Response, cookieName: string) => {
          const raw = res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
          for (const entry of raw) {
            const pair = entry.split(";")[0]?.trim() ?? "";
            if (pair.startsWith(`${cookieName}=`)) {
              return pair.slice(cookieName.length + 1);
            }
          }
          return "";
        };

        const cookie1 = extractSetCookieValue(post1, name1);
        const legacyCookie2 = extractSetCookieValue(post2, MCP_COGNITO_STATE_COOKIE);
        assert.ok(cookie1);
        assert.ok(legacyCookie2);

        // Callback for attempt #1 arrives AFTER attempt #2 overwrote the legacy cookie.
        // Using error=access_denied skips remote Cognito token exchange while proving state #1 passed verification.
        const cb1 = await cognitoCallbackGet(
          new Request(
            `https://shim.amplify.app/mcp/oauth/cognito/callback?state=${encodeURIComponent(state1)}&error=access_denied&error_description=cancelled`,
            {
              headers: {
                Cookie: `${name1}=${cookie1}; ${MCP_COGNITO_STATE_COOKIE}=${legacyCookie2}`,
              },
            },
          ),
        );
        assert.equal(cb1.status, 302);
        const cb1Loc = new URL(cb1.headers.get("location") ?? "");
        assert.equal(cb1Loc.origin, new URL(googleUris[2]!).origin);
        assert.equal(cb1Loc.searchParams.get("state"), "state-1");
        assert.equal(cb1Loc.searchParams.get("error"), "access_denied");

        const clearedCookies = cb1.headers.getSetCookie?.() ?? [cb1.headers.get("set-cookie") ?? ""];
        const joinedCleared = clearedCookies.join("\n");
        assert.ok(joinedCleared.includes(`${MCP_COGNITO_STATE_COOKIE}=;`));
        assert.ok(joinedCleared.includes(`${name1}=;`));
      });
    } finally {
      resetPermissionsCacheForTests();
      (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool = prevDbPool;
      (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevPoolId === undefined) delete process.env.COGNITO_USER_POOL_ID;
      else process.env.COGNITO_USER_POOL_ID = prevPoolId;
      if (prevCid === undefined) delete process.env.COGNITO_CLIENT_ID;
      else process.env.COGNITO_CLIENT_ID = prevCid;
      if (prevDomain === undefined) delete process.env.COGNITO_DOMAIN;
      else process.env.COGNITO_DOMAIN = prevDomain;
      if (prevRegion === undefined) delete process.env.COGNITO_REGION;
      else process.env.COGNITO_REGION = prevRegion;
    }
  });
});

describe("client aliases & exclusive single-worker task claiming", () => {
  it("generates and honors two-word aliases in DCR and distinguishes two Gemini registrations on /authorize", async () => {
    const prevPoolId = process.env.COGNITO_USER_POOL_ID;
    const prevCid = process.env.COGNITO_CLIENT_ID;
    const prevDomain = process.env.COGNITO_DOMAIN;
    const prevRegion = process.env.COGNITO_REGION;
    const prevDbPool = (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool;
    const prevCreated = (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt;

    resetPermissionsCacheForTests();
    const geminiOrigins = ["https://oauth-redirect.googleusercontent.com"];
    const geminiUri = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-alias";

    (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt = Date.now();
    (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool = {
      query: async (sql: string) => {
        if (sql.includes("FROM public.oauth_settings")) {
          return {
            rows: [
              {
                allowed_redirect_origins: geminiOrigins,
                scopes_supported: ["mcp:tools"],
                access_token_ttl_sec: 86400,
                refresh_token_ttl_sec: 2592000,
                updated_by: "system",
                updated_at: new Date().toISOString(),
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    process.env.COGNITO_USER_POOL_ID = "us-east-1_TestPoolAlias";
    process.env.COGNITO_CLIENT_ID = "test-cognito-client-alias";
    process.env.COGNITO_DOMAIN = "test-alias.auth.us-east-1.amazoncognito.com";
    process.env.COGNITO_REGION = "us-east-1";

    try {
      await withMcpEnv({ secret: "test-mcp-oauth-secret-alias-0123456789" }, async () => {
        const regAuto = registerDynamicClient({
          clientName: "Gemini",
          redirectUris: [geminiUri],
          allowedRedirectOrigins: geminiOrigins,
        });
        assert.equal(regAuto.ok, true);
        if (!regAuto.ok) return;
        assert.match(regAuto.alias, /^[a-z]+-[a-z]+$/);
        const verifiedAuto = verifyDynamicClientId(regAuto.clientId);
        assert.equal(verifiedAuto?.alias, regAuto.alias);

        const regExplicit = registerDynamicClient({
          clientName: "Gemini",
          alias: "Fuzzy Ferret",
          redirectUris: [geminiUri],
          allowedRedirectOrigins: geminiOrigins,
        });
        assert.equal(regExplicit.ok, true);
        if (!regExplicit.ok) return;
        assert.equal(regExplicit.alias, "fuzzy-ferret");
        const verifiedExplicit = verifyDynamicClientId(regExplicit.clientId);
        assert.equal(verifiedExplicit?.alias, "fuzzy-ferret");

        const challenge = crypto.createHash("sha256").update("v".repeat(48)).digest("base64url");
        const makeAuthUrl = (cid: string) => {
          const u = new URL("https://shim.amplify.app/mcp/oauth/authorize");
          u.searchParams.set("response_type", "code");
          u.searchParams.set("client_id", cid);
          u.searchParams.set("redirect_uri", geminiUri);
          u.searchParams.set("scope", "mcp:tools");
          u.searchParams.set("code_challenge", challenge);
          u.searchParams.set("code_challenge_method", "S256");
          u.searchParams.set("state", "alias-state");
          return u.toString();
        };

        const htmlAuto = await (await authorizeGet(new Request(makeAuthUrl(regAuto.clientId)))).text();
        const htmlExplicit = await (await authorizeGet(new Request(makeAuthUrl(regExplicit.clientId)))).text();
        assert.ok(htmlAuto.includes(`value="gemini-${regAuto.alias}"`));
        assert.ok(htmlExplicit.includes(`value="gemini-fuzzy-ferret"`));
        assert.ok(htmlExplicit.includes("Gemini · Fuzzy Ferret"));
      });
    } finally {
      resetPermissionsCacheForTests();
      (globalThis as { __shimshimmaPgPool?: unknown }).__shimshimmaPgPool = prevDbPool;
      (globalThis as { __shimshimmaPgPoolCreatedAt?: number }).__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevPoolId === undefined) delete process.env.COGNITO_USER_POOL_ID;
      else process.env.COGNITO_USER_POOL_ID = prevPoolId;
      if (prevCid === undefined) delete process.env.COGNITO_CLIENT_ID;
      else process.env.COGNITO_CLIENT_ID = prevCid;
      if (prevDomain === undefined) delete process.env.COGNITO_DOMAIN;
      else process.env.COGNITO_DOMAIN = prevDomain;
      if (prevRegion === undefined) delete process.env.COGNITO_REGION;
      else process.env.COGNITO_REGION = prevRegion;
    }
  });

});
