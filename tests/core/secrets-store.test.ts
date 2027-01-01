import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decryptSecretValue,
  deleteAppSecret,
  encryptSecretValue,
  getResolvedSecretSync,
  isManageableSecretName,
  listAppSecretStatuses,
  setAppSecret,
} from "@/core/secrets-store";
import { isColdWakeRetryableError, parseRetryAfterMs, withColdWakeRetry } from "@/aws/db";

describe("write-only encrypted app secrets store & DB cold-wake retry", () => {
  it("encrypts and decrypts with AES-256-GCM and rejects tampered ciphertext", () => {
    const prev = process.env.SECRET_ENCRYPTION_KEY;
    process.env.SECRET_ENCRYPTION_KEY = "unit-test-master-encryption-key-0123456789";
    try {
      const blob = encryptSecretValue("yt_super_secret_token_999");
      assert.notEqual(blob.ciphertext, "yt_super_secret_token_999");
      assert.equal(decryptSecretValue(blob), "yt_super_secret_token_999");

      // Tampering with auth_tag must throw
      assert.throws(() => {
        decryptSecretValue({ ...blob, auth_tag: Buffer.alloc(16, 0).toString("base64") });
      });

      // AAD binding prevents cross-secret / cross-tenant ciphertext swapping
      const aadBlob = encryptSecretValue("scoped_secret_val", "default:YOUTUBE_CLIENT_SECRET");
      assert.equal(decryptSecretValue(aadBlob, "default:YOUTUBE_CLIENT_SECRET"), "scoped_secret_val");
      assert.throws(() => {
        decryptSecretValue(aadBlob, "default:OPENROUTER_API_KEY");
      });
    } finally {
      if (prev === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
      else process.env.SECRET_ENCRYPTION_KEY = prev;
    }
  });

  it("blocks platform-internal secrets and invalid names", () => {
    assert.equal(isManageableSecretName("YOUTUBE_CLIENT_SECRET").ok, true);
    assert.equal(isManageableSecretName("MY_CUSTOM_API_KEY").ok, true);
    assert.equal(isManageableSecretName("DATABASE_URL").ok, false);
    assert.equal(isManageableSecretName("MCP_OAUTH_SECRET").ok, false);
    assert.equal(isManageableSecretName("AWS_SECRET_ACCESS_KEY").ok, false);
    assert.equal(isManageableSecretName("bad-lowercase").ok, false);
  });

  it("stores write-only keys in local memory store, prefers DB over env, and never exposes plaintext in status", async () => {
    const prevMode = process.env.SHIMSHIMMA_MODE;
    const prevKey = process.env.SECRET_ENCRYPTION_KEY;
    const prevYt = process.env.YOUTUBE_CLIENT_SECRET;
    process.env.SHIMSHIMMA_MODE = "local";
    process.env.SECRET_ENCRYPTION_KEY = "unit-test-master-encryption-key-0123456789";
    process.env.YOUTUBE_CLIENT_SECRET = "env-fallback-value";
    try {
      const saved = await setAppSecret({
        name: "YOUTUBE_CLIENT_SECRET",
        value: "db-override-secret-value",
        updatedBy: "admin",
      });
      assert.equal(saved.configured, true);
      assert.equal(saved.source, "database");
      assert.equal(getResolvedSecretSync("YOUTUBE_CLIENT_SECRET"), "db-override-secret-value");

      const statuses = await listAppSecretStatuses();
      const serialized = JSON.stringify(statuses);
      assert.equal(serialized.includes("db-override-secret-value"), false);
      assert.equal(serialized.includes("env-fallback-value"), false);

      const afterDelete = await deleteAppSecret({ name: "YOUTUBE_CLIENT_SECRET" });
      assert.equal(afterDelete.source, "env");
      assert.equal(getResolvedSecretSync("YOUTUBE_CLIENT_SECRET"), "env-fallback-value");
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
      if (prevKey === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
      else process.env.SECRET_ENCRYPTION_KEY = prevKey;
      if (prevYt === undefined) delete process.env.YOUTUBE_CLIENT_SECRET;
      else process.env.YOUTUBE_CLIENT_SECRET = prevYt;
    }
  });

  it("retries serverless Postgres cold-wake 503 / 57P03 errors honoring Retry-After", async () => {
    assert.equal(isColdWakeRetryableError({ code: "57P03" }), true);
    assert.equal(isColdWakeRetryableError({ status: 503 }), true);
    assert.equal(isColdWakeRetryableError({ code: "23505" }), false);
    assert.equal(parseRetryAfterMs({ headers: { "Retry-After": "0" } }), 0);

    let attempts = 0;
    const val = await withColdWakeRetry(async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error("503 Service Unavailable") as Error & {
          status: number;
          headers: Record<string, string>;
        };
        err.status = 503;
        err.headers = { "Retry-After": "0" };
        throw err;
      }
      return "awake";
    });
    assert.equal(val, "awake");
    assert.equal(attempts, 3);
  });
});
