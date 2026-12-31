import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildLabShimZipFromDisk,
  loadLabShimsFromDisk,
  runLabShimFromDisk,
} from "@/aistudio/lab";
import { isShimLabMode } from "@/core/app-config";
import { parseShimZipPackage } from "@/runtime/zip";

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("Shim Lab mode (SHIMSHIMMA_LAB_MODE)", () => {
  it("defaults to false in amplify mode and true in aistudio mode, honoring explicit overrides", () => {
    withEnv(
      {
        SHIMSHIMMA_MODE: "amplify",
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        K_SERVICE: undefined,
        APP_URL: undefined,
        SHIMSHIMMA_LAB_MODE: undefined,
      },
      () => {
        assert.equal(isShimLabMode(), false);
      },
    );
    withEnv(
      {
        SHIMSHIMMA_MODE: "aistudio",
        NEXT_PUBLIC_SHIMSHIMMA_MODE: undefined,
        SHIMSHIMMA_LAB_MODE: undefined,
      },
      () => {
        assert.equal(isShimLabMode(), true);
      },
    );
    withEnv(
      {
        SHIMSHIMMA_MODE: "aistudio",
        SHIMSHIMMA_LAB_MODE: "false",
      },
      () => {
        assert.equal(isShimLabMode(), false);
      },
    );
    withEnv(
      {
        SHIMSHIMMA_MODE: "amplify",
        SHIMSHIMMA_LAB_MODE: "true",
      },
      () => {
        assert.equal(isShimLabMode(), true);
      },
    );
  });

  it("loads amplify_js shims directly from disk with zero DB imports", async () => {
    const shims = await loadLabShimsFromDisk();
    const slugs = shims.map((s) => s.slug);
    assert.ok(slugs.includes("claymation"));
    assert.ok(slugs.includes("template"));
    const tpl = shims.find((s) => s.slug === "template");
    assert.equal(tpl?.readiness.compiled, true);
    assert.equal(tpl?.readiness.readyHookPassed, true);
    assert.equal(tpl?.errors.length, 0);

    const labSrc = fs.readFileSync(path.join(process.cwd(), "src", "aistudio", "lab.ts"), "utf-8");
    assert.ok(!labSrc.includes('from "@/aws/db"'));
    assert.ok(!labSrc.includes('from "@/aws/s3"'));
    assert.ok(!labSrc.includes('from "@/aistudio/store"'));
  });

  it("runs template:echo in the node:vm sandbox and rejects path-traversal slugs", async () => {
    const res = await runLabShimFromDisk({
      slug: "template",
      task: "echo",
      params: { text: "hello lab" },
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, "succeeded");
    assert.ok(res.outputs.length >= 1);
    assert.match(res.outputs[0]?.textContent ?? "", /HELLO LAB/);

    const bad = await runLabShimFromDisk({
      slug: "../etc",
      task: "echo",
      params: {},
    });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /Invalid or missing shim slug/);
  });

  it("packages a valid downloadable ZIP bundle from disk", () => {
    const { filename, bytes } = buildLabShimZipFromDisk("template");
    assert.ok(filename.endsWith(".zip"));
    const parsed = parseShimZipPackage(bytes);
    assert.equal(parsed.entrypoint, "index.mjs");
    assert.equal(parsed.manifest.name, "example-mjs-shim");
    assert.throws(() => buildLabShimZipFromDisk("../../secret"), /Invalid or missing shim/);
  });

  it("keeps ShimLabView isolated with lab.css, direct lab actions, and zero inline styles", () => {
    const viewSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "aistudio", "ShimLabView.tsx"),
      "utf-8",
    );
    const globalsCss = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "globals.css"),
      "utf-8",
    );
    assert.ok(!viewSrc.includes("style={{"));
    assert.ok(viewSrc.includes('import "./lab.css"'));
    assert.ok(viewSrc.includes('from "@/app/actions/lab"'));
    assert.ok(!viewSrc.includes('from "@/app/actions"'));
    assert.ok(!globalsCss.includes(".cs-lab-"), "globals.css must not contain Lab-only .cs-lab-* rules");
  });

  it("defaults npm run dev and .env.example to aistudio mode with no bun.lock in root", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8"),
    ) as { scripts: { dev: string } };
    assert.ok(pkg.scripts.dev.includes("SHIMSHIMMA_MODE=${SHIMSHIMMA_MODE:-aistudio}"));
    assert.ok(
      pkg.scripts.dev.includes("NEXT_PUBLIC_SHIMSHIMMA_MODE=${NEXT_PUBLIC_SHIMSHIMMA_MODE:-aistudio}"),
    );

    const envExample = fs.readFileSync(path.join(process.cwd(), ".env.example"), "utf-8");
    assert.match(envExample, /^SHIMSHIMMA_MODE=aistudio$/m);
    assert.match(envExample, /^NEXT_PUBLIC_SHIMSHIMMA_MODE=aistudio$/m);
    assert.equal(fs.existsSync(path.join(process.cwd(), "bun.lock")), false);
  });
});
