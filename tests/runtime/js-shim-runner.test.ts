import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { clearRecentLogEventsForTest, getRecentLogEvents } from "@/core/logger";
import {
  runJsShimInAmplify,
  runJsShimReadyCheck,
  validateShimNetworkPolicy,
  validateShimSecretsPolicy,
} from "@/runtime/js-runner";
import { evaluateShimReadiness } from "@/runtime/readiness";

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

  it("exposes the custom AI request bridge inside dynamic shims without calling the native API callback", async () => {
    const sourceCode = `
      export async function run(input, ctx) {
        const answer = await ctx.request_ai({
          model: "chat_bot",
          required_format: "json",
          messages: [
            { role: "system", content: "Return JSON." },
            { role: "user", content: [{ type: "text", text: input.params.prompt }, { type: "image_url", image_url: { url: input.params.image } }] }
          ]
        }, async () => { throw new Error("native API callback should not run"); });
        return { status: "succeeded", summary: "received", outputs: [{ name: "answer.json", inline_value: { answer, mode: ctx.ai_mode } }] };
      }
    `;
    let capturedRequest: unknown;
    const result = await runJsShimInAmplify({
      sourceCode,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
      task: "generate",
      params: { prompt: "Describe this", image: "data:image/png;base64,AAAA" },
      aiMode: "custom_ai",
      aiRequest: async (request) => {
        capturedRequest = request;
        return JSON.stringify({ ok: true });
      },
    });
    assert.equal(result.status, "succeeded");
    const output = result.outputs[0]?.inline_value as Record<string, unknown>;
    assert.equal(output.answer, "{\"ok\":true}");
    assert.equal(output.mode, "custom_ai");
    assert.ok(capturedRequest && typeof capturedRequest === "object");
  });

  it("preserves ticket yields across the VM boundary when error identity differs", async () => {
    const ticketYield = {
      name: "ShimAiTicketYield",
      message: "Shim execution yielded an AI ticket.",
      ticket: {
        ticket_id: "tkt_vm_boundary_1",
        model_hint: "chat_bot",
        required_format: "json",
        messages: [{ role: "user", content: "Return JSON." }],
        step_index: 1,
      },
    };
    await assert.rejects(
      runJsShimInAmplify({
        sourceCode: `export async function run(input, ctx) { await ctx.request_ai({ messages: [{ role: "user", content: "Return JSON." }] }); return { status: "succeeded", outputs: [] }; }`,
        entrypoint: "index.mjs",
        manifest: { network: [], secrets: [] },
        task: "create_scene",
        params: {},
        aiMode: "custom_ai",
        aiRequest: async () => { throw ticketYield; },
      }),
      (error) => error === ticketYield,
    );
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

  it("supports multi-level ctx.logger, scrubs secrets, and passes template shim", async () => {
    const prevLevel = process.env.LOG_LEVEL;
    const prevSecret = process.env.DEMO_CUSTOM_KEY;
    process.env.LOG_LEVEL = "trace";
    process.env.DEMO_CUSTOM_KEY = "super_secret_shim_val_99";
    clearRecentLogEventsForTest();
    try {
      const sourceCode = `
        export async function ready(ctx) {
          ctx.logger.debug("ready debug", { ok: true });
          return { ready: true, summary: "ok", checks: [] };
        }
        export async function run(input, ctx) {
          ctx.logger.trace("trace step", { s: 1 });
          ctx.logger.debug("debug key", { leaked: ctx.secrets.DEMO_CUSTOM_KEY });
          ctx.logger.info("info msg", { task: input.task });
          ctx.logger.warn("warn msg");
          ctx.logger.error("error msg");
          console.debug("console debug");
          const protoIsNull = Object.getPrototypeOf(ctx.logger) === null;
          const frozen = Object.isFrozen(ctx.logger);
          return {
            status: "succeeded",
            summary: "ok",
            outputs: [{ name: "meta.json", inline_value: { protoIsNull, frozen } }],
          };
        }
      `;
      const runRes = await runJsShimInAmplify({
        shimVersionId: "log-test@1.0.0",
        sourceCode,
        entrypoint: "index.mjs",
        manifest: { network: [], secrets: ["DEMO_CUSTOM_KEY"] },
        task: "check",
        params: {},
      });
      assert.equal(runRes.status, "succeeded");
      assert.deepEqual(JSON.parse(JSON.stringify(runRes.outputs[0]?.inline_value)), {
        protoIsNull: true,
        frozen: true,
      });
      assert.ok(runRes.logs.some((l) => l.startsWith("[trace]")));
      assert.ok(runRes.logs.some((l) => l.startsWith("[debug]") && l.includes("[redacted]")));
      assert.ok(runRes.logs.some((l) => l.startsWith("[info]")));
      assert.ok(runRes.logs.some((l) => l.startsWith("[warn]")));
      assert.ok(runRes.logs.some((l) => l.startsWith("[error]")));
      assert.ok(runRes.logs.every((l) => !l.includes("super_secret_shim_val_99")));

      const hostLogs = getRecentLogEvents({ limit: 30 }).filter((e) => e.event === "shim.js.log");
      assert.ok(hostLogs.length >= 5);
      assert.ok(hostLogs.every((e) => !JSON.stringify(e).includes("super_secret_shim_val_99")));

      const tplDir = path.join(process.cwd(), "shims", "template");
      const tplManifest = JSON.parse(fs.readFileSync(path.join(tplDir, "shim.json"), "utf-8")) as Record<string, unknown>;
      const tplSource = fs.readFileSync(path.join(tplDir, "index.mjs"), "utf-8");
      const readyReport = await evaluateShimReadiness({
        shimVersionId: "example-mjs-shim@1.0.0",
        shimName: "example-mjs-shim",
        manifest: tplManifest,
        entrypoint: "index.mjs",
        sourceCode: tplSource,
      });
      assert.equal(readyReport.ready, true);
      const logCheck = readyReport.checks.find((c) => c.name === "logging_observability");
      assert.ok(logCheck);
      assert.equal(logCheck.ok, true);
      assert.match(logCheck.detail ?? "", /ctx\.logger/);
    } finally {
      if (prevLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = prevLevel;
      if (prevSecret === undefined) delete process.env.DEMO_CUSTOM_KEY;
      else process.env.DEMO_CUSTOM_KEY = prevSecret;
      clearRecentLogEventsForTest();
    }
  });
});
