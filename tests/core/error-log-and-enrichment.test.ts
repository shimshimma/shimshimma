import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearRecentErrorsForTest,
  getRecentErrors,
  recordSystemError,
  sanitizeErrorEntry,
} from "@/core/error-log";
import {
  ShimConfigError,
  ShimTimeoutError,
  ShimValidationError,
  classifyShimError,
} from "@/runtime/types";

describe("error-log", () => {
  it("redacts tokens, connection strings, and sensitive keys in messages and details", () => {
    const fakeKey = ["sk", "or", "v1", "1234567890abcdef12345678"].join("-");
    const entry = sanitizeErrorEntry({
      severity: "error",
      category: "shim",
      code: "AUTH_FAILED",
      message: `Bearer my-secret-token failed with ${fakeKey} on postgres://user:pass@host/db`,
      hint: `Check ${fakeKey}`,
      details: {
        api_key: "super-secret",
        refreshToken: "should-not-leak",
        nested: { authorization: "Bearer xyz", note: `bad ${fakeKey}` },
        safe_field: "ok",
      },
    });
    const line = JSON.stringify(entry);
    assert.ok(!line.includes(fakeKey));
    assert.ok(!line.includes("my-secret-token"));
    assert.ok(!line.includes("user:pass@host"));
    assert.ok(!line.includes("super-secret"));
    assert.ok(!line.includes("should-not-leak"));
    assert.equal(entry.details?.api_key, "[redacted]");
    assert.equal(entry.details?.refreshToken, "[redacted]");
    assert.equal((entry.details?.nested as Record<string, unknown>)?.authorization, "[redacted]");
    assert.equal(entry.details?.safe_field, "ok");
    assert.doesNotThrow(() => JSON.parse(line));
  });

  it("stores newest entries first and caps ring buffer at 50 items", () => {
    clearRecentErrorsForTest();
    for (let i = 1; i <= 55; i += 1) {
      recordSystemError({
        severity: i % 2 === 0 ? "error" : "warn",
        category: "shim",
        code: `TEST_${i}`,
        message: `Failure #${i}`,
      });
    }
    const all = getRecentErrors(50);
    assert.equal(all.length, 50);
    assert.equal(all[0]?.code, "TEST_55");
    assert.equal(all[49]?.code, "TEST_6");
    clearRecentErrorsForTest();
  });
});

describe("classifyShimError", () => {
  it("preserves ShimError subclasses and hints", () => {
    const cfg = classifyShimError(
      new ShimConfigError("Missing OPENROUTER_API_KEY", {
        hint: "Set OPENROUTER_API_KEY in secrets.",
      }),
    );
    assert.equal(cfg.httpStatus, 503);
    assert.equal(cfg.code, "MISSING_SECRET");
    assert.equal(cfg.hint, "Set OPENROUTER_API_KEY in secrets.");

    const val = classifyShimError(
      new ShimValidationError("Bad input", { fieldPath: "title", hint: "Provide a title." }),
    );
    assert.equal(val.httpStatus, 400);
    assert.equal(val.code, "INVALID_INPUT");
    assert.equal(val.repairHint?.field_path, "title");

    const to = classifyShimError(new ShimTimeoutError("Timed out"));
    assert.equal(to.httpStatus, 504);
    assert.equal(to.code, "SHIM_TIMEOUT");
    assert.ok(to.hint && to.hint.length > 0);
  });

  it("classifies budget, auth, rate limit, timeout, network, and syntax errors cleanly", () => {
    const budgetErr = Object.assign(new Error("Daily budget exceeded"), {
      name: "BudgetExceededError",
    });
    assert.equal(classifyShimError(budgetErr).httpStatus, 402);
    assert.equal(classifyShimError(budgetErr).code, "BUDGET_EXCEEDED");

    const authErr = Object.assign(new Error("AccessDeniedException: User not authorized"), {
      name: "AccessDeniedException",
    });
    const authRes = classifyShimError(authErr, { shim: "bedrock@1.0.0" });
    assert.equal(authRes.code, "AUTH_FAILED");
    assert.ok(authRes.hint?.includes("bedrock@1.0.0"));

    const rateRes = classifyShimError(new Error("429 TooManyRequests"));
    assert.equal(rateRes.httpStatus, 429);
    assert.equal(rateRes.code, "RATE_LIMITED");

    const netRes = classifyShimError(new Error("getaddrinfo ENOTFOUND example.invalid"));
    assert.equal(netRes.code, "NETWORK_ERROR");

    const syntaxRes = classifyShimError(new SyntaxError("Unexpected token } in JSON"));
    assert.equal(syntaxRes.httpStatus, 400);
    assert.equal(syntaxRes.code, "INVALID_INPUT");
  });
});
