import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldRewriteRootToMcp } from "@/middleware";
import { parseTokenParams } from "@/app/mcp/oauth/token/route";
import { POST as cronCleanupPost } from "@/app/api/cron/cleanup/route";
import { GET as mcpGet, POST as mcpPost } from "@/app/mcp/route";
import { sanitizeErrorMessage } from "@/core/net-guard";
import { isManageableSecretName } from "@/core/secrets-store";
import { INITIAL_CONNECTION_ORIGINS } from "@/core/ui-labels";
import { MCP_ROLES } from "@/mcp/policy";
import { validateShimSecretsPolicy } from "@/runtime/js-runner";
import { loadPermissionsSnapshot, resetPermissionsCacheForTests } from "@/mcp/permissions-store";
import { resetMemoryStoreForTests } from "@/aws/memory-store";

describe("MCP stability & permanent removal of anonymous access", () => {
  it("rewrites POST / JSON-RPC requests to /mcp while leaving GET / and Next Server Actions untouched", () => {
    const h = (obj: Record<string, string>) => ({
      get(k: string) {
        return obj[k.toLowerCase()] ?? null;
      },
    });

    // Root JSON-RPC POST -> rewrite to /mcp
    assert.equal(
      shouldRewriteRootToMcp("POST", "/", h({ "content-type": "application/json" })),
      true,
    );
    // Root POST with Bearer auth -> rewrite to /mcp
    assert.equal(
      shouldRewriteRootToMcp("POST", "/", h({ authorization: "Bearer cs_at_123" })),
      true,
    );
    // Next.js Server Action POST / -> NEVER rewrite
    assert.equal(
      shouldRewriteRootToMcp("POST", "/", h({ "content-type": "application/json", "next-action": "abc123" })),
      false,
    );
    // Browser GET / -> NEVER rewrite (renders Studio)
    assert.equal(shouldRewriteRootToMcp("GET", "/", h({ accept: "text/html" })), false);
    // Already on /mcp -> no rewrite needed
    assert.equal(shouldRewriteRootToMcp("POST", "/mcp", h({ "content-type": "application/json" })), false);
  });

  it("extracts client_secret from Authorization: Basic even when client_id is already in the POST body", async () => {
    const basic = Buffer.from("cid_gemini_1:cs_sec_super_secret").toString("base64");
    const req = new Request("https://shim.amplify.app/mcp/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "cid_gemini_1",
        refresh_token: "cs_rt_abc",
      }).toString(),
    });
    const parsed = await parseTokenParams(req);
    assert.equal(parsed.client_id, "cid_gemini_1");
    assert.equal(parsed.client_secret, "cs_sec_super_secret");
    assert.equal(parsed.refresh_token, "cs_rt_abc");
  });

  it("permanently blocks unauthenticated POST /mcp with 401 + WWW-Authenticate (no anonymous bypass)", async () => {
    const prevMode = process.env.SHIMSHIMMA_MODE;
    const prevSecret = process.env.MCP_OAUTH_SECRET;
    const prevReq = process.env.MCP_REQUIRE_AUTH;
    process.env.SHIMSHIMMA_MODE = "local";
    process.env.MCP_OAUTH_SECRET = "test-stability-oauth-secret-0123456789";
    process.env.MCP_REQUIRE_AUTH = "true";
    resetMemoryStoreForTests();
    resetPermissionsCacheForTests();
    try {
      assert.equal((MCP_ROLES as readonly string[]).includes("anonymous"), false);

      const req = new Request("https://shim.amplify.app/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      const res = await mcpPost(req);
      assert.equal(res.status, 401);
      const www = res.headers.get("www-authenticate") ?? "";
      assert.ok(www.includes("Bearer"));
      assert.ok(www.includes("/.well-known/oauth-protected-resource/mcp"));
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
      if (prevSecret === undefined) delete process.env.MCP_OAUTH_SECRET;
      else process.env.MCP_OAUTH_SECRET = prevSecret;
      if (prevReq === undefined) delete process.env.MCP_REQUIRE_AUTH;
      else process.env.MCP_REQUIRE_AUTH = prevReq;
      resetPermissionsCacheForTests();
    }
  });

  it("fast-paths unauthenticated POST /mcp 401 without querying Postgres and returns 405 no-store on GET /mcp", async () => {
    const g = globalThis as typeof globalThis & {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevMode = process.env.SHIMSHIMMA_MODE;
    const prevSecret = process.env.MCP_OAUTH_SECRET;
    const prevBearer = process.env.MCP_BEARER_TOKEN;
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;

    let queryCalls = 0;
    const fakePool = {
      query: async () => {
        queryCalls += 1;
        throw new Error("DB should not be queried on unauthenticated 401 fast path");
      },
      connect: async () => {
        queryCalls += 1;
        throw new Error("DB should not be connected on unauthenticated 401 fast path");
      },
      end: async () => {},
    };
    g.__shimshimmaPgPool = fakePool as unknown as typeof g.__shimshimmaPgPool;
    g.__shimshimmaPgPoolCreatedAt = Date.now();
    process.env.SHIMSHIMMA_MODE = "amplify";
    process.env.MCP_OAUTH_SECRET = "test-fast-path-oauth-secret-0123456789";
    process.env.MCP_BEARER_TOKEN = "test-fast-path-bearer-0123456789";
    resetPermissionsCacheForTests();

    try {
      const postRes = await mcpPost(
        new Request("https://shim.amplify.app/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        }),
      );
      assert.equal(postRes.status, 401);
      assert.equal(queryCalls, 0);
      assert.ok(
        (postRes.headers.get("www-authenticate") ?? "").includes(
          "/.well-known/oauth-protected-resource/mcp",
        ),
      );

      const getRes = await mcpGet(
        new Request("https://shim.amplify.app/mcp", {
          method: "GET",
          headers: { Authorization: "Bearer test-fast-path-bearer-0123456789" },
        }),
      );
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.get("cache-control"), "no-store");
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
      if (prevSecret === undefined) delete process.env.MCP_OAUTH_SECRET;
      else process.env.MCP_OAUTH_SECRET = prevSecret;
      if (prevBearer === undefined) delete process.env.MCP_BEARER_TOKEN;
      else process.env.MCP_BEARER_TOKEN = prevBearer;
      resetPermissionsCacheForTests();
    }
  });

  it("falls back to canonical redirect origins on cold-start DB error and stale cache after warm load", async () => {
    const g = globalThis as typeof globalThis & {
      __shimshimmaPgPool?: unknown;
      __shimshimmaPgPoolCreatedAt?: number;
    };
    const prevMode = process.env.SHIMSHIMMA_MODE;
    const prevPool = g.__shimshimmaPgPool;
    const prevCreated = g.__shimshimmaPgPoolCreatedAt;

    let failDb = true;
    const fakePool = {
      query: async (sql: string) => {
        if (failDb) throw new Error("Simulated transient Postgres outage");
        if (sql.includes("FROM public.oauth_settings")) {
          return {
            rows: [
              {
                allowed_redirect_origins: ["https://warm.example.com"],
                scopes_supported: ["mcp:tools", "mcp:warm"],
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
      connect: async () => {
        throw new Error("Simulated transient Postgres outage");
      },
      end: async () => {},
    };
    g.__shimshimmaPgPool = fakePool as unknown as typeof g.__shimshimmaPgPool;
    g.__shimshimmaPgPoolCreatedAt = Date.now();
    process.env.SHIMSHIMMA_MODE = "amplify";
    resetPermissionsCacheForTests();

    try {
      // Cold-start DB error returns canonical redirect origins including all googleusercontent.com origins
      const coldSnap = await loadPermissionsSnapshot("default");
      assert.deepEqual(coldSnap.oauthSettings.allowed_redirect_origins, [...INITIAL_CONNECTION_ORIGINS]);
      assert.ok(coldSnap.oauthSettings.allowed_redirect_origins.includes("https://oauth-redirect.googleusercontent.com"));
      assert.ok(coldSnap.oauthSettings.allowed_redirect_origins.includes("https://oauth-redirect-sandbox.googleusercontent.com"));
      assert.ok(coldSnap.oauthSettings.allowed_redirect_origins.includes("https://oauth-redirect-test.googleusercontent.com"));
      // Fail-closed for shim & principal RBAC rows
      assert.deepEqual(coldSnap.shimPermissions, []);
      assert.deepEqual(coldSnap.oauthPrincipals, []);

      // Warm load succeeds
      failDb = false;
      const warmSnap = await loadPermissionsSnapshot("default");
      assert.deepEqual(warmSnap.oauthSettings.allowed_redirect_origins, ["https://warm.example.com"]);

      // Subsequent DB failure with bypassCache preserves stale warm snapshot
      failDb = true;
      const staleSnap = await loadPermissionsSnapshot("default", { bypassCache: true });
      assert.strictEqual(staleSnap, warmSnap);
    } finally {
      g.__shimshimmaPgPool = prevPool;
      g.__shimshimmaPgPoolCreatedAt = prevCreated;
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
      resetPermissionsCacheForTests();
    }
  });

  it("caches loadPermissionsSnapshot and excludes any anonymous principal rules", async () => {
    const prevMode = process.env.SHIMSHIMMA_MODE;
    process.env.SHIMSHIMMA_MODE = "local";
    resetMemoryStoreForTests();
    resetPermissionsCacheForTests();
    try {
      const snap1 = await loadPermissionsSnapshot("default");
      const snap2 = await loadPermissionsSnapshot("default");
      assert.strictEqual(snap1, snap2);
      assert.equal(
        snap1.oauthPrincipals.some((p) => (p.match_type as string) === "anonymous"),
        false,
      );
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
      resetPermissionsCacheForTests();
    }
  });

  it("redacts tokens/Basic auth, protects CRON_SECRET/SECRET_ENCRYPTION_KEY, and validates cron cleanup days", async () => {
    const redacted = sanitizeErrorMessage(
      "ASIAIOSFODNN7EXAMPLE cfut_abcdef1234567890 cs_at_abcdefghijklmnopqrstuvwxyz cs_sec_abcdefghijklmnopqrstuvwxyz Basic dXNlcjpwYXNzMTIzNDU=",
    );
    assert.equal(redacted.includes("ASIAIOSFODNN7EXAMPLE"), false);
    assert.equal(redacted.includes("cfut_abcdef1234567890"), false);
    assert.equal(redacted.includes("cs_at_abcdefghijklmnopqrstuvwxyz"), false);
    assert.equal(redacted.includes("cs_sec_abcdefghijklmnopqrstuvwxyz"), false);
    assert.equal(redacted.includes("dXNlcjpwYXNzMTIzNDU="), false);
    assert.ok(redacted.includes("Basic [redacted]"));

    const shimSecPolicy = validateShimSecretsPolicy(["CRON_SECRET", "SECRET_ENCRYPTION_KEY"]);
    assert.equal(shimSecPolicy.valid, false);
    assert.deepEqual(shimSecPolicy.deniedSecrets, ["CRON_SECRET", "SECRET_ENCRYPTION_KEY"]);
    assert.equal(isManageableSecretName("CRON_SECRET").ok, false);

    const prevCron = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "test-cron-secret-0123456789";
    try {
      const badQuery = await cronCleanupPost(
        new Request("https://shim.amplify.app/api/cron/cleanup?days=-5", {
          method: "POST",
          headers: { Authorization: "Bearer test-cron-secret-0123456789" },
        }),
      );
      assert.equal(badQuery.status, 400);

      const badBody = await cronCleanupPost(
        new Request("https://shim.amplify.app/api/cron/cleanup", {
          method: "POST",
          headers: {
            Authorization: "Bearer test-cron-secret-0123456789",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ days: 999 }),
        }),
      );
      assert.equal(badBody.status, 400);
    } finally {
      if (prevCron === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prevCron;
    }
  });
});
