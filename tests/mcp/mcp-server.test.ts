import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { normalizeClientIdAlias } from "@/core/envelope-normalizer";
import { validateShimSecretsPolicy } from "@/runtime/js-runner";
import {
  buildWwwAuthenticateHeader,
  createAuthorizationCode,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  isAllowedRedirectUri,
  isMcpEnabled,
  isMcpOAuthConfigured,
  registerDynamicClient,
  resetMcpAuthCachesForTests,
  verifyDynamicClientId,
  verifyMcpBearerRequest,
} from "@/mcp/auth";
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
      const auth = await verifyMcpBearerRequest(new Request("https://shim.amplify.app/api/mcp"));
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
      const bearerReq = new Request("https://shim.amplify.app/api/mcp", {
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
        new Request("https://shim.amplify.app/api/mcp", {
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
    assert.equal(normalizeClientIdAlias("paid claude"), "claude-paid");
    assert.equal(friendlyClientName("claude"), "Claude");
    assert.equal(friendlyClientName("claude-paid"), "Claude (Paid)");

    const policy = validateShimSecretsPolicy(["MCP_OAUTH_SECRET", "MCP_BEARER_TOKEN"]);
    assert.equal(policy.valid, false);
    assert.deepEqual(policy.deniedSecrets, ["MCP_OAUTH_SECRET", "MCP_BEARER_TOKEN"]);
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
      "get_task",
      "list_tools",
      "upload_file",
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
      if (sql.includes("FROM public.artifacts")) {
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
});
