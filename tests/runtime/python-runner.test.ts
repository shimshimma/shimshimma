import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { UploadShimManifestSchema, UploadShimPayload } from "@/core/zod-schemas";
import {
  detectPythonEnvironment,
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
});
