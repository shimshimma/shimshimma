import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { executeAiStudioQuery, resetAiStudioStateForTests } from "@/aistudio/store";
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
          "/.well-known/oauth-protected-resource",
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

  it("supports Gemini 6-URI DCR with client_secret_post, client_secret_basic /token, and anonymous shim gating", async () => {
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

        // 3. Discovery metadata & anonymous probe gate contracts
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
        assert.ok(mcpRoute.includes("snapshot.shimPermissions.some((s) => s.allow_anonymous)"));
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
    assert.ok(initResult.capabilities.prompts);
    assert.ok(initResult.instructions?.includes("list_tasks"));
    assert.ok(initResult.instructions?.includes("passthrough"));
    assert.ok(initResult.instructions?.includes("wait_seconds"));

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
    assert.ok(messages[0]?.content.text.includes("list_tasks"));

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
      "list_tasks",
      "down",
      "get_task",
      "list_tools",
      "upload_file",
      "step_run",
      "submit_task",
      "complete_task",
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

  it("round-trips list_tasks, get_task, cross-client guard, complete_task, submit_task (held), and get_result", async () => {
    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;

    const jobs = new Map<string, Record<string, unknown>>([
      [
        "job_mcp_1",
        {
          job_id: "job_mcp_1",
          parent_job_id: null,
          tenant_id: "default",
          namespace: "demo",
          client_id: "gemini",
          target_client_id: "claude",
          shim_version_id: "delegate@1.0.0",
          task_name: "delegate_task",
          state: "delegated",
          delegation_token: "dtok_secret_test",
          input_json: {
            inputs: [
              { name: "action_type", value: "prompt" },
              { name: "prompt", value: "Summarize the release notes." },
            ],
          },
          result_json: { summary: "Delegated to claude", action_type: "prompt" },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      [
        "job_audio_1",
        {
          job_id: "job_audio_1",
          parent_job_id: null,
          tenant_id: "default",
          namespace: "demo",
          client_id: "claude",
          target_client_id: null,
          shim_version_id: "polly@1.0.0",
          task_name: "synthesize",
          state: "succeeded",
          input_json: { inputs: [] },
          result_json: { summary: "Polly MP3 ready", artifact_id: "art_audio_test" },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      ...["image", "video"].map((kind) => [
        `job_${kind}_1`,
        {
          job_id: `job_${kind}_1`,
          parent_job_id: null,
          tenant_id: "default",
          namespace: "demo",
          client_id: "claude",
          target_client_id: null,
          shim_version_id: kind === "image" ? "cloudflare-ai@1.0.0" : "claymation@1.0.0",
          task_name: kind === "image" ? "run_model" : "render_model",
          state: "succeeded",
          input_json: { inputs: [] },
          result_json: { summary: `${kind} ready`, artifact_id: `art_${kind}_test` },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ] as [string, Record<string, unknown>]),
    ]);

    const fakeQuery = async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM public.idempotency_responses")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO public.idempotency_responses")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO public.client_profiles")) {
        return { rows: [] };
      }
      if (sql.includes("FROM public.client_profiles")) {
        return { rows: [] };
      }
      if (sql.includes("FROM public.jobs") && sql.includes("target_client_id = $2") && sql.includes("state = 'delegated'")) {
        const cid = params?.[1];
        const rows = Array.from(jobs.values()).filter(
          (j) => j.target_client_id === cid && j.state === "delegated",
        );
        return { rows };
      }
      if (sql.includes("FROM public.jobs") && sql.includes("runtime = 'client_shim'")) {
        return { rows: [] };
      }
      if (sql.includes("FROM public.jobs") && sql.includes("job_id = $")) {
        const jobId = typeof params?.[0] === "string" && params[0].startsWith("job_") ? params[0] : params?.[1];
        const row = typeof jobId === "string" ? jobs.get(jobId) : undefined;
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("UPDATE public.jobs") && sql.includes("SET state = $2")) {
        const jobId = params?.[0];
        const state = params?.[1];
        const resultRaw = params?.[3];
        const row = typeof jobId === "string" ? jobs.get(jobId) : undefined;
        if (row && typeof state === "string") {
          row.state = state;
          if (typeof resultRaw === "string") {
            row.result_json = JSON.parse(resultRaw) as Record<string, unknown>;
          }
        }
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO public.artifacts") || sql.includes("INSERT INTO public.artifact_blobs")) {
        return { rows: [] };
      }
      if (sql.includes("JOIN public.artifact_blobs")) {
        const artifactId = params?.[0];
        if (artifactId === "art_image_test") return { rows: [{ mime_type: "image/png", byte_size: "5", data_base64: "iVBORw==" }] };
        if (artifactId === "art_video_test") return { rows: [{ mime_type: "video/mp4", byte_size: "5", data_base64: "AAAAAA==" }] };
        return { rows: [{ mime_type: "audio/mpeg", byte_size: "5", data_base64: "SUQzAA==" }] };
      }
      if (sql.includes("FROM public.artifacts")) {
        const artifactJobs: Record<string, { artifact_id: string; mime_type: string }> = {
          job_audio_1: { artifact_id: "art_audio_test", mime_type: "audio/mpeg" },
          job_image_1: { artifact_id: "art_image_test", mime_type: "image/png" },
          job_video_1: { artifact_id: "art_video_test", mime_type: "video/mp4" },
        };
        const media = typeof params?.[1] === "string" ? artifactJobs[params[1]] : undefined;
        if (media) {
          return {
            rows: [{ ...media, byte_size: "5" }],
          };
        }
        return {
          rows: [
            {
              artifact_id: "art_01MCPTEST",
              mime_type: "text/plain",
              byte_size: "12",
            },
          ],
        };
      }
      if (sql.includes("SELECT version FROM public.shim_versions")) {
        return { rows: [{ version: "1.0.0" }] };
      }
      if (sql.includes("FROM public.shim_versions") && sql.includes("status = 'published'")) {
        return {
          rows: [
            {
              shim_version_id: "polly@1.0.0",
              shim_name: "polly",
              ai_policy: "hosted_api",
              readiness_status: "ready",
              manifest_json: {
                runtime: "aws_bridge",
                ai_policy: "hosted_api",
                cost_class: "low",
                approval_rule: "operator_required",
                tasks: [],
              },
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO public.jobs")) {
        const jobId = String(params?.[0] ?? "job_held");
        jobs.set(jobId, {
          job_id: jobId,
          client_id: String(params?.[5] ?? "claude"),
          target_client_id: null,
          shim_version_id: String(params?.[7] ?? "polly@1.0.0"),
          task_name: String(params?.[8] ?? "synthesize"),
          state: "held",
          result_json: { summary: "Held pending operator approval" },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        return { rows: [] };
      }
      return { rows: [] };
    };

    g.__shimshimmaPgPool = {
      connect: async () => ({ query: fakeQuery, release() {} }),
      query: fakeQuery,
      end: async () => {},
    };
    g.__shimshimmaPgPoolCreatedAt = Date.now();

    try {
      const ctx = { tenantId: "default", clientId: "claude", origin: "https://shim.amplify.app" };

      // 1. list_tasks finds pending delegation for claude
      const listRes = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } },
        ctx,
      );
      const listText = ((listRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}";
      const listPayload = JSON.parse(listText) as { pending_count: number; pending_tasks: Array<{ job_id: string }> };
      assert.equal(listPayload.pending_count, 1);
      assert.equal(listPayload.pending_tasks[0]?.job_id, "job_mcp_1");

      // 1b. `down` shortcut returns the identical dispatch mailbox payload
      const downRes = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "down", arguments: {} } },
        ctx,
      );
      const downText = ((downRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}";
      const downPayload = JSON.parse(downText) as { pending_count: number; pending_tasks: Array<{ job_id: string }> };
      assert.equal(downPayload.pending_count, listPayload.pending_count);
      assert.deepEqual(downPayload.pending_tasks, listPayload.pending_tasks);

      // 2. get_task returns full prompt without leaking delegation_token
      const getRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_task", arguments: { job_id: "job_mcp_1" } },
        },
        ctx,
      );
      const getText = ((getRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}";
      assert.equal(getText.includes("dtok_secret_test"), false);
      assert.ok(getText.includes("Summarize the release notes."));

      // 3. Cross-client completion is blocked
      const wrongClient = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "complete_task", arguments: { job_id: "job_mcp_1", summary: "hijack" } },
        },
        { ...ctx, clientId: "other" },
      );
      assert.equal((wrongClient.body?.result as { isError: boolean }).isError, true);

      // 4. Assigned client completes task cleanly
      const doneRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "complete_task",
            arguments: { job_id: "job_mcp_1", summary: "All set", output: "Short summary" },
          },
        },
        ctx,
      );
      assert.equal((doneRes.body?.result as { isError: boolean }).isError, false);
      assert.equal(jobs.get("job_mcp_1")?.state, "succeeded");

      // 5. submit_task preserves operator_required approval rules (held!)
      const heldRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "submit_task",
            arguments: { shim: "polly", task: "synthesize", inputs: { script: "Hi" } },
          },
        },
        ctx,
      );
      const heldText = ((heldRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}";
      const heldPayload = JSON.parse(heldText) as { job_id: string; state: string };
      assert.equal(heldPayload.state, "held");

      // 6. get_result returns job state and absolute download link
      const resultRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "get_result", arguments: { job_id: "job_mcp_1" } },
        },
        ctx,
      );
      const resultText = ((resultRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}";
      const resultPayload = JSON.parse(resultText) as { state: string; download_url?: string };
      assert.equal(resultPayload.state, "succeeded");
      assert.ok(resultPayload.download_url?.startsWith("https://shim.amplify.app/api/artifacts/art_01MCPTEST/download"));

      const audioRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 61,
          method: "tools/call",
          params: { name: "get_result", arguments: { job_id: "job_audio_1" } },
        },
        ctx,
      );
      const audioContent = (audioRes.body?.result as { content: Array<Record<string, unknown>> }).content;
      assert.equal(audioContent[1]?.type, "audio");
      assert.equal(audioContent[1]?.mimeType, "audio/mpeg");
      assert.equal(audioContent[1]?.data, "SUQzAA==");

      for (const kind of ["image", "video"] as const) {
        const mediaRes = await handleMcpJsonRpcMessage(
          {
            jsonrpc: "2.0",
            id: 62,
            method: "tools/call",
            params: { name: "get_result", arguments: { job_id: `job_${kind}_1` } },
          },
          ctx,
        );
        const mediaContent = (mediaRes.body?.result as { content: Array<Record<string, unknown>> }).content;
        if (kind === "image") {
          assert.equal(mediaContent[1]?.type, "image");
          assert.equal(mediaContent[1]?.mimeType, "image/png");
        } else {
          assert.equal(mediaContent[1]?.type, "resource");
          assert.equal((mediaContent[1]?.resource as Record<string, unknown>).mimeType, "video/mp4");
        }
      }

      // 7. upload_file inline stores artifact and returns artifact_id + download_url
      const uploadRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "upload_file",
            arguments: {
              filename: "package-lock.json",
              content: '{"lockfileVersion":3,"packages":{}}',
            },
          },
        },
        ctx,
      );
      const uploadText = ((uploadRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}";
      const uploadPayload = JSON.parse(uploadText) as { artifact_id?: string; download_url?: string };
      assert.ok(uploadPayload.artifact_id?.startsWith("art_"));
      assert.ok(uploadPayload.download_url?.includes("/api/artifacts/art_"));

      // 8. list_tools includes pace and estimated_duration
      const toolsListRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "list_tools", arguments: {} },
        },
        ctx,
      );
      assert.equal((toolsListRes.body?.result as { isError: boolean }).isError, false);
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
    }
  });

  it("registers S3-backed media artifacts on complete_task (explicit s3_key, outputs[], and plain-text auto-extract)", async () => {
    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;
    const prevBucket = process.env.BUCKET_NAME;
    const prevRegion = process.env.BUCKET_REGION;
    const prevAk = process.env.AWS_ACCESS_KEY_ID;
    const prevSk = process.env.AWS_SECRET_ACCESS_KEY;
    const origSend = S3Client.prototype.send;

    process.env.BUCKET_NAME = "test-media-bucket";
    process.env.BUCKET_REGION = "us-east-1";
    process.env.AWS_ACCESS_KEY_ID = "test";
    process.env.AWS_SECRET_ACCESS_KEY = "test";

    const s3Key = "uploads/demo/muse/upl_01MB2JZ3GNQ2Q2H349GQ88P90K/shiny-happy-couple-kiss-final.mp4";
    const s3SendMock = async (command: { constructor?: { name?: string }; input?: Record<string, unknown> }) => {
      if (command?.constructor?.name === "HeadObjectCommand") {
        if (command.input?.Key === s3Key) {
          return {
            ContentLength: 12408354,
            ContentType: "video/mp4",
            ETag: '"etag-video-123"',
          };
        }
        throw new Error("NotFound");
      }
      return {};
    };
    S3Client.prototype.send = s3SendMock as typeof S3Client.prototype.send;

    const insertedArtifacts: Array<Record<string, unknown>> = [];
    const insertedBlobs: Array<Record<string, unknown>> = [];
    const jobs = new Map<string, Record<string, unknown>>();
    const seedJob = (id: string) => {
      jobs.set(id, {
        job_id: id,
        parent_job_id: null,
        tenant_id: "default",
        namespace: "demo",
        client_id: "gemini",
        target_client_id: "muse",
        shim_version_id: "delegate@1.0.0",
        task_name: "delegate_task",
        state: "delegated",
        delegation_token: `dtok_${id}`,
        input_json: { inputs: [] },
        result_json: {},
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    };
    seedJob("job_s3_top");
    seedJob("job_s3_out");
    seedJob("job_s3_auto");

    const fakeQuery = async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM public.idempotency_responses")) return { rows: [] };
      if (sql.includes("INSERT INTO public.idempotency_responses")) return { rows: [] };
      if (sql.includes("FROM public.jobs") && sql.includes("job_id = $")) {
        const jobId = typeof params?.[0] === "string" && params[0].startsWith("job_") ? params[0] : params?.[1];
        const row = typeof jobId === "string" ? jobs.get(jobId) : undefined;
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("UPDATE public.jobs") && sql.includes("SET state = $2")) {
        const row = typeof params?.[0] === "string" ? jobs.get(params[0]) : undefined;
        if (row && typeof params?.[1] === "string") {
          row.state = params[1];
          if (typeof params?.[3] === "string") {
            row.result_json = JSON.parse(params[3]) as Record<string, unknown>;
          }
        }
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO public.artifacts")) {
        insertedArtifacts.push({
          artifact_id: params?.[0],
          s3_key: params?.[4],
          s3_backup_key: params?.[5],
          mime_type: params?.[6],
          byte_size: params?.[7],
          source_job_id: params?.[9],
        });
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO public.artifact_blobs")) {
        insertedBlobs.push({ artifact_id: params?.[0] });
        return { rows: [] };
      }
      return { rows: [] };
    };

    g.__shimshimmaPgPool = {
      connect: async () => ({ query: fakeQuery, release() {} }),
      query: fakeQuery,
      end: async () => {},
    };
    g.__shimshimmaPgPoolCreatedAt = Date.now();

    try {
      const ctx = { tenantId: "default", clientId: "muse", origin: "https://shim.amplify.app" };

      // 1. Top-level s3_key
      const topRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "complete_task",
            arguments: { job_id: "job_s3_top", summary: "Video done", s3_key: s3Key },
          },
        },
        ctx,
      );
      const topPayload = JSON.parse(
        ((topRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
      ) as { artifacts?: Array<{ mime_type: string; byte_size: number; s3_download_url?: string }> };
      assert.equal(topPayload.artifacts?.[0]?.mime_type, "video/mp4");
      assert.equal(topPayload.artifacts?.[0]?.byte_size, 12408354);
      assert.ok(topPayload.artifacts?.[0]?.s3_download_url?.includes("X-Amz-Signature="));

      // 2. Structured outputs[{ mode: "s3_key", s3_key }]
      const outRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "complete_task",
            arguments: {
              job_id: "job_s3_out",
              summary: "Video done",
              outputs: [{ mode: "s3_key", s3_key: s3Key }],
            },
          },
        },
        ctx,
      );
      assert.equal((outRes.body?.result as { isError: boolean }).isError, false);

      // 3. Auto-extraction from plain-text output mentioning S3 key
      const autoRes = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "complete_task",
            arguments: {
              job_id: "job_s3_auto",
              summary: "Video ready",
              output: `Video: shiny-happy-couple-kiss-final.mp4 (10.0s, 1280x720, with audio). S3 key: ${s3Key}.`,
            },
          },
        },
        ctx,
      );
      assert.equal((autoRes.body?.result as { isError: boolean }).isError, false);
      const autoJobResult = jobs.get("job_s3_auto")?.result_json as {
        artifact_id?: string;
        outputs?: Array<{ mime_type: string }>;
      };
      assert.ok(autoJobResult.artifact_id?.startsWith("art_"));
      assert.equal(autoJobResult.outputs?.[0]?.mime_type, "video/mp4");

      const videoRows = insertedArtifacts.filter((a) => a.mime_type === "video/mp4");
      assert.equal(videoRows.length, 3);
      assert.equal(
        insertedBlobs.some((b) => videoRows.some((v) => v.artifact_id === b.artifact_id)),
        false,
        "large S3 videos must not be buffered into artifact_blobs",
      );
    } finally {
      S3Client.prototype.send = origSend;
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevBucket === undefined) delete process.env.BUCKET_NAME;
      else process.env.BUCKET_NAME = prevBucket;
      if (prevRegion === undefined) delete process.env.BUCKET_REGION;
      else process.env.BUCKET_REGION = prevRegion;
      if (prevAk === undefined) delete process.env.AWS_ACCESS_KEY_ID;
      else process.env.AWS_ACCESS_KEY_ID = prevAk;
      if (prevSk === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevSk;
    }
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

  it("assigns unclaimed family-targeted tasks exclusively to a single aliased worker on down and get_task", async () => {
    const prevMode = process.env.SHIMSHIMMA_MODE;
    process.env.SHIMSHIMMA_MODE = "aistudio";
    resetAiStudioStateForTests();
    resetPermissionsCacheForTests();

    try {
      await executeAiStudioQuery(
        `INSERT INTO public.jobs
           (job_id, tenant_id, request_id, idempotency_key, client_id, target_client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, delegation_token, input_json, result_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'client_shim', 'hosted_api', 'client_delegated', 'delegated', $10, $11::jsonb, $12::jsonb)`,
        [
          "job_exclusive_1",
          "default",
          "req_ex1",
          "idem_ex1",
          "claude",
          "gemini",
          "demo",
          "delegate@1.0.0",
          "delegate_task",
          "dtok_ex1",
          JSON.stringify({ inputs: [{ name: "prompt", value: "First task" }] }),
          JSON.stringify({ summary: "Delegated to gemini", action_type: "prompt" }),
        ],
      );

      const workerACtx = {
        tenantId: "default",
        clientId: "gemini-fuzzy-ferret",
        origin: "https://shim.amplify.app",
        principal: { provider: "builtin" as const, roles: ["admin" as const], groups: [] },
      };
      const workerBCtx = {
        tenantId: "default",
        clientId: "gemini-calm-otter",
        origin: "https://shim.amplify.app",
        principal: { provider: "builtin" as const, roles: ["admin" as const], groups: [] },
      };

      // Worker A calls down -> claims job_exclusive_1 exclusively
      const downA = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "down", arguments: {} } },
        workerACtx,
      );
      const bodyA = JSON.parse(
        ((downA.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
      ) as { client_family: string; client_alias: string; pending_count: number; pending_tasks: Array<{ job_id: string }> };
      assert.equal(bodyA.client_family, "gemini");
      assert.equal(bodyA.client_alias, "fuzzy-ferret");
      assert.equal(bodyA.pending_count, 1);
      assert.equal(bodyA.pending_tasks[0]?.job_id, "job_exclusive_1");

      // Worker B calls down -> gets 0 pending tasks (must not double-run Worker A's job)
      const downB = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "down", arguments: {} } },
        workerBCtx,
      );
      const bodyB = JSON.parse(
        ((downB.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
      ) as { client_family: string; client_alias: string; pending_count: number };
      assert.equal(bodyB.client_family, "gemini");
      assert.equal(bodyB.client_alias, "calm-otter");
      assert.equal(bodyB.pending_count, 0);

      // Worker B calling get_task on Worker A's claimed job is rejected with FORBIDDEN
      const stolenAttempt = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_task", arguments: { job_id: "job_exclusive_1" } } },
        workerBCtx,
      );
      assert.equal((stolenAttempt.body?.result as { isError: boolean }).isError, true);
      assert.ok(
        ((stolenAttempt.body?.result as { content: Array<{ text: string }> }).content[0]?.text ?? "").includes("FORBIDDEN"),
      );

      // Second unclaimed family job claimed directly via get_task by Worker B
      await executeAiStudioQuery(
        `INSERT INTO public.jobs
           (job_id, tenant_id, request_id, idempotency_key, client_id, target_client_id, namespace, shim_version_id, task_name, runtime, ai_policy, attestation, state, delegation_token, input_json, result_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'client_shim', 'hosted_api', 'client_delegated', 'delegated', $10, $11::jsonb, $12::jsonb)`,
        [
          "job_exclusive_2",
          "default",
          "req_ex2",
          "idem_ex2",
          "claude",
          "gemini",
          "demo",
          "delegate@1.0.0",
          "delegate_task",
          "dtok_ex2",
          JSON.stringify({ inputs: [{ name: "prompt", value: "Second task" }] }),
          JSON.stringify({ summary: "Delegated to gemini", action_type: "prompt" }),
        ],
      );

      const directClaimB = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_task", arguments: { job_id: "job_exclusive_2" } } },
        workerBCtx,
      );
      assert.equal((directClaimB.body?.result as { isError: boolean }).isError, false);
      const taskB = JSON.parse(
        ((directClaimB.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
      ) as { job_id: string; target_client_id: string };
      assert.equal(taskB.job_id, "job_exclusive_2");
      assert.equal(taskB.target_client_id, "gemini-calm-otter");

      // Worker A cannot access Worker B's claimed job
      const blockedA = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_task", arguments: { job_id: "job_exclusive_2" } } },
        workerACtx,
      );
      assert.equal((blockedA.body?.result as { isError: boolean }).isError, true);
      assert.ok(
        ((blockedA.body?.result as { content: Array<{ text: string }> }).content[0]?.text ?? "").includes("FORBIDDEN"),
      );
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
      resetAiStudioStateForTests();
      resetPermissionsCacheForTests();
    }
  });
});
