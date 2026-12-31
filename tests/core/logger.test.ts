import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  clearRecentLogEventsForTest,
  createLogger,
  emitLog,
  extractRequestLogContext,
  getLogLevel,
  getRecentLogEvents,
  isLogLevelEnabled,
} from "@/core/logger";

const originalLogLevel = process.env.LOG_LEVEL;

afterEach(() => {
  if (originalLogLevel === undefined) {
    delete process.env.LOG_LEVEL;
  } else {
    process.env.LOG_LEVEL = originalLogLevel;
  }
  clearRecentLogEventsForTest();
});

describe("multi-level structured logger", () => {
  it("defaults LOG_LEVEL to info and filters lower levels", () => {
    delete process.env.LOG_LEVEL;
    assert.equal(getLogLevel(), "info");
    assert.equal(isLogLevelEnabled("trace"), false);
    assert.equal(isLogLevelEnabled("debug"), false);
    assert.equal(isLogLevelEnabled("info"), true);
    assert.equal(isLogLevelEnabled("warn"), true);
    assert.equal(isLogLevelEnabled("error"), true);

    process.env.LOG_LEVEL = "trace";
    assert.equal(getLogLevel(), "trace");
    assert.equal(isLogLevelEnabled("trace"), true);

    process.env.LOG_LEVEL = "silent";
    assert.equal(getLogLevel(), "silent");
    assert.equal(isLogLevelEnabled("error"), false);

    process.env.LOG_LEVEL = "bogus";
    assert.equal(getLogLevel(), "info");
  });

  it("supports scoped loggers, child fields, timers, and minLevel filtering", () => {
    process.env.LOG_LEVEL = "trace";
    const log = createLogger("mcp.test", { client_id: "claude" }).child({ shim: "openrouter@1.0.0" });
    const timer = log.startTimer("test.timed");
    log.trace("test.trace", { step: 1 });
    log.debug("test.debug", { step: 2 });
    log.info("test.info", { step: 3 });
    log.warn("test.warn", { step: 4 });
    log.error("test.error", new Error("boom"), { step: 5 });
    const elapsed = timer.end({ ok: true }, "info");

    assert.ok(elapsed >= 0);
    const all = getRecentLogEvents({ limit: 20 });
    assert.equal(all.length, 6);
    assert.equal(all[0]?.event, "test.timed");
    assert.equal(all[0]?.component, "mcp.test");
    assert.equal(typeof all[0]?.duration_ms, "number");
    assert.equal(all[0]?.fields?.client_id, "claude");
    assert.equal(all[0]?.fields?.shim, "openrouter@1.0.0");

    const warnsAndUp = getRecentLogEvents({ minLevel: "warn", limit: 20 });
    assert.equal(warnsAndUp.length, 2);
    assert.deepEqual(
      warnsAndUp.map((e) => e.level),
      ["error", "warn"],
    );
  });

  it("redacts sensitive keys and explicit literal secret values", () => {
    process.env.LOG_LEVEL = "debug";
    const secretVal = "super_secret_demo_value_123";
    emitLog(
      "info",
      "security.test",
      {
        api_key: secretVal,
        nested: { authorization: "Bearer abc", note: `leaked=${secretVal}` },
        safe: "visible",
      },
      { redactValues: [secretVal] },
    );

    const [entry] = getRecentLogEvents({ limit: 1 });
    assert.ok(entry);
    assert.equal(entry.fields?.api_key, "[redacted]");
    const nested = entry.fields?.nested as Record<string, unknown>;
    assert.equal(nested.authorization, "[redacted]");
    assert.equal(nested.note, "leaked=[redacted]");
    assert.equal(entry.fields?.safe, "visible");
  });

  it("extracts request correlation IDs and CloudFront IDs", () => {
    const req = new Request("https://shim.amplify.app/api/mcp", {
      headers: {
        "x-request-id": "req_custom_42",
        "x-amz-cf-id": "cf_abc123",
      },
    });
    assert.deepEqual(extractRequestLogContext(req), {
      request_id: "req_custom_42",
      cf_id: "cf_abc123",
    });

    const fallback = extractRequestLogContext(new Request("https://shim.amplify.app/api/mcp"));
    assert.match(fallback.request_id, /^req_[a-f0-9]{8}$/);
    assert.equal(fallback.cf_id, undefined);
  });
});
