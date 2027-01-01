import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldRewriteRootToMcp } from "@/middleware";
import { parseTokenParams } from "@/app/mcp/oauth/token/route";
import { POST as mcpPost } from "@/app/mcp/route";
import { MCP_ROLES } from "@/mcp/policy";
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
      assert.ok(www.includes("oauth-protected-resource"));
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
});
