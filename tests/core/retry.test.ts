import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeBackoffDelayMs,
  fetchWithSmartRetry,
  isRetryableAiError,
  isRetryableHttpStatus,
  parseRetryAfterHeader,
  withSmartRetry,
} from "@/core/retry";

describe("smart AI retry engine (src/core/retry.ts)", () => {
  it("classifies retryable vs non-retryable HTTP statuses and AI errors", () => {
    assert.equal(isRetryableHttpStatus(429), true);
    assert.equal(isRetryableHttpStatus(503), true);
    assert.equal(isRetryableHttpStatus(408), true);
    assert.equal(isRetryableHttpStatus(400), false);
    assert.equal(isRetryableHttpStatus(401), false);
    assert.equal(isRetryableHttpStatus(403), false);

    assert.equal(isRetryableAiError({ name: "ThrottlingException", message: "Rate exceeded" }), true);
    assert.equal(isRetryableAiError({ status: 429, message: "Too many requests" }), true);
    assert.equal(isRetryableAiError({ status: 401, message: "Invalid API key" }), false);
    assert.equal(isRetryableAiError({ name: "ShimValidationError", message: "Bad input" }), false);
  });

  it("parses Retry-After numeric seconds and caps backoff", () => {
    assert.equal(parseRetryAfterHeader("2", 10_000), 2000);
    assert.equal(parseRetryAfterHeader("999", 5_000), 5000);
    assert.equal(computeBackoffDelayMs(1, 100, 1000, 0), 0);
    const jittered = computeBackoffDelayMs(2, 100, 1000);
    assert.ok(jittered >= 100 && jittered <= 200);
  });

  it("retries transient errors and fast-fails 401 auth errors", async () => {
    let attempts = 0;
    const ok = await withSmartRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("Rate limit") as Error & { status: number; retryAfter: number };
          err.status = 429;
          err.retryAfter = 0;
          throw err;
        }
        return "recovered";
      },
      { maxAttempts: 4, baseDelayMs: 10 },
    );
    assert.equal(ok, "recovered");
    assert.equal(attempts, 3);

    let authAttempts = 0;
    await assert.rejects(async () => {
      await withSmartRetry(
        async () => {
          authAttempts += 1;
          const err = new Error("Unauthorized") as Error & { status: number };
          err.status = 401;
          throw err;
        },
        { maxAttempts: 4, baseDelayMs: 10 },
      );
    });
    assert.equal(authAttempts, 1);
  });

  it("retries HTTP 503 responses in fetchWithSmartRetry and honors Retry-After", async () => {
    let calls = 0;
    const resp = await fetchWithSmartRetry(
      async () => {
        calls += 1;
        if (calls < 2) {
          return new Response("busy", { status: 503, headers: { "Retry-After": "0" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      { maxAttempts: 3, baseDelayMs: 10 },
    );
    assert.equal(resp.status, 200);
    assert.equal(calls, 2);
  });
});
