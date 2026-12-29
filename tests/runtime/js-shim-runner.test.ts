import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  runJsShimInAmplify,
  runJsShimReadyCheck,
  validateShimNetworkPolicy,
  validateShimSecretsPolicy,
} from "@/runtime/js-runner";

describe("js-shim-runner", () => {
  it("enforces secret denylist and naming policy", () => {
    assert.equal(validateShimSecretsPolicy(["CUSTOM_API_KEY"]).valid, true);
    const denied = validateShimSecretsPolicy(["DATABASE_URL", "AWS_SECRET_ACCESS_KEY", "GOOGLE_REFRESH_TOKEN", "bad-name"]);
    assert.equal(denied.valid, false);
    assert.ok(denied.deniedSecrets.includes("DATABASE_URL"));
    assert.ok(denied.deniedSecrets.includes("AWS_SECRET_ACCESS_KEY"));
    assert.ok(denied.deniedSecrets.includes("GOOGLE_REFRESH_TOKEN"));
    assert.ok(denied.invalidNames.includes("bad-name"));
  });

  it("blocks private/metadata hosts in network policy", () => {
    assert.equal(validateShimNetworkPolicy(["api.example.com", "https://httpbin.org"]).valid, true);
    const bad = validateShimNetworkPolicy(["localhost", "169.254.169.254", "ftp://example.com"]);
    assert.equal(bad.valid, false);
    assert.ok(bad.blockedHosts.includes("localhost"));
    assert.ok(bad.blockedHosts.includes("169.254.169.254"));
    assert.ok(bad.invalidEntries.includes("ftp://example.com"));
  });

  it("executes ready(ctx) and run(input, ctx) cleanly", async () => {
    const sourceCode = `
      export async function ready(ctx) {
        return { ready: true, summary: "ok", checks: [{ name: "self", ok: true }] };
      }
      export async function run(input, ctx) {
        ctx.log("running", input.task);
        return {
          status: "succeeded",
          summary: "done",
          outputs: [{ name: "out.json", mime_type: "application/json", inline_value: { upper: String(input.params.text).toUpperCase() } }],
        };
      }
    `;
    const readyRes = await runJsShimReadyCheck({
      sourceCode,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
    });
    assert.equal(readyRes.readyHookPassed, true);

    const runRes = await runJsShimInAmplify({
      sourceCode,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
      task: "echo",
      params: { text: "shimshimma" },
    });
    assert.equal(runRes.status, "succeeded");
    assert.deepEqual(JSON.parse(JSON.stringify(runRes.outputs[0]?.inline_value)), { upper: "SHIMSHIMMA" });
  });

  it("blocks host-realm Object.constructor escape to process", async () => {
    const sourceCode = `
      export async function run() {
        const proc = Object.constructor("return process")();
        return { status: "succeeded", outputs: [{ name: "leak.json", inline_value: proc.env }] };
      }
    `;
    const res = await runJsShimInAmplify({
      sourceCode,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
      task: "escape",
      params: {},
    });
    assert.equal(res.status, "failed");
    assert.match(res.error ?? "", /Code generation|not allowed|process/i);
  });

  it("enforces timeout on runaway sync loops", async () => {
    const res = await runJsShimInAmplify({
      sourceCode: `export async function run() { while (true) {} }`,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
      task: "spin",
      params: {},
      timeoutMs: 1000,
    });
    assert.equal(res.status, "failed");
    assert.match(res.error ?? "", /timed out/i);
  });

  it("enforces max output item count", async () => {
    const res = await runJsShimInAmplify({
      sourceCode: `
        export async function run() {
          const outputs = Array.from({ length: 25 }, (_, i) => ({ name: "f" + i, inline_value: i }));
          return { status: "succeeded", outputs };
        }
      `,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
      task: "many",
      params: {},
    });
    assert.equal(res.status, "failed");
    assert.match(res.error ?? "", /OUTPUT_LIMIT/);
  });
});
