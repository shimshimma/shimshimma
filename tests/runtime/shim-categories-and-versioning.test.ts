import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resetMemoryStoreForTests } from "@/aws/memory-store";
import {
  classifyShimCategory,
  friendlyShimCategoryLabel,
  normalizeShimCategoryId,
} from "@/core/ui-labels";
import { updateShimVersion, upsertShimVersion } from "@/runtime/lifecycle";
import { loadInstalledShims } from "@/runtime/store";

const SAMPLE_JS_CODE = `
export async function ready() {
  return { ready: true, summary: "ok", checks: [{ name: "rt", ok: true }] };
}
export async function run(input) {
  return { status: "succeeded", summary: "ok", outputs: [{ name: "out.json", mime_type: "application/json", inline_value: input?.params ?? {} }] };
}
`;

function makeManifest(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: "2.0",
    name: "demo-versioned-shim",
    version: "1.0.0",
    runtime: "amplify_js",
    ai_policy: "none",
    cost_class: "free",
    approval_rule: "auto",
    description: "Transforms plain text inputs.",
    readiness: { strategy: "js_ready_hook" },
    network: [],
    secrets: [],
    tasks: [
      {
        name: "run",
        description: "Run transformation.",
        when_to_use: "Use for unit testing.",
        example_inputs: [],
        input_schema: { type: "object" },
        output_schema: { type: "object" },
      },
    ],
    ...overrides,
  };
}

describe("shim category classification, labeling, and version/revision updates", () => {
  it("resolves categories via explicit manifest field, built-in map, and smart heuristics", () => {
    // Explicit category & aliases
    assert.equal(normalizeShimCategoryId("AI & Routing"), "ai_routing");
    assert.equal(normalizeShimCategoryId("media"), "documents_media");
    assert.equal(normalizeShimCategoryId("research"), "web_research");
    assert.equal(
      classifyShimCategory("my-custom-tool", { category: "documents_media" }),
      "documents_media",
    );
    assert.equal(
      friendlyShimCategoryLabel("my-custom-tool", { category: "documents_media" }),
      "Documents & Media",
    );

    // Heuristic inference for newly added shims without explicit category
    assert.equal(
      classifyShimCategory("adk-prompt-optimizer", {
        description: "Optimizes LLM prompts with Google ADK.",
        tasks: [{ name: "optimize", ai_modes: ["custom_ai"] }],
      }),
      "ai_routing",
    );
    assert.equal(
      classifyShimCategory("comic-pdf-compiler", {
        description: "Renders PNG panels into a sealed PDF book.",
        packages: ["pillow", "pypdf"],
      }),
      "documents_media",
    );
    assert.equal(
      classifyShimCategory("hn-feed-scraper", {
        description: "Crawls RSS feeds and extracts web articles.",
      }),
      "web_research",
    );
    assert.equal(
      classifyShimCategory("csv-math-helper", {
        description: "Adds two numbers together.",
      }),
      "custom",
    );
  });

  it("increments revision on in-place updates and preserves monotonic revision & supersedes old version on version bumps", async () => {
    const prevMode = process.env.SHIMSHIMMA_MODE;
    process.env.SHIMSHIMMA_MODE = "local";
    resetMemoryStoreForTests();
    try {
      // 1. Initial publish at 1.0.0 -> rev 1
      const v1 = await upsertShimVersion({
        tenantId: "default",
        manifest: makeManifest({
          name: "pdf-chart-maker",
          version: "1.0.0",
          description: "Generates SVG and PDF charts from CSV data.",
        }),
        entrypoint: "index.mjs",
        sourceCode: SAMPLE_JS_CODE,
        uploadedBy: "admin",
      });
      assert.equal(v1.shim_version_id, "pdf-chart-maker@1.0.0");
      assert.equal(v1.version, "1.0.0");
      assert.equal(v1.revision, 1);
      assert.equal(v1.action, "create");
      assert.equal(v1.category, "documents_media");
      assert.equal(v1.category_label, "Documents & Media");

      // 2. Identical re-publish is idempotent -> stays rev 1, change_detected: false
      const noop = await upsertShimVersion({
        tenantId: "default",
        manifest: makeManifest({
          name: "pdf-chart-maker",
          version: "1.0.0",
          description: "Generates SVG and PDF charts from CSV data.",
        }),
        entrypoint: "index.mjs",
        sourceCode: SAMPLE_JS_CODE,
        uploadedBy: "admin",
      });
      assert.equal(noop.revision, 1);
      assert.equal(noop.change_detected, false);

      // 3. In-place code update on 1.0.0 -> rev 2, version still 1.0.0
      const v1r2 = await updateShimVersion({
        tenantId: "default",
        shimVersionId: "pdf-chart-maker@1.0.0",
        sourceCode: SAMPLE_JS_CODE + "\n// v1 rev 2\n",
        updatedBy: "admin",
        reason: "Minor tweak",
      });
      assert.equal(v1r2.shim_version_id, "pdf-chart-maker@1.0.0");
      assert.equal(v1r2.version, "1.0.0");
      assert.equal(v1r2.revision, 2);
      assert.equal(v1r2.action, "update");

      // 4. Version bump via updateShimVersion (1.0.0 -> 1.1.0) -> rev 3, supersedes 1.0.0
      const v11 = await updateShimVersion({
        tenantId: "default",
        shimVersionId: "pdf-chart-maker@1.0.0",
        manifest: makeManifest({
          name: "pdf-chart-maker",
          version: "1.1.0",
          description: "Generates SVG and PDF charts with dark mode.",
        }),
        sourceCode: SAMPLE_JS_CODE + "\n// v1.1.0\n",
        updatedBy: "admin",
        reason: "Bump to 1.1.0",
      });
      assert.equal(v11.shim_version_id, "pdf-chart-maker@1.1.0");
      assert.equal(v11.version, "1.1.0");
      assert.equal(v11.revision, 3);
      assert.equal(v11.action, "update");
      assert.ok(v11.diff.summary.includes("version(1.0.0->1.1.0)"));

      // Verify only 1.1.0 is published and 1.0.0 was superseded (unpublished)
      const activeShims = await loadInstalledShims({ includeUnpublished: false });
      const activeMatches = activeShims.filter((s) => s.shim_name === "pdf-chart-maker");
      assert.equal(activeMatches.length, 1);
      assert.equal(activeMatches[0]?.version, "1.1.0");
      assert.equal(activeMatches[0]?.revision, 3);
      assert.equal(activeMatches[0]?.category, "documents_media");
      assert.equal(activeMatches[0]?.category_label, "Documents & Media");

      const allShims = await loadInstalledShims({ includeUnpublished: true });
      const oldRow = allShims.find((s) => s.shim_version_id === "pdf-chart-maker@1.0.0");
      assert.equal(oldRow?.status, "unpublished");
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
    }
  });
});
