import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { InboxEnvelope } from "@/core/zod-schemas";

describe("schema-validator & zod-schemas", () => {
  const delegateManifest = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "shims", "delegate", "shim.json"), "utf-8"),
  ) as { tasks: Array<{ name: string; input_schema: Record<string, unknown> }> };




  it("enforces strict InboxEnvelope schema", () => {
    const valid = InboxEnvelope.safeParse({
      protocol_version: "1.0",
      message_type: "request",
      request_id: "req_abc123",
      idempotency_key: "11111111-1111-4111-8111-111111111111",
      operation: "submit_job",
      namespace: "demo",
      payload: {},
    });
    assert.equal(valid.success, true);

    const extraField = InboxEnvelope.safeParse({
      protocol_version: "1.0",
      message_type: "request",
      request_id: "req_abc123",
      idempotency_key: "11111111-1111-4111-8111-111111111111",
      operation: "submit_job",
      namespace: "demo",
      payload: {},
      extra: true,
    });
    assert.equal(extraField.success, false);
  });
});
