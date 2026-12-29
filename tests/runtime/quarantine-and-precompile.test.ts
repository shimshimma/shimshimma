import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { precheckJsShimSource } from "@/runtime/js-runner";
import {
  DEFAULT_SHIM_QUARANTINE_MS,
  detectQuotaOrLimitFailure,
  formatQuarantineRemaining,
  getShimQuarantineDurationMs,
  parseShimQuarantine,
} from "@/runtime/quarantine";
import { classifyShimError, ShimQuotaError } from "@/runtime/types";

describe("shim quarantine detection & parsing", () => {
  it("defaults quarantine duration to 3 hours and clamps SHIM_QUARANTINE_HOURS overrides", () => {
    const prev = process.env.SHIM_QUARANTINE_HOURS;
    try {
      delete process.env.SHIM_QUARANTINE_HOURS;
      assert.equal(getShimQuarantineDurationMs(), DEFAULT_SHIM_QUARANTINE_MS);
      assert.equal(DEFAULT_SHIM_QUARANTINE_MS, 3 * 60 * 60 * 1000);

      process.env.SHIM_QUARANTINE_HOURS = "6";
      assert.equal(getShimQuarantineDurationMs(), 6 * 60 * 60 * 1000);

      process.env.SHIM_QUARANTINE_HOURS = "0.001";
      assert.equal(getShimQuarantineDurationMs(), Math.round(0.05 * 60 * 60 * 1000));

      process.env.SHIM_QUARANTINE_HOURS = "200";
      assert.equal(getShimQuarantineDurationMs(), 72 * 60 * 60 * 1000);

      process.env.SHIM_QUARANTINE_HOURS = "invalid";
      assert.equal(getShimQuarantineDurationMs(), DEFAULT_SHIM_QUARANTINE_MS);
    } finally {
      if (prev === undefined) delete process.env.SHIM_QUARANTINE_HOURS;
      else process.env.SHIM_QUARANTINE_HOURS = prev;
    }
  });

  it("detects quota, rate limit, throttling, and budget failures without false positives", () => {
    assert.equal(detectQuotaOrLimitFailure({ httpStatus: 429, message: "Too Many Requests" }).code, "RATE_LIMITED");
    assert.equal(detectQuotaOrLimitFailure({ httpStatus: 402, message: "Payment Required" }).code, "BUDGET_EXCEEDED");
    assert.equal(
      detectQuotaOrLimitFailure({ errorName: "ServiceQuotaExceededException", message: "limit reached" }).code,
      "QUOTA_EXCEEDED",
    );
    assert.equal(
      detectQuotaOrLimitFailure({ message: "YouTube API error: quotaExceeded" }).code,
      "QUOTA_EXCEEDED",
    );
    assert.equal(
      detectQuotaOrLimitFailure({ message: "OpenRouter returned insufficient_credits" }).code,
      "QUOTA_EXCEEDED",
    );
    assert.equal(
      detectQuotaOrLimitFailure({ message: "Jina Reader rate limit (HTTP 429)" }).matched,
      true,
    );
    assert.equal(
      detectQuotaOrLimitFailure({ errorName: "ThrottlingException", message: "Rate exceeded" }).code,
      "RATE_LIMITED",
    );

    // Non-quota failures must NOT trigger quarantine
    assert.equal(detectQuotaOrLimitFailure({ httpStatus: 404, message: "Not found" }).matched, false);
    assert.equal(detectQuotaOrLimitFailure({ httpStatus: 400, message: "Invalid URL" }).matched, false);
    assert.equal(detectQuotaOrLimitFailure({ httpStatus: 500, message: "Syntax error in script" }).matched, false);
  });

  it("parses active and expired quarantine state accurately", () => {
    const now = Date.parse("2026-12-26T12:00:00Z");
    const activeReport = {
      quarantine: {
        quarantined_at: "2026-12-26T11:30:00Z",
        quarantine_until: "2026-12-26T14:30:00Z",
        reason: "quotaExceeded",
        error_code: "QUOTA_EXCEEDED",
        trigger_task: "upload_video",
        retry_after_sec: 10800,
        strike_count: 2,
      },
    };
    const active = parseShimQuarantine("quarantined", activeReport, now);
    assert.equal(active.active, true);
    assert.equal(active.expired, false);
    assert.equal(active.info?.strike_count, 2);
    assert.equal(formatQuarantineRemaining(active.remainingMs), "2h 30m");

    const expired = parseShimQuarantine("quarantined", activeReport, now + 3 * 60 * 60 * 1000);
    assert.equal(expired.active, false);
    assert.equal(expired.expired, true);

    const healthy = parseShimQuarantine("ready", activeReport, now);
    assert.equal(healthy.active, false);
    assert.equal(healthy.expired, false);

    const malformed = parseShimQuarantine("quarantined", { quarantine: "bad" }, now);
    assert.equal(malformed.active, false);
    assert.equal(malformed.expired, true);
  });

  it("classifies ShimQuotaError, quota messages, rate limits, and budget caps", () => {
    const q = classifyShimError(new ShimQuotaError("Daily quota reached"));
    assert.equal(q.code, "QUOTA_EXCEEDED");
    assert.equal(q.httpStatus, 429);

    const msgQ = classifyShimError(new Error("insufficient_quota for organization"));
    assert.equal(msgQ.code, "QUOTA_EXCEEDED");
    assert.equal(msgQ.httpStatus, 429);

    const rl = classifyShimError(new Error("ThrottlingException: slow down"));
    assert.equal(rl.code, "RATE_LIMITED");
    assert.equal(rl.httpStatus, 429);

    const b = classifyShimError(new Error("Daily spend cap exceeded"));
    assert.equal(b.code, "BUDGET_EXCEEDED");
    assert.equal(b.httpStatus, 402);
  });
});

describe("js-shim precompilation & static prechecks", () => {
  it("traps syntax errors and forbidden host-escape patterns ahead of execution", () => {
    assert.equal(precheckJsShimSource("", "empty.mjs").ok, false);
    assert.equal(precheckJsShimSource("export async function run( { broken", "bad.mjs").ok, false);
    assert.equal(precheckJsShimSource("const x = process.env.SECRET;", "env.mjs").ok, false);
    assert.equal(precheckJsShimSource("const fs = require('fs');", "req.mjs").ok, false);
    assert.equal(precheckJsShimSource("const f = new Function('return 1');", "fn.mjs").ok, false);
    assert.equal(precheckJsShimSource("eval('1+1');", "eval.mjs").ok, false);
    assert.equal(precheckJsShimSource("await import('node:fs');", "dyn.mjs").ok, false);
  });

  it("accepts clean ESM shims and ignores forbidden words inside comments", () => {
    const good = `// Note: never call eval( or process.env in shims
export async function ready(ctx) {
  return { ready: true, summary: "ok", checks: [] };
}
export async function run(input, ctx) {
  return { status: "succeeded", summary: "ok", outputs: [] };
}`;
    const first = precheckJsShimSource(good, "clean.mjs");
    const second = precheckJsShimSource(good, "clean.mjs");
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.ok(first.cacheKey);
    assert.equal(first.cacheKey, second.cacheKey);
  });
});
