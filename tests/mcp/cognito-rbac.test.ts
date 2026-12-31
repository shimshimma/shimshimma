import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { validateShimSecretsPolicy } from "@/runtime/js-runner";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  resetMcpAuthCachesForTests,
  verifyMcpBearerRequest,
} from "@/mcp/auth";
import { verifyCognitoJwtWithJwks } from "@/aws/cognito";
import { resetPermissionsCacheForTests } from "@/mcp/permissions-store";
import {
  authorizeMcpShimCall,
  canAccessDelegationTools,
  canAccessUpload,
  getToolAuthorizationSummary,
  isProtectedShim,
  parseOAuthRedirectOriginsText,
  resolveMcpRolesFromCognitoGroups,
  resolvePrincipalFromDbRules,
  serializeOAuthRedirectOriginEntries,
  type McpPrincipalAuth,
  type OAuthClientRule,
  type OAuthPrincipalRule,
  type ShimPermissionRule,
} from "@/mcp/policy";
import { handleMcpJsonRpcMessage } from "@/mcp/server";

function signTestJwt(args: {
  privateKey: crypto.KeyObject;
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
}): string {
  const h = Buffer.from(JSON.stringify(args.header), "utf-8").toString("base64url");
  const p = Buffer.from(JSON.stringify(args.payload), "utf-8").toString("base64url");
  const sig = crypto
    .sign("RSA-SHA256", Buffer.from(`${h}.${p}`, "utf-8"), args.privateKey)
    .toString("base64url");
  return `${h}.${p}.${sig}`;
}

describe("cognito RS256 JWKS verification", () => {
  it("verifies valid access and ID tokens and rejects tampered, expired, wrong-issuer, wrong-client, and alg=none tokens", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "kid-1", alg: "RS256" };
    const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TestPool";
    const clientId = "test-cognito-client-123";
    const now = 1_800_000_000;

    // Valid ID token
    const idToken = signTestJwt({
      privateKey,
      header: { alg: "RS256", kid: "kid-1", typ: "JWT" },
      payload: {
        iss: issuer,
        aud: clientId,
        token_use: "id",
        sub: "user-abc",
        email: "demo@example.com",
        "cognito:groups": ["shimshimma-paid", "shim:youtube-upload"],
        exp: now + 3600,
      },
    });
    const okId = verifyCognitoJwtWithJwks({
      token: idToken,
      jwks: [jwk],
      expectedIssuer: issuer,
      expectedClientId: clientId,
      nowSec: now,
    });
    assert.equal(okId.ok, true);
    if (okId.ok) {
      assert.equal(okId.claims.sub, "user-abc");
      assert.equal(okId.claims.email, "demo@example.com");
      assert.deepEqual(okId.claims.groups, ["shimshimma-paid", "shim:youtube-upload"]);
    }

    // Valid access token
    const accessToken = signTestJwt({
      privateKey,
      header: { alg: "RS256", kid: "kid-1", typ: "JWT" },
      payload: {
        iss: issuer,
        client_id: clientId,
        token_use: "access",
        sub: "user-xyz",
        "cognito:groups": ["shimshimma-protected"],
        exp: now + 3600,
      },
    });
    assert.equal(
      verifyCognitoJwtWithJwks({
        token: accessToken,
        jwks: [jwk],
        expectedIssuer: issuer,
        expectedClientId: clientId,
        nowSec: now,
      }).ok,
      true,
    );

    // Wrong issuer
    assert.equal(
      verifyCognitoJwtWithJwks({
        token: idToken,
        jwks: [jwk],
        expectedIssuer: "https://evil.example.com",
        expectedClientId: clientId,
        nowSec: now,
      }).ok,
      false,
    );

    // Wrong client ID
    assert.equal(
      verifyCognitoJwtWithJwks({
        token: idToken,
        jwks: [jwk],
        expectedIssuer: issuer,
        expectedClientId: "other-client",
        nowSec: now,
      }).ok,
      false,
    );

    // Expired
    assert.equal(
      verifyCognitoJwtWithJwks({
        token: idToken,
        jwks: [jwk],
        expectedIssuer: issuer,
        expectedClientId: clientId,
        nowSec: now + 7200,
      }).ok,
      false,
    );

    // Tampered payload
    const [h, p, s] = idToken.split(".");
    const tampered = `${h}.${Buffer.from('{"sub":"admin"}').toString("base64url")}.${s}`;
    assert.equal(
      verifyCognitoJwtWithJwks({
        token: tampered,
        jwks: [jwk],
        expectedIssuer: issuer,
        expectedClientId: clientId,
        nowSec: now,
      }).ok,
      false,
    );

    // alg: none rejected
    const noneJwt = `${Buffer.from('{"alg":"none","kid":"kid-1"}').toString("base64url")}.${p}.`;
    assert.equal(
      verifyCognitoJwtWithJwks({
        token: noneJwt,
        jwks: [jwk],
        expectedIssuer: issuer,
        expectedClientId: clientId,
        nowSec: now,
      }).ok,
      false,
    );
  });
});

describe("cognito RBAC policy (protected shims)", () => {
  it("maps cognito:groups using DB oauth_principals rules and fails closed by default", () => {
    const dbRules: OAuthPrincipalRule[] = [
      { principal_id: "d", match_type: "default", match_value: "*", role: "viewer", can_upload: false, can_delegate: false, allowed_shims: [], denied_shims: [], allowed_scopes: ["mcp:tools"], enabled: true },
      { principal_id: "g1", match_type: "group", match_value: "shim-viewer", role: "viewer", can_upload: false, can_delegate: false, allowed_shims: [], denied_shims: [], allowed_scopes: ["mcp:tools"], enabled: true },
      { principal_id: "g2", match_type: "group", match_value: "shim-member", role: "member", can_upload: true, can_delegate: false, allowed_shims: [], denied_shims: [], allowed_scopes: ["mcp:tools"], enabled: true },
      { principal_id: "g4", match_type: "group", match_value: "shim-protected", role: "protected", can_upload: true, can_delegate: true, allowed_shims: [], denied_shims: [], allowed_scopes: ["mcp:tools"], enabled: true },
      { principal_id: "g5", match_type: "group", match_value: "shim-admin", role: "admin", can_upload: true, can_delegate: true, allowed_shims: [], denied_shims: [], allowed_scopes: ["mcp:tools"], enabled: true },
      { principal_id: "g6", match_type: "group", match_value: "custom-ops", role: "protected", can_upload: true, can_delegate: true, allowed_shims: [], denied_shims: [], allowed_scopes: ["mcp:tools"], enabled: true },
    ];
    assert.deepEqual(resolveMcpRolesFromCognitoGroups([], dbRules), ["viewer"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups([], [], "member"), ["member"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["shim-viewer"], dbRules), ["viewer"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["shim-member"], dbRules), ["member"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["free"], dbRules), ["member"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["paid"], dbRules), ["member"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["shim-protected"], dbRules), ["protected"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["shim-admin"], dbRules), ["admin"]);
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["custom-ops"], dbRules), ["protected"]);
    // Without a DB group rule, unknown groups fall back safely to viewer
    assert.deepEqual(resolveMcpRolesFromCognitoGroups(["shim-admin"], []), ["viewer"]);
  });

  it("derives protected status strictly from DB shim_permissions and fails closed when unset", () => {
    // Missing DB permission row fails closed as protected (and no anonymous access)
    assert.equal(isProtectedShim("bedrock"), true);
    assert.equal(isProtectedShim("playwright"), true);
    assert.equal(isProtectedShim("my-custom-tool"), true);

    const openRule: ShimPermissionRule = {
      shim_name: "playwright",
      access_class: "open",
      min_role: "member",
      allow_anonymous: true,
      required_scopes: ["mcp:tools"],
    };
    const protRule: ShimPermissionRule = {
      shim_name: "polly",
      access_class: "protected",
      min_role: "protected",
      allow_anonymous: false,
      required_scopes: ["mcp:tools"],
    };
    assert.equal(isProtectedShim("playwright", { dbRule: openRule }), false);
    assert.equal(isProtectedShim("polly", { dbRule: protRule }), true);
  });

  it("enforces viewer / member / protected / admin and per-shim group overrides", () => {
    const openOrRule: ShimPermissionRule = {
      shim_name: "openrouter",
      access_class: "open",
      min_role: "member",
      allow_anonymous: false,
      required_scopes: ["mcp:tools"],
    };
    const openPlaywrightRule: ShimPermissionRule = {
      shim_name: "playwright",
      access_class: "open",
      min_role: "member",
      allow_anonymous: true,
      required_scopes: ["mcp:tools"],
    };
    const viewer: McpPrincipalAuth = { provider: "cognito", roles: ["viewer"], groups: [] };
    const member: McpPrincipalAuth = { provider: "cognito", roles: ["member"], groups: ["shim-member"] };
    const prot: McpPrincipalAuth = { provider: "cognito", roles: ["protected"], groups: ["shim-protected"] };
    const customShimUser: McpPrincipalAuth = {
      provider: "cognito",
      roles: ["member"],
      groups: ["shim-member", "shim:youtube-upload", "shim:delegate"],
    };

    // Viewer is read-only
    assert.equal(canAccessUpload(viewer).allowed, false);
    assert.equal(canAccessDelegationTools(viewer).allowed, false);
    assert.equal(authorizeMcpShimCall({ principal: viewer, shimName: "playwright", taskName: "record_url", inputs: {}, shimPermission: openPlaywrightRule }).allowed, false);

    // Member can run open shims & uploads, blocked from protected
    assert.equal(canAccessUpload(member).allowed, true);
    assert.equal(authorizeMcpShimCall({ principal: member, shimName: "playwright", taskName: "record_url", inputs: {}, shimPermission: openPlaywrightRule }).allowed, true);
    assert.equal(
      authorizeMcpShimCall({
        principal: member,
        shimName: "openrouter",
        taskName: "ask_model",
        inputs: { model: "google/gemma-3-27b-it:free" },
        shimPermission: openOrRule,
      }).allowed,
      true,
    );
    assert.equal(
      authorizeMcpShimCall({
        principal: member,
        shimName: "openrouter",
        taskName: "ask_model",
        inputs: { model: "openai/gpt-4o-mini" },
        shimPermission: openOrRule,
      }).allowed,
      true,
    );
    assert.equal(authorizeMcpShimCall({ principal: member, shimName: "polly", taskName: "synthesize", inputs: {} }).allowed, false);
    assert.equal(authorizeMcpShimCall({ principal: member, shimName: "youtube-upload", taskName: "upload_video", inputs: {} }).allowed, false);
    assert.equal(authorizeMcpShimCall({ principal: member, shimName: "delegate", taskName: "delegate_task", inputs: {} }).allowed, false);

    // Protected can run AWS, youtube-upload, delegate, playwright
    assert.equal(authorizeMcpShimCall({ principal: prot, shimName: "bedrock", taskName: "ask_model", inputs: {} }).allowed, true);
    assert.equal(authorizeMcpShimCall({ principal: prot, shimName: "polly", taskName: "synthesize", inputs: {} }).allowed, true);
    assert.equal(authorizeMcpShimCall({ principal: prot, shimName: "youtube-upload", taskName: "upload_video", inputs: {} }).allowed, true);
    assert.equal(canAccessDelegationTools(prot).allowed, true);

    // Per-shim groups unlock only those exact shims
    assert.equal(authorizeMcpShimCall({ principal: customShimUser, shimName: "youtube-upload", taskName: "upload_video", inputs: {} }).allowed, true);
    assert.equal(canAccessDelegationTools(customShimUser).allowed, true);
    assert.equal(authorizeMcpShimCall({ principal: customShimUser, shimName: "bedrock", taskName: "ask_model", inputs: {} }).allowed, false);

    const openRouterSummary = getToolAuthorizationSummary({
      principal: member,
      shimName: "openrouter",
      taskName: "ask_model",
      shimPermission: openOrRule,
    });
    assert.equal(openRouterSummary.access, "open");
    assert.equal(openRouterSummary.authorized, true);
  });

  it("propagates Cognito identity & roles through ShimShimma OAuth code, access token, and refresh token", async () => {
    resetMcpAuthCachesForTests();
    const prevSecret = process.env.MCP_OAUTH_SECRET;
    process.env.MCP_OAUTH_SECRET = "test-cognito-broker-secret-0123456789";
    try {
      const verifier = crypto.randomBytes(32).toString("base64url");
      const challenge = crypto.createHash("sha256").update(verifier, "utf-8").digest("base64url");
      const code = createAuthorizationCode({
        clientId: "client-1",
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        chatClientId: "claude",
        principal: {
          provider: "cognito",
          roles: ["member"],
          groups: ["shim-member", "shim:delegate"],
          subject: "sub-999",
          email: "member@example.com",
        },
      });
      assert.ok(code);
      const exchanged = exchangeAuthorizationCode({
        code,
        clientId: "client-1",
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        codeVerifier: verifier,
      });
      assert.equal(exchanged.ok, true);
      if (!exchanged.ok) return;

      const auth = await verifyMcpBearerRequest(
        new Request("https://shim.amplify.app/api/mcp", {
          headers: { Authorization: `Bearer ${exchanged.tokens.access_token}` },
        }),
      );
      assert.equal(auth.ok, true);
      if (auth.ok) {
        assert.equal(auth.principal.provider, "cognito");
        assert.deepEqual(auth.principal.roles, ["member"]);
        assert.deepEqual(auth.principal.groups, ["shim-member", "shim:delegate"]);
        assert.equal(auth.principal.email, "member@example.com");
      }

      const refreshed = exchangeRefreshToken({
        refreshToken: exchanged.tokens.refresh_token,
        clientId: "client-1",
      });
      assert.equal(refreshed.ok, true);
      if (!refreshed.ok) return;

      const authAfterRefresh = await verifyMcpBearerRequest(
        new Request("https://shim.amplify.app/api/mcp", {
          headers: { Authorization: `Bearer ${refreshed.tokens.access_token}` },
        }),
      );
      assert.equal(authAfterRefresh.ok, true);
      if (authAfterRefresh.ok) {
        assert.deepEqual(authAfterRefresh.principal.roles, ["member"]);
      }
    } finally {
      if (prevSecret === undefined) delete process.env.MCP_OAUTH_SECRET;
      else process.env.MCP_OAUTH_SECRET = prevSecret;
    }
  });

  it("enforces Cognito RBAC directly inside handleMcpJsonRpcMessage and denies COGNITO_CLIENT_SECRET in custom shims", async () => {
    const g = globalThis as {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;

    const fakeQuery = async (sql: string) => {
      if (sql.includes("FROM public.shim_versions")) {
        return {
          rows: [
            {
              shim_version_id: "polly@1.0.0",
              shim_name: "polly",
              version: "1.0.0",
              readiness_status: "ready",
              readiness_report_json: {},
              manifest_json: {
                runtime: "aws_bridge",
                cost_class: "low",
                approval_rule: "operator_required",
                tasks: [{ name: "synthesize", description: "Speech audio" }],
              },
            },
          ],
        };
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
      const memberCtx = {
        tenantId: "default",
        clientId: "claude",
        origin: "https://shim.amplify.app",
        principal: { provider: "cognito" as const, roles: ["member" as const], groups: ["shim-member"] },
      };

      const blockedTasks = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } },
        memberCtx,
      );
      assert.equal((blockedTasks.body?.result as { isError: boolean }).isError, true);
      assert.ok(
        ((blockedTasks.body?.result as { content: Array<{ text: string }> }).content[0]?.text ?? "").includes("MCP_FORBIDDEN"),
      );

      const blockedPolly = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "submit_task", arguments: { shim: "polly", task: "synthesize", inputs: { script: "Hi" } } },
        },
        memberCtx,
      );
      assert.equal((blockedPolly.body?.result as { isError: boolean }).isError, true);

      const blockedOpenRouter = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "submit_task",
            arguments: { shim: "openrouter", task: "ask_model", inputs: { model: "openai/gpt-4o-mini", prompt: "Hi" } },
          },
        },
        memberCtx,
      );
      assert.equal((blockedOpenRouter.body?.result as { isError: boolean }).isError, true);

      const toolsList = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_tools", arguments: {} } },
        memberCtx,
      );
      const parsedTools = JSON.parse(
        ((toolsList.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
      ) as { caller_roles: string[]; tools: Array<{ access: string; authorized: boolean }> };
      assert.deepEqual(parsedTools.caller_roles, ["member"]);
      assert.equal(parsedTools.tools[0]?.access, "protected");
      assert.equal(parsedTools.tools[0]?.authorized, false);
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
    }

    const policy = validateShimSecretsPolicy(["COGNITO_CLIENT_SECRET"]);
    assert.equal(policy.valid, false);
    assert.deepEqual(policy.deniedSecrets, ["COGNITO_CLIENT_SECRET"]);
  });

  it("enforces database-level shim_permissions, oauth_principals, and oauth_clients rules", async () => {
    resetPermissionsCacheForTests();
    const rules: OAuthPrincipalRule[] = [
      {
        principal_id: "prin_default",
        match_type: "default",
        match_value: "*",
        role: "viewer",
        can_upload: false,
        can_delegate: false,
        allowed_shims: [],
        denied_shims: [],
        allowed_scopes: ["mcp:tools"],
        enabled: true,
      },
      {
        principal_id: "prin_group_member",
        match_type: "group",
        match_value: "shim-member",
        role: "member",
        can_upload: true,
        can_delegate: false,
        allowed_shims: ["polly"],
        denied_shims: [],
        allowed_scopes: ["mcp:tools"],
        enabled: true,
      },
      {
        principal_id: "prin_email_deny",
        match_type: "email",
        match_value: "contractor@example.com",
        role: "protected",
        can_upload: true,
        can_delegate: true,
        allowed_shims: [],
        denied_shims: ["youtube-upload"],
        allowed_scopes: ["mcp:tools"],
        enabled: true,
      },
      {
        principal_id: "prin_sub_disabled",
        match_type: "sub",
        match_value: "sub-banned-1",
        role: "admin",
        can_upload: true,
        can_delegate: true,
        allowed_shims: [],
        denied_shims: [],
        allowed_scopes: ["mcp:tools"],
        enabled: false,
      },
    ];

    const contractor: McpPrincipalAuth = {
      provider: "cognito",
      roles: ["viewer"],
      groups: [],
      email: "contractor@example.com",
    };
    const contractorPolicy = resolvePrincipalFromDbRules({ principal: contractor, rules });
    assert.equal(contractorPolicy.enabled, true);
    assert.equal(contractorPolicy.role, "protected");
    assert.equal(contractorPolicy.canDelegate, true);
    // Deny wins even for higher role
    assert.equal(
      authorizeMcpShimCall({
        principal: contractor,
        shimName: "youtube-upload",
        taskName: "upload_video",
        inputs: {},
        resolvedPolicy: contractorPolicy,
      }).allowed,
      false,
    );
    assert.equal(
      authorizeMcpShimCall({
        principal: contractor,
        shimName: "polly",
        taskName: "synthesize",
        inputs: {},
        resolvedPolicy: contractorPolicy,
      }).allowed,
      true,
    );

    // Disabled user rule blocks everything immediately
    const bannedPolicy = resolvePrincipalFromDbRules({
      principal: { provider: "cognito", roles: ["admin"], groups: [], subject: "sub-banned-1" },
      rules,
    });
    assert.equal(bannedPolicy.enabled, false);
    assert.equal(canAccessUpload(contractor, { resolvedPolicy: bannedPolicy }).allowed, false);

    // OAuth client max_role cap and kill switch
    const cappedClient: OAuthClientRule = {
      client_id: "cs_cid_demo",
      client_name: "Demo Connector",
      redirect_uris: [],
      allowed_scopes: ["mcp:tools"],
      max_role: "member",
      enabled: true,
    };
    const cappedPolicy = resolvePrincipalFromDbRules({
      principal: contractor,
      rules,
      clientRule: cappedClient,
    });
    assert.equal(cappedPolicy.role, "member");
    assert.equal(
      authorizeMcpShimCall({
        principal: contractor,
        shimName: "bedrock",
        taskName: "ask_model",
        inputs: {},
        resolvedPolicy: cappedPolicy,
      }).allowed,
      false,
    );

    const disabledClientPolicy = resolvePrincipalFromDbRules({
      principal: contractor,
      rules,
      clientRule: { ...cappedClient, enabled: false },
    });
    assert.equal(disabledClientPolicy.enabled, false);

    // DB shim_permissions override: open -> disabled, required_scopes check
    const disabledShimRule: ShimPermissionRule = {
      shim_name: "playwright",
      access_class: "disabled",
      min_role: "member",
      allow_anonymous: false,
      required_scopes: ["mcp:tools"],
    };
    assert.equal(
      authorizeMcpShimCall({
        principal: contractor,
        shimName: "playwright",
        taskName: "record_url",
        inputs: {},
        shimPermission: disabledShimRule,
        resolvedPolicy: contractorPolicy,
      }).allowed,
      false,
    );

    const scopedRule: ShimPermissionRule = {
      shim_name: "playwright",
      access_class: "open",
      min_role: "member",
      allow_anonymous: false,
      required_scopes: ["mcp:web"],
    };
    assert.equal(
      authorizeMcpShimCall({
        principal: contractor,
        shimName: "playwright",
        taskName: "record_url",
        inputs: {},
        shimPermission: scopedRule,
        resolvedPolicy: contractorPolicy,
        grantedScopes: ["mcp:tools"],
      }).allowed,
      false,
    );

    // End-to-end inside handleMcpJsonRpcMessage reading DB permission rows
    const g = globalThis as typeof globalThis & {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;
    const fakeQuery = async (sql: string) => {
      if (sql.includes("FROM public.shim_permissions")) {
        return { rows: [disabledShimRule] };
      }
      if (sql.includes("FROM public.oauth_principals")) {
        return { rows: rules };
      }
      if (sql.includes("FROM public.oauth_clients")) {
        return { rows: [cappedClient] };
      }
      if (sql.includes("FROM public.shim_versions")) {
        return {
          rows: [
            {
              shim_version_id: "playwright@1.0.0",
              shim_name: "playwright",
              version: "1.0.0",
              manifest_json: { runtime: "aws_bridge", cost_class: "free", tasks: [{ name: "record_url" }] },
              readiness_status: "ready",
              readiness_report_json: {},
            },
          ],
        };
      }
      return { rows: [] };
    };
    g.__shimshimmaPgPool = {
      connect: async () => ({ query: fakeQuery, release() {} }),
      query: fakeQuery,
      end: async () => {},
    } as unknown as typeof g.__shimshimmaPgPool;
    g.__shimshimmaPgPoolCreatedAt = Date.now();
    try {
      resetPermissionsCacheForTests();
      const toolsRes = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "list_tools", arguments: {} } },
        {
          tenantId: "default",
          clientId: "claude",
          oauthClientId: "cs_cid_demo",
          grantedScopes: ["mcp:tools"],
          origin: "https://shim.amplify.app",
          principal: contractor,
        },
      );
      const body = JSON.parse(
        ((toolsRes.body?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
      ) as { tools: Array<{ shim: string; access: string; authorized: boolean }> };
      assert.equal(body.tools[0]?.shim, "playwright");
      assert.equal(body.tools[0]?.access, "disabled");
      assert.equal(body.tools[0]?.authorized, false);
    } finally {
      resetPermissionsCacheForTests();
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
    }
  });

  it("allows anonymous callers on DB-approved public shims and returns 401 step-up otherwise", async () => {
    resetPermissionsCacheForTests();
    const anonPrincipal: McpPrincipalAuth = {
      provider: "anonymous",
      roles: ["anonymous"],
      groups: [],
      subject: null,
      email: null,
    };
    const anonEnabledRule: OAuthPrincipalRule = {
      principal_id: "prin_anonymous",
      match_type: "anonymous",
      match_value: "*",
      role: "anonymous",
      can_upload: false,
      can_delegate: false,
      allowed_shims: [],
      denied_shims: [],
      allowed_scopes: ["mcp:tools"],
      enabled: true,
    };
    const anonPolicy = resolvePrincipalFromDbRules({
      principal: anonPrincipal,
      rules: [anonEnabledRule],
    });
    assert.equal(anonPolicy.enabled, true);
    assert.equal(anonPolicy.canUpload, false);
    assert.equal(anonPolicy.canDelegate, false);

    // Public zero-consequence shims work anonymously ONLY when DB shim_permissions allows it
    for (const slug of ["playwright", "amplify-knowledge-base"]) {
      const dbRule: ShimPermissionRule = {
        shim_name: slug,
        access_class: "open",
        min_role: "member",
        allow_anonymous: true,
        required_scopes: ["mcp:tools"],
      };
      assert.equal(
        authorizeMcpShimCall({
          principal: anonPrincipal,
          shimName: slug,
          taskName: "run",
          inputs: {},
          shimPermission: dbRule,
          resolvedPolicy: anonPolicy,
        }).allowed,
        true,
        `${slug} should allow anonymous calls`,
      );
      // Without DB rule, fails closed (requires OAuth)
      const noRule = authorizeMcpShimCall({
        principal: anonPrincipal,
        shimName: slug,
        taskName: "run",
        inputs: {},
        resolvedPolicy: anonPolicy,
      });
      assert.equal(noRule.allowed, false);
      if (!noRule.allowed) assert.equal(noRule.requiresAuth, true);
    }
    const clayAnonRule: ShimPermissionRule = {
      shim_name: "claymation",
      access_class: "open",
      min_role: "member",
      allow_anonymous: true,
      required_scopes: ["mcp:tools"],
    };
    assert.equal(
      authorizeMcpShimCall({
        principal: anonPrincipal,
        shimName: "claymation",
        taskName: "skill_guide",
        inputs: {},
        shimPermission: clayAnonRule,
        resolvedPolicy: anonPolicy,
      }).allowed,
      true,
    );

    // Non-anonymous shims, upload, and delegation all trigger step-up auth
    for (const [slug, task] of [
      ["openrouter", "ask_model"],
      ["polly", "synthesize"],
      ["bedrock", "ask_model"],
      ["youtube-upload", "upload_video"],
      ["delegate", "delegate_task"],
    ] as const) {
      const check = authorizeMcpShimCall({
        principal: anonPrincipal,
        shimName: slug,
        taskName: task,
        inputs: {},
        resolvedPolicy: anonPolicy,
      });
      assert.equal(check.allowed, false);
      if (!check.allowed) {
        assert.equal(check.code, "MCP_AUTH_REQUIRED");
        assert.equal(check.requiresAuth, true);
      }
    }

    const upCheck = canAccessUpload(anonPrincipal, { resolvedPolicy: anonPolicy });
    assert.equal(upCheck.allowed, false);
    if (!upCheck.allowed) assert.equal(upCheck.requiresAuth, true);

    const delCheck = canAccessDelegationTools(anonPrincipal, { resolvedPolicy: anonPolicy });
    assert.equal(delCheck.allowed, false);
    if (!delCheck.allowed) assert.equal(delCheck.requiresAuth, true);

    // Disabled anonymous rule fails closed with requiresAuth
    const disabledAnonPolicy = resolvePrincipalFromDbRules({
      principal: anonPrincipal,
      rules: [{ ...anonEnabledRule, enabled: false }],
    });
    assert.equal(disabledAnonPolicy.enabled, false);
    const blockedPlaywright = authorizeMcpShimCall({
      principal: anonPrincipal,
      shimName: "playwright",
      taskName: "record_url",
      inputs: {},
      resolvedPolicy: disabledAnonPolicy,
    });
    assert.equal(blockedPlaywright.allowed, false);
    if (!blockedPlaywright.allowed) assert.equal(blockedPlaywright.requiresAuth, true);

    // Step-up 401 inside handleMcpJsonRpcMessage (polly, list_tasks, foreign get_result)
    const g = globalThis as typeof globalThis & {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;
    const fakeQuery = async (sql: string) => {
      if (sql.includes("FROM public.oauth_principals")) {
        return { rows: [anonEnabledRule] };
      }
      if (sql.includes("FROM public.jobs")) {
        return {
          rows: [
            {
              job_id: "job_01OTHERUSER",
              client_id: "claude",
              target_client_id: null,
              shim_version_id: "polly@1.0.0",
              task_name: "synthesize",
              state: "succeeded",
              result_json: {},
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        };
      }
      return { rows: [] };
    };
    g.__shimshimmaPgPool = {
      connect: async () => ({ query: fakeQuery, release() {} }),
      query: fakeQuery,
      end: async () => {},
    } as unknown as typeof g.__shimshimmaPgPool;
    g.__shimshimmaPgPoolCreatedAt = Date.now();
    try {
      resetPermissionsCacheForTests();
      const anonCtx = {
        tenantId: "default",
        clientId: "anonymous",
        origin: "https://shim.amplify.app",
        principal: anonPrincipal,
      };
      const stepUpPolly = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "submit_task", arguments: { shim: "polly", task: "synthesize", inputs: { script: "Hi" } } },
        },
        anonCtx,
      );
      assert.equal(stepUpPolly.status, 401);

      const stepUpTasks = await handleMcpJsonRpcMessage(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tasks", arguments: {} } },
        anonCtx,
      );
      assert.equal(stepUpTasks.status, 401);

      const stepUpForeignJob = await handleMcpJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_result", arguments: { job_id: "job_01OTHERUSER" } },
        },
        anonCtx,
      );
      assert.equal(stepUpForeignJob.status, 401);
    } finally {
      resetPermissionsCacheForTests();
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
    }
  });
});

describe("OAuth redirect origin structured transport helpers", () => {
  it("round-trips origins including IPv4 loopback without embedding raw http://<ip> URLs in JSON", () => {
    const raw = [
      "https://us-east-1.quicksight.aws.amazon.com",
      "https://muse.amazon.com",
      "https://muse.ai",
      "https://gemini.google.com",
      "https://aistudio.google.com",
      "https://quicksight.aws.amazon.com",
      "https://quick.aws.amazon.com",
      "https://claude.ai",
      "https://claude.com",
      "https://chatgpt.com",
      "https://chat.openai.com",
      "https://copilot.microsoft.com",
      "http://localhost",
      "http://127.0.0.1",
      "http://127.0.0.1/",
    ].join("\n");

    const parsed = parseOAuthRedirectOriginsText(raw);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;

    const payloadJson = JSON.stringify(parsed.entries);
    assert.ok(!payloadJson.includes("http://127.0.0.1"), "JSON payload must avoid raw http://<ipv4> for WAF compatibility");
    assert.equal(parsed.entries.length, 14);

    const serialized = serializeOAuthRedirectOriginEntries(parsed.entries);
    assert.equal(serialized.ok, true);
    if (!serialized.ok) return;

    assert.equal(serialized.origins[0], "https://us-east-1.quicksight.aws.amazon.com");
    assert.equal(serialized.origins.includes("http://localhost"), true);
    assert.equal(serialized.origins.includes("http://127.0.0.1"), true);
    assert.equal(serialized.origins.length, 14);

    assert.equal(parseOAuthRedirectOriginsText("javascript:alert(1)").ok, false);
    assert.equal(parseOAuthRedirectOriginsText("not-a-url").ok, false);
    assert.equal(
      serializeOAuthRedirectOriginEntries([{ scheme: "ftp", host: "example.com" }]).ok,
      false,
    );
    assert.equal(
      serializeOAuthRedirectOriginEntries([{ scheme: "http", host: "user:pass@127.0.0.1" }]).ok,
      false,
    );
  });
});
