import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { UploadShimManifestSchema, UploadShimPayload } from "@/core/zod-schemas";
import {
  detectPythonEnvironment,
  ensurePythonVenv,
  invokeLocalPythonHarnessForTests,
  isPythonShimEntrypoint,
  runPythonShimInVenv,
  runPythonShimReadyHook,
  validatePythonPackages,
} from "@/runtime/python-runner";

describe("python_venv runtime, package validation, and templates", () => {
  it("validates .py entrypoints and blocks unsafe package specifiers", () => {
    assert.equal(isPythonShimEntrypoint("main.py"), true);
    assert.equal(isPythonShimEntrypoint("../evil.py"), false);
    assert.equal(isPythonShimEntrypoint("index.mjs"), false);

    const ok = validatePythonPackages(["pillow>=10.0", "duckdb", "sympy==1.13.0"]);
    assert.equal(ok.valid, true);
    assert.equal(ok.packages.length, 3);

    const bad = validatePythonPackages(["--index-url=http://evil", "git+https://evil/repo", "foo;rm -rf /"]);
    assert.equal(bad.valid, false);
    assert.equal(bad.invalid.length, 3);
  });

  it("validates shims/template-python/shim.json against Zod contracts and keeps built-in pip removed", () => {
    assert.equal(fs.existsSync(path.resolve("shims/pip")), false);
    assert.equal(fs.existsSync(path.resolve("src/runtime/builtins/pip.ts")), false);

    const pyTplManifest = JSON.parse(
      fs.readFileSync(path.resolve("shims/template-python/shim.json"), "utf-8"),
    );
    assert.equal(UploadShimManifestSchema.safeParse(pyTplManifest).success, true);

    const pyTplCode = fs.readFileSync(path.resolve("shims/template-python/main.py"), "utf-8");
    const parsed = UploadShimPayload.safeParse({
      manifest: pyTplManifest,
      entrypoint: "main.py",
      source_code: pyTplCode,
    });
    assert.equal(parsed.success, true);
  });

  it("executes Python ready() and run() in an isolated venv and scrubs secrets", async () => {
    const env = await detectPythonEnvironment();
    if (!env.available) return;

    const prevSec = process.env.PY_DEMO_SECRET;
    process.env.PY_DEMO_SECRET = "super_secret_py_value_42";
    try {
      const sourceCode = `
def ready(ctx):
    return {"ready": True, "summary": "ok", "checks": [{"name": "py", "ok": True}]}

def run(input_data, ctx):
    ctx["logger"].info("secret leak test: " + ctx["secrets"].get("PY_DEMO_SECRET", ""))
    text = input_data["params"]["text"]
    return {
        "status": "succeeded",
        "summary": "upper=" + text.upper(),
        "outputs": [{"name": "out.json", "mime_type": "application/json", "inline_value": {"upper": text.upper()}}],
    }
`;
      const readyRes = await runPythonShimReadyHook({
        shimVersionId: "py-test@1.0.0",
        sourceCode,
        entrypoint: "main.py",
        manifest: { packages: [], secrets: ["PY_DEMO_SECRET"] },
      });
      assert.equal(readyRes.ready, true);

      const runRes = await runPythonShimInVenv({
        shimVersionId: "py-test@1.0.0",
        sourceCode,
        entrypoint: "main.py",
        manifest: { packages: [], secrets: ["PY_DEMO_SECRET"] },
        task: "echo",
        params: { text: "shimshimma" },
      });
      assert.equal(runRes.status, "succeeded");
      assert.equal(runRes.logs.every((l) => !l.includes("super_secret_py_value_42")), true);
    } finally {
      if (prevSec === undefined) delete process.env.PY_DEMO_SECRET;
      else process.env.PY_DEMO_SECRET = prevSec;
    }
  });

  it("runs the embedded localhost OpenAI IoC proxy inside Python for tickets, replay, and rollouts", async () => {
    const prevBackend = process.env.SHIM_PYTHON_BACKEND;
    process.env.SHIM_PYTHON_BACKEND = "local";
    try {
      const env = await detectPythonEnvironment();
      if (!env.available) return;

      const { pythonPath } = await ensurePythonVenv({ shimId: "py-ioc-test@1.0.0", packages: [], envInfo: env });
      const sourceCode = `
import json
import os
import urllib.request

def _chat(model, prompt, response_format=None):
    url = os.environ["OPENAI_BASE_URL"] + "/chat/completions"
    body = {"model": model, "messages": [{"role": "user", "content": prompt}]}
    if response_format:
        body["response_format"] = response_format
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + os.environ["OPENAI_API_KEY"],
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))

def run(input_data, ctx):
    mode = input_data["params"].get("mode", "ticket")
    if mode == "rollout":
        code, data = _chat("@cf/meta/llama-3.1-8b-instruct-fast", "Summarize edge.")
        assert code == 200, f"expected 200, got {code}"
        reply = data["choices"][0]["message"]["content"]
        return {"status": "succeeded", "summary": reply, "outputs": []}
    code, data = _chat("chat_bot", "Return JSON ok", {"type": "json_object"})
    assert code == 200, f"expected 200, got {code}"
    content = data["choices"][0]["message"]["content"]
    return {"status": "succeeded", "summary": content, "outputs": []}
`;

      // Turn 1: unanswered chat_bot call yields a JSON IoC ticket
      const turn1 = await invokeLocalPythonHarnessForTests({
        mode: "run",
        pythonPath,
        shimVersionId: "py-ioc-test@1.0.0",
        sourceCode,
        entrypoint: "main.py",
        task: "ioc",
        params: { mode: "ticket" },
        secrets: {},
        aiMode: "custom_ai",
        embeddedIocProxy: true,
        aiRunId: "ioc_py_1",
        aiAnswers: [],
        timeoutMs: 10_000,
      });
      assert.equal(turn1.exitCode, 0);
      assert.ok(turn1.ticket);
      assert.equal(turn1.ticket?.required_format, "json");
      assert.equal(turn1.ticket?.model_hint, "chat_bot");
      assert.equal(turn1.ticket?.messages[0]?.content, "Return JSON ok");

      // Turn 2: replaying the answer completes the run cleanly
      const turn2 = await invokeLocalPythonHarnessForTests({
        mode: "run",
        pythonPath,
        shimVersionId: "py-ioc-test@1.0.0",
        sourceCode,
        entrypoint: "main.py",
        task: "ioc",
        params: { mode: "ticket" },
        secrets: {},
        aiMode: "custom_ai",
        embeddedIocProxy: true,
        aiRunId: "ioc_py_1",
        aiAnswers: ['{"ok": true}'],
        timeoutMs: 10_000,
      });
      assert.equal(turn2.exitCode, 0);
      assert.equal(turn2.ticket, null);
      assert.equal(turn2.parsed?.status, "succeeded");
      assert.equal(turn2.parsed?.summary, '{"ok": true}');

      // Rollout yield + replay
      const r1 = await invokeLocalPythonHarnessForTests({
        mode: "run",
        pythonPath,
        shimVersionId: "py-ioc-test@1.0.0",
        sourceCode,
        entrypoint: "main.py",
        task: "ioc",
        params: { mode: "rollout" },
        secrets: {},
        aiMode: "custom_ai",
        embeddedIocProxy: true,
        aiRunId: "ioc_py_r1",
        routing: { external_rollout_model: "@cf/meta/llama-3.1-8b-instruct-fast" },
        rolloutAnswers: [],
        timeoutMs: 10_000,
      });
      assert.equal(r1.exitCode, 0);
      assert.ok(r1.rollout);
      assert.equal(r1.rollout?.model, "@cf/meta/llama-3.1-8b-instruct-fast");

      const r2 = await invokeLocalPythonHarnessForTests({
        mode: "run",
        pythonPath,
        shimVersionId: "py-ioc-test@1.0.0",
        sourceCode,
        entrypoint: "main.py",
        task: "ioc",
        params: { mode: "rollout" },
        secrets: {},
        aiMode: "custom_ai",
        embeddedIocProxy: true,
        aiRunId: "ioc_py_r1",
        routing: { external_rollout_model: "@cf/meta/llama-3.1-8b-instruct-fast" },
        rolloutAnswers: ["edge reply"],
        timeoutMs: 10_000,
      });
      assert.equal(r2.exitCode, 0);
      assert.equal(r2.rollout, null);
      assert.equal(r2.parsed?.status, "succeeded");
      assert.equal(r2.parsed?.summary, "edge reply");
    } finally {
      if (prevBackend === undefined) delete process.env.SHIM_PYTHON_BACKEND;
      else process.env.SHIM_PYTHON_BACKEND = prevBackend;
    }
  });
});
